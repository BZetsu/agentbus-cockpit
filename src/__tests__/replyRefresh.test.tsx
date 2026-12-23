// @vitest-environment jsdom
// A turn's reply shows in the conversation as soon as an event brings it,
// with no reload. The text of a turn (GET /api/v0/turns/{id}) is cached once
// the turn has ended, so a copy read before its reply was recorded must not
// be kept: neither one read while the turn was still queued, nor one read
// after control ended the turn's job but before the runner's record (its
// model.responded) reached control.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DataSource, Turn, TurnText } from '../types';
import { ev, flushTurns, liveReplay, render, unmountAll, until } from './helpers';

// The clock is the test's: left real, the once-a-second clock of the live
// lines (useNow) renders again while the turn runs, and a slow run may never
// catch up with it.
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

// The session's first turn, ended, is the one the session opens on: its
// events are loaded. T1, asked after the session is on screen, has only its
// text (GET /api/v0/turns/{id}) to show its reply with.
const first = ev({ session: 's1', kind: 'turn.started', turn: 'T0', text: 'first' });
const row = (id: string, n: number, state: string) =>
  ({ id, sessionId: 's1', turnNumber: n, startedAt: first.time, prompt: '', state, usage: null, costUsd: null, costComplete: true }) as Turn;

// A source whose turn list and turn text say what the test sets, and whose
// stream is pushed by hand. T1 is on the list once state.turn is set.
function source(state: { turn?: string; text: TurnText }) {
  return liveReplay([first, ev({ session: 's1', kind: 'run.ended', turn: 'T0' })], {
    getTurns: async () => ({ turns: [row('T0', 1, 'completed'), ...(state.turn ? [row('T1', 2, state.turn)] : [])] }),
    getTurnText: async (_s: string, id: string) => (id === 'T1' ? state.text : { prompt: 'first', reply: 'First reply' }),
  } as Partial<DataSource>);
}

const convo = (c: HTMLElement) => c.querySelector('#convo')?.textContent ?? '';

describe('a reply arriving after its turn was read', () => {
  it('shows a reply whose turn was read while it was queued', async () => {
    const state: { turn?: string; text: TurnText } = { text: { prompt: 'hello' } };
    const { source: src, push } = source(state);
    const r = await render(<App dataSource={src} />);
    await until(() => convo(r.container).includes('First reply'), 'the session on screen');

    // T1 is asked for: queued, then it starts, its model answers, it
    // completes and its run ends.
    state.turn = 'submitted';
    push(ev({ session: 's1', kind: 'turn.started', turn: 'T1', text: 'hello' }));
    await until(() => convo(r.container).includes('hello'), 'the queued turn on screen');
    state.turn = 'working';
    push(ev({ session: 's1', kind: 'model.requested', turn: 'T1', exchange: 'x1' }));
    await flushTurns();
    state.text = { prompt: 'hello', reply: 'The reply' };
    push(ev({ session: 's1', kind: 'model.responded', turn: 'T1', exchange: 'x1', status: 200, text: 'The reply' }));
    await flushTurns();
    push(ev({ session: 's1', kind: 'turn.completed', turn: 'T1' }));
    state.turn = 'completed';
    push(ev({ session: 's1', kind: 'run.ended', turn: 'T1' }));
    await flushTurns();
    await until(() => convo(r.container).includes('The reply'), 'the reply after the run ended');
    // A later event of the session keeps it.
    push(ev({ session: 's1', kind: 'run.started', turn: 'T1' }));
    await flushTurns();
    expect(convo(r.container)).toContain('The reply');
  });

  it('shows a reply recorded after the turn already reads completed', async () => {
    const state: { turn?: string; text: TurnText } = { text: { prompt: 'hello' } };
    const { source: src, push } = source(state);
    const r = await render(<App dataSource={src} />);
    await until(() => convo(r.container).includes('First reply'), 'the session on screen');
    // T1's first events reach control; by the time the list is read, control
    // has ended its job, so it reads completed. The runner's record with the
    // reply has not reached control yet.
    state.turn = 'completed';
    push(ev({ session: 's1', kind: 'turn.started', turn: 'T1', text: 'hello' }));
    await until(() => convo(r.container).includes('hello'), 'the ended turn on screen');
    expect(convo(r.container)).not.toContain('The reply');

    // The record arrives: the reply, then the answer and the run's end.
    state.text = { prompt: 'hello', reply: 'The reply' };
    push(ev({ session: 's1', kind: 'model.responded', turn: 'T1', exchange: 'x1', status: 200, text: 'The reply' }));
    push(ev({ session: 's1', kind: 'turn.completed', turn: 'T1' }));
    push(ev({ session: 's1', kind: 'run.ended', turn: 'T1' }));
    await flushTurns();
    await until(() => convo(r.container).includes('The reply'), 'the reply once the record arrived');
  });
});
