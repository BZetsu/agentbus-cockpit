// @vitest-environment jsdom
// A queued turn whose start time (not_before) is ahead says that time, the
// same on every screen: "retrying at" for an automatic continue (origin kind
// retry), "starts at" for any other. Past it, and with no such field, the
// usual words. A continue that was dropped says why, and never as a failure.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ConvoColumn, QueuedRow } from '../components/ConvoColumn';
import { SessionsColumn } from '../components/SessionsColumn';
import { ApiTurn, QueueSource } from '../data/jobs';
import { LiveDataSource } from '../data/LiveDataSource';
import { resetClock } from '../data/liveStatus';
import { doingLook, workTree } from '../data/tree';
import { createEmptyUsage } from '../data/turns';
import { waitOf, waitWord } from '../data/waitWord';
import { SessionDetail, SessionSummary, Turn } from '../types';
import { stateLabel, turnStateClass } from '../utils/format';
import { ev, liveReplay, MachinesView, render, shownSession, unmountAll, untilAdvanced } from './helpers';

// Local times, so the expectations hold in any time zone.
const NOW = new Date(2026, 11, 23, 10, 5).getTime();
const AT = new Date(2026, 11, 23, 10, 9).toISOString();
const TIME = new Date(AT).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const PAST = Date.parse(AT) + 1000;
const WHY = 'superseded: not needed, as turn t_2, made later in its session, goes on with the work';

const turn = (f: Partial<ApiTurn> = {}): ApiTurn => ({ id: 'q', session: 'p', agent: 'claude', folder: '/w', state: 'submitted', asked: new Date(NOW).toISOString(), ...f });
const retry = { origin: { kind: 'retry', session: 'p', turn: 't_1' } };
const CONTINUE = turn({ ...retry, not_before: AT });
const OTHER = turn({ not_before: AT });
const DROPPED = turn({ ...retry, state: 'canceled', stopped: true, error: WHY });

beforeEach(() => {
  resetClock();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe('waitWord', () => {
  it('says when a turn with a start time ahead starts', () => {
    expect(TIME).toContain('10:09');
    expect(waitWord(waitOf(CONTINUE), NOW)).toBe(`retrying at ${TIME}`);
    expect(waitWord(waitOf(OTHER), NOW)).toBe(`starts at ${TIME}`);
  });

  it('leaves the usual words once the time has passed, and with no start time', () => {
    expect(waitWord(waitOf(CONTINUE), Date.parse(AT))).toBeUndefined();
    expect(waitWord(waitOf(OTHER), PAST)).toBeUndefined();
    expect(waitWord(waitOf(turn()), NOW)).toBeUndefined();
    expect(waitWord(waitOf(turn(retry)), NOW)).toBeUndefined();
    expect(waitWord(waitOf(turn({ not_before: 'no time' })), NOW)).toBeUndefined();
  });

  it('gives the reason of a dropped continue only', () => {
    expect(waitWord(waitOf(DROPPED), NOW)).toBe(WHY);
    // One that ran and was stopped, and a stopped turn that is no continue.
    expect(waitWord(waitOf({ ...DROPPED, started_seq: 7 }), NOW)).toBeUndefined();
    expect(waitWord(waitOf({ ...DROPPED, origin: undefined }), NOW)).toBeUndefined();
  });
});

const session = (turnsList: Partial<Turn>[] = []) =>
  ({ id: 'p', title: 'p', agent: 'claude', turns: turnsList.length, turnsList, usage: createEmptyUsage(), resumable: true }) as unknown as SessionDetail;
const convo = (queued: QueuedRow[], s = session()) => (
  <ConvoColumn session={s} selectedTurn={null} onSelectTurn={() => {}} onSend={async () => undefined} pending={[]} onPending={() => {}} queuedTurns={queued} keyed />
);

describe('the conversation', () => {
  const said = async (q: Partial<QueuedRow>) => {
    const r = await render(convo([{ id: 'q', prompt: 'go on', ...q }]));
    return () => r.container.querySelector('.tb.pending .tb-state')!.textContent;
  };

  it('a continue says when it retries, then the usual words once that has passed', async () => {
    const words = await said({ retry: true, notBefore: AT });
    expect(words()).toBe(`retrying at ${TIME}`);
    await pass(PAST - NOW);
    expect(words()).toBe('submitted · waiting for a runner');
  });

  it('another turn with a start time says when it starts, also behind other turns', async () => {
    const words = await said({ notBefore: AT, ahead: 1 });
    expect(words()).toBe(`starts at ${TIME}`);
    await pass(PAST - NOW);
    expect(words()).toBe('submitted · runs after the working turn');
  });

  it('an ordinary queued turn reads as before', async () => {
    expect((await said({}))()).toBe('submitted · waiting for a runner');
    expect((await said({ ahead: 2 }))()).toBe('submitted · runs after 2 turns');
  });

  it('through the app: the turn list’s start time and origin reach the row', async () => {
    const lr = liveReplay([
      ev({ session: 'p', kind: 'session.registered', agent: 'claude', folder: '/w' }),
      ev({ session: 'p', kind: 'turn.started', turn: 'T1', exchange: 'x1', text: 'first', agent: 'claude', folder: '/w' }),
      ev({ session: 'p', kind: 'run.ended', turn: 'T1' }),
    ]);
    const queue: QueueSource = { address: 'http://cockpit.test', pollMs: 10, listTurns: async () => [CONTINUE], stop: async () => {} };
    const r = await render(<App dataSource={lr.source} queue={queue} />);
    const words = () => r.container.querySelector('.tb.pending .tb-state')?.textContent;
    await untilAdvanced(() => shownSession(r.container) === 'p' && !!words(), 'the queued continue', 10);
    expect(words()).toBe(`retrying at ${TIME}`);
  });

  it('a dropped continue, as the API lists it, shows its reason and no failure', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ store: 's', seq: 1, turns: [DROPPED], next_before: null }), { status: 200 }));
    const { turns } = await new LiveDataSource({ baseUrl: 'http://cockpit.test' }).getTurns('p');
    expect(stateLabel(turns[0])).toBe(WHY);
    expect(turnStateClass(turns[0])).toBe('dim');
    const r = await render(convo([], session(turns)));
    expect(r.container.querySelector('[data-dropped="q"]')!.textContent).toBe(WHY);
    expect(r.container.querySelector('.bad, .failed')).toBeNull();
    expect(r.container.textContent).not.toContain('failed');
  });
});

describe('the other screens', () => {
  const row = { id: 'p', title: 'p', agent: 'claude', client: 'claude', turns: 0, usage: createEmptyUsage() } as unknown as SessionSummary;
  const node = (...turns: ApiTurn[]) => workTree([row], () => turns).node('p')!;

  it('Waiting on, the map and the session list say it', async () => {
    expect(doingLook(node(CONTINUE), NOW)).toEqual({ word: `retrying at ${TIME}`, cls: 'dim' });
    expect(doingLook(node(OTHER), NOW).word).toBe(`starts at ${TIME}`);
    expect(doingLook(node(CONTINUE), PAST).word).toBe('submitted');
    expect(doingLook(node(turn()), NOW).word).toBe('submitted');
    // A turn that may start now is the session's next one.
    expect(doingLook(node(OTHER, turn({ id: 'q2' })), NOW).word).toBe('submitted');
    const n = node(CONTINUE);
    const r = await render(<SessionsColumn sessions={[row]} selectedSessionId={null} onSelectSession={() => {}} nodeOf={() => n} />);
    const dot = () => r.container.querySelector('.s-icons .live')!.getAttribute('title');
    expect(dot()).toBe(`retrying at ${TIME}`);
    await pass(PAST - NOW);
    expect(dot()).toBe('submitted');
  });

  it('the queue says it as why the turn waits', async () => {
    const r = await render(<MachinesView runners={[]} error={null} queue={{ turns: [CONTINUE, { ...OTHER, id: 'o', ahead: 1 }, turn({ id: 'n' })], error: null }} />);
    const why = (id: string) => r.container.querySelector(`[data-turn="${id}"] td.dim`)!.textContent;
    expect([why('q'), why('o'), why('n')]).toEqual([`retrying at ${TIME}`, `starts at ${TIME}`, 'for a free runner']);
    await pass(PAST - NOW);
    expect([why('q'), why('o')]).toEqual(['for a free runner', '1 earlier turn of its session']);
  });
});
