// @vitest-environment jsdom
// The mark of an old session in the Sessions list: nothing running or waiting
// in it, and no activity for OLD_AFTER_DAYS.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGO_TICK_MS, SessionsColumn } from '../components/SessionsColumn';
import { ApiTurn } from '../data/jobs';
import { OLD_AFTER_DAYS } from '../data/oldSession';
import { workTree } from '../data/tree';
import { createEmptyUsage } from '../data/turns';
import { SessionSummary } from '../types';
import { render, unmountAll } from './helpers';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const LIMIT = 7 * DAY;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

function row(idleMs: number, fields: Partial<SessionSummary> = {}): SessionSummary {
  const last = new Date(NOW - idleMs).toISOString();
  return {
    id: 's1', title: 'fix it', agent: 'claude', client: 'claude', started: last, last, open: false, turns: 1,
    state: 'completed', usage: createEmptyUsage(), ...fields,
  };
}

// With turns, the row has its node in the tree, as in the app; without, the
// row alone says what runs.
async function list(s: SessionSummary, turns?: Partial<ApiTurn>[]) {
  const tree = turns && workTree([s], () => turns as ApiTurn[]);
  const { container } = await render(<SessionsColumn sessions={[s]} nodeOf={tree?.node} selectedSessionId={null} onSelectSession={() => {}} />);
  return container;
}
const mark = (c: HTMLElement) => c.querySelector('.sess .s-icons .s-old');

describe('an old session', () => {
  it('is one with no activity for 7 days: not just under, and at 7', async () => {
    expect(OLD_AFTER_DAYS).toBe(7);
    expect(mark(await list(row(LIMIT - 1)))).toBeNull();
    expect(mark(await list(row(LIMIT)))?.getAttribute('aria-label')).toBe('Old: no activity for 7 days');
  });

  it('says the real number of days, in its tooltip and its name, and is no button', async () => {
    const m = mark(await list(row(12 * DAY + 5000), [{ id: 't1', number: 1, state: 'completed' }]))!;
    expect(m.getAttribute('title')).toBe('Old: no activity for 12 days');
    expect(m.getAttribute('aria-label')).toBe('Old: no activity for 12 days');
    expect(m.getAttribute('role')).toBe('img');
    expect(m.tagName).toBe('SPAN');
  });

  it.each(['working', 'submitted', 'waiting-for-approval'] as const)('is not one with a turn %s, by the turn list or by its row', async (state) => {
    expect(mark(await list(row(12 * DAY), [{ id: 't1', number: 1, state }]))).toBeNull();
    expect(mark(await list(row(12 * DAY, { state })))).toBeNull();
  });

  it('is not one that waits on a session it asked', async () => {
    const s = row(12 * DAY);
    const asked = row(0, { id: 's2', state: 'working', open: true, origin: { kind: 'asked', session: 's1' } as SessionSummary['origin'] });
    const tree = workTree([s, asked]);
    const { container } = await render(<SessionsColumn sessions={[s]} nodeOf={tree.node} selectedSessionId={null} onSelectSession={() => {}} />);
    expect(mark(container)).toBeNull();
  });

  it('shows its lock only when it is archived', async () => {
    const c = await list(row(12 * DAY, { archived: true }));
    expect(c.querySelector('.s-lock')).not.toBeNull();
    expect(mark(c)).toBeNull();
  });

  it('has no mark when its last activity is not known', async () => {
    expect(mark(await list(row(0, { last: '' })))).toBeNull();
  });

  it('becomes old as the clock moves, with no new event', async () => {
    const c = await list(row(LIMIT - AGO_TICK_MS));
    expect(mark(c)).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(AGO_TICK_MS);
    });
    expect(mark(c)?.getAttribute('title')).toBe('Old: no activity for 7 days');
  });
});
