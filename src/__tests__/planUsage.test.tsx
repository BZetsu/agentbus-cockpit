// @vitest-environment jsdom
// What is left of each agent's own plan, under its name in the Agents
// column, from the subscription's usage (GET /api/v0/subscriptions): one
// quiet bar for the longest window, its words in the bar's tooltip, and the
// line "5h · 62% left · 14:20" for the shortest. Nothing
// without a reading. A subscription agent's turn end reads it again.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { AgentsColumn } from '../components/AgentsColumn';
import { isReset, leftNow, planLine, shortLabel, shortLine, stale, usageOf, windowLabel } from '../components/PlanUsage';
import { CockpitEvent, DataSource, PlanReading, RunnerInfo, SavedAgent, SubscriptionList } from '../types';
import { ev, flushTurns, liveReplay, render, unmountAll, until } from './helpers';

// Local times, so the line reads the same in every time zone.
const now = new Date(2026, 10, 14, 10, 0);
const iso = (d: Date) => d.toISOString();
const minutes = (n: number) => new Date(now.getTime() + n * 60000);

const fiveHour: PlanReading = {
  window: '5h', window_minutes: 300, used_percent: 38, status: 'allowed',
  resets_at: iso(new Date(2026, 10, 14, 14, 20)), read_at: iso(minutes(-2)),
};
const weekly: PlanReading = {
  window: '7d', window_minutes: 10080, used_percent: 69, status: 'allowed',
  resets_at: iso(new Date(2026, 10, 20, 9, 0)), read_at: iso(minutes(-2)),
};

const claude: SavedAgent = { id: 'claude', name: 'Claude Code', harness: 'claude', access: 'subscription' };
const codex: SavedAgent = { id: 'codex', name: 'Codex', harness: 'codex', access: 'subscription' };

const subs = (usage?: PlanReading[]): SubscriptionList => ({
  subscriptions: [
    { harness: 'claude', connected: true, expired: false, usage },
    { harness: 'codex', connected: true, expired: false },
  ],
});

afterEach(() => {
  unmountAll();
  document.body.innerHTML = '';
});

describe('the plan line', () => {
  it('names the window, what is left and when it resets', () => {
    expect(planLine({ ...fiveHour, used_percent: 38 }, now)).toBe('5-hour limit · 62% left · resets 14:20');
    expect(shortLine({ ...fiveHour, used_percent: 38 }, now)).toBe('5h · 62% left · 14:20');
    expect(shortLabel({ ...fiveHour, window_minutes: 7 * 24 * 60 })).toBe('7d');
    expect(planLine(weekly, now)).toBe(`Weekly limit · 31% left · resets ${new Date(2026, 10, 20, 9, 0).toLocaleDateString([], { weekday: 'short' })} 09:00`);
  });
  it('names other windows by their length, or by the vendor when it gave none', () => {
    expect(windowLabel({ ...fiveHour, window_minutes: 60 })).toBe('1-hour limit');
    expect(windowLabel({ ...fiveHour, window_minutes: 2880 })).toBe('2-day limit');
    expect(windowLabel({ ...fiveHour, window_minutes: 90 })).toBe('90-minute limit');
    expect(windowLabel({ ...fiveHour, window: 'primary', window_minutes: undefined })).toBe('primary limit');
  });
  it('never shows less than 0% or more than 100% left', () => {
    expect(planLine({ ...fiveHour, used_percent: 104 }, now)).toMatch(/· 0% left ·/);
    expect(planLine({ ...fiveHour, used_percent: 0 }, now)).toMatch(/· 100% left ·/);
  });
  it('says "as of" once the reading is older than a tenth of its window, or its window reset since', () => {
    expect(stale({ ...fiveHour, read_at: iso(minutes(-29)) }, now)).toBe(false);
    const old = { ...fiveHour, read_at: iso(minutes(-31)) };
    expect(stale(old, now)).toBe(true);
    expect(planLine(old, now)).toBe('5-hour limit · 62% left · resets 14:20 · as of 09:29');
    // A window whose reset time has passed is reset: what the reading said is
    // over, and what was used since shows after the next turn.
    const reset = { ...fiveHour, resets_at: iso(minutes(-1)) };
    expect(planLine(reset, now)).toBe('5-hour limit · reset at 09:59 · use since then shows after the next turn');
    // A week's reading holds longer.
    expect(stale({ ...weekly, read_at: iso(minutes(-600)) }, now)).toBe(false);
  });
  it('reads a window past its reset time as reset, its use unknown (not full) until a new reading', () => {
    const spent = { ...fiveHour, used_percent: 100, resets_at: iso(minutes(-240)), read_at: iso(minutes(-400)) };
    expect(isReset(spent, now)).toBe(true);
    expect(leftNow(spent, now)).toBeUndefined();
    expect(shortLine(spent, now)).toBe('5h · reset at 06:00');
    // Before its reset time the reading holds, used up as it says.
    const live = { ...spent, resets_at: iso(minutes(30)) };
    expect(isReset(live, now)).toBe(false);
    expect(leftNow(live, now)).toBe(0);
    expect(shortLine(live, now)).toBe('5h · 0% left · 10:30');
    // No reset time: never claimed reset.
    expect(isReset({ ...spent, resets_at: undefined }, now)).toBe(false);
  });
});

describe('a reading with no number', () => {
  // The API always sends used_percent (a number), but a reading that lacks
  // it, or holds null, is unknown: never 100% left.
  for (const [what, used] of [['absent', undefined], ['null', null], ['not a number', 'x']] as const) {
    it(`says unknown when used_percent is ${what}`, () => {
      const p = { ...fiveHour, used_percent: used } as unknown as PlanReading;
      expect(leftNow(p, now)).toBeUndefined();
      expect(planLine(p, now)).toBe('5-hour limit · unknown · resets 14:20');
      expect(shortLine(p, now)).toBe('5h · unknown · 14:20');
    });
  }
});

describe('usageOf', () => {
  it('lists the readings shortest window first, one of unknown length last', () => {
    const odd = { ...fiveHour, window: 'primary', window_minutes: undefined };
    expect(usageOf(claude, subs([weekly, odd, fiveHour]), null, now)?.map((p) => p.window)).toEqual(['5h', '7d', 'primary']);
  });
  it('is nothing before a reading, for a harness not connected, or for another access', () => {
    expect(usageOf(claude, subs(), null, now)).toBeUndefined();
    expect(usageOf(claude, subs([]), null, now)).toBeUndefined();
    expect(usageOf(codex, subs([fiveHour]), null, now)).toBeUndefined();
    expect(usageOf(claude, undefined, null, now)).toBeUndefined();
    expect(usageOf({ ...claude, access: 'api' }, subs([fiveHour]), null, now)).toBeUndefined();
    const off: SubscriptionList = { subscriptions: [{ harness: 'claude', connected: false, expired: false, usage: [fiveHour] }] };
    expect(usageOf(claude, off, null, now)).toBeUndefined();
  });
});

const runner = (id: string): RunnerInfo => ({ id, name: id, role: 'runner', online: true, last_seen: iso(now), labels: [], harnesses: [] });
const on = (id: string, p: Partial<PlanReading>): PlanReading => ({ ...weekly, runner: id, ...p });
const noNumber = { used_percent: undefined } as unknown as Partial<PlanReading>;

describe('which readings show', () => {
  const shown = (usage: PlanReading[], runners: RunnerInfo[] | null | undefined) =>
    usageOf(claude, subs(usage), runners, now)?.map((p) => leftNow(p, now));
  const both = (a: PlanReading, b: PlanReading) => [[a, b], [b, a]];

  it('shows the least left of two windows of one length', () => {
    for (const u of both(on('r1', { window: 'gemini-weekly', used_percent: 75 }), on('r1', { window: '3p-weekly', used_percent: 0 }))) {
      expect(shown(u, [runner('r1')])).toEqual([25]);
    }
  });
  it("never shows a retired runner's reading, even alone or the lowest", () => {
    expect(shown([on('old', { used_percent: 99 })], [runner('r1')])).toBeUndefined();
    expect(shown([on('old', { used_percent: 99 }), on('r1', { used_percent: 10 })], [runner('r1')])).toEqual([90]);
  });
  it("shows codex's 68% used on a current runner, not 36% on a retired one", () => {
    for (const usage of both(on('old', { window: 'secondary', used_percent: 36 }), on('r1', { window: 'secondary', used_percent: 68 }))) {
      const list: SubscriptionList = { subscriptions: [{ harness: 'codex', usage }] };
      expect(usageOf(codex, list, [runner('r1')], now)?.map((p) => p.used_percent)).toEqual([68]);
    }
  });
  it('shows the lower of two current runners', () => {
    for (const u of both(on('r1', { used_percent: 40 }), on('r2', { used_percent: 60 }))) {
      expect(shown(u, [runner('r1'), runner('r2')])).toEqual([40]);
    }
  });
  it("keeps each runner's newest reading of a window, though an older one had less left", () => {
    for (const u of both(on('r1', { used_percent: 90, read_at: iso(minutes(-60)) }), on('r1', { used_percent: 5 }))) {
      expect(shown(u, [runner('r1')])).toEqual([95]);
    }
  });
  it('lets an unknown reading neither hide a known one nor count as full', () => {
    const known = on('r1', { used_percent: 75, read_at: iso(minutes(-60)) });
    const reset = on('r2', { used_percent: 90, resets_at: iso(minutes(-1)) });
    for (const other of [on('r1', noNumber), on('r2', noNumber), on('r1', { window: '3p-weekly', ...noNumber }), reset]) {
      for (const u of both(known, other)) expect(shown(u, [runner('r1'), runner('r2')])).toEqual([25]);
    }
    expect(shown([on('r1', noNumber)], [runner('r1')])).toEqual([undefined]);
  });
  it('shows no reading that names a runner while the runner list is not known', () => {
    expect(shown([on('r1', {})], undefined)).toBeUndefined();
    expect(shown([on('r1', {})], null)).toBeUndefined();
  });
});

const rowOf = (c: HTMLElement, id: string) => c.querySelector(`[data-agent="${id}"]`)!;
const barOf = (row: Element) => row.querySelector('.quota') as HTMLElement;

// The card reads the clock: pin it to the readings' day, so their reset
// times are ahead as written (Date only; timers stay real for rendering).
const pinClock = () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
};

describe('the Agents column', () => {
  beforeEach(pinClock);
  afterEach(() => vi.useRealTimers());
  it('shows the longest window on the bar, in its tooltip, and the shortest on the line', async () => {
    const r = await render(
      <AgentsColumn agents={[claude, codex]} selectedAgentId={null} onSelectAgent={() => undefined} subscriptions={subs([{ ...fiveHour, read_at: iso(new Date()), resets_at: iso(new Date(Date.now() + 2 * 3600000)) }, { ...weekly, read_at: iso(new Date()), resets_at: iso(new Date(Date.now() + 3 * 86400000)) }])} />
    );
    const row = rowOf(r.container, 'claude');
    const bar = barOf(row);
    expect(bar.getAttribute('aria-valuenow')).toBe('31');
    expect((bar.querySelector('i') as HTMLElement).style.width).toBe('31%');
    const day = new Date(now.getTime() + 3 * 86400000).toLocaleDateString([], { weekday: 'short' });
    expect(bar.getAttribute('title')).toBe(`Weekly limit · 31% left · resets ${day} 10:00`);
    expect(bar.getAttribute('aria-label')).toBe(bar.getAttribute('title'));
    expect(row.querySelector('.plan-line')?.textContent).toMatch(/^5h · 62% left · (\w+ )?\d\d:\d\d$/);
    const other = rowOf(r.container, 'codex');
    expect(other.querySelector('.quota')).toBeNull();
    expect(other.querySelector('.plan-line')).toBeNull();
  });
  it("reads the bar and its tooltip from the current runners' lowest reading", async () => {
    const r = await render(
      <AgentsColumn
        agents={[claude]}
        selectedAgentId={null}
        onSelectAgent={() => undefined}
        machines={[runner('r1')]}
        subscriptions={subs([on('r1', { window: 'gemini-weekly', used_percent: 75 }), on('r1', { window: '3p-weekly', used_percent: 0 }), on('old', { used_percent: 99 })])}
      />
    );
    const row = rowOf(r.container, 'claude');
    expect(barOf(row).getAttribute('aria-valuenow')).toBe('25');
    expect(barOf(row).className).toBe('quota');
    expect(barOf(row).getAttribute('title')).toMatch(/^Weekly limit · 25% left/);
    expect(row.querySelector('.plan-line')).toBeNull();
  });
  it('shows one window on the bar only, its words on hover', async () => {
    const r = await render(
      <AgentsColumn agents={[claude]} selectedAgentId={null} onSelectAgent={() => undefined} subscriptions={subs([weekly])} />
    );
    const row = rowOf(r.container, 'claude');
    expect(barOf(row).getAttribute('aria-valuenow')).toBe('31');
    expect(barOf(row).getAttribute('title')).toMatch(/^Weekly limit · 31% left/);
    expect(row.querySelector('.plan-line')).toBeNull();
  });
  it("puts 'as of' in the tooltip when the bar's reading is stale", async () => {
    const old = { ...weekly, read_at: new Date(Date.now() - 20 * 3600000).toISOString(), resets_at: new Date(Date.now() + 86400000).toISOString() };
    const r = await render(
      <AgentsColumn agents={[claude]} selectedAgentId={null} onSelectAgent={() => undefined} subscriptions={subs([old])} />
    );
    expect(barOf(rowOf(r.container, 'claude')).getAttribute('title')).toMatch(/ · as of /);
  });
  it('shows a bar whose use is unknown as unknown: no fill, no value, never 100% left', async () => {
    const unknown = { ...weekly, used_percent: null, read_at: iso(new Date()), resets_at: iso(new Date(Date.now() + 86400000)) } as unknown as PlanReading;
    const r = await render(
      <AgentsColumn agents={[claude]} selectedAgentId={null} onSelectAgent={() => undefined} subscriptions={subs([unknown])} />
    );
    const bar = barOf(rowOf(r.container, 'claude'));
    expect(bar.classList.contains('unknown')).toBe(true);
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(bar.getAttribute('aria-valuetext')).toBe('unknown');
    expect(bar.querySelector('i')).toBeNull();
    expect(bar.getAttribute('title')).toMatch(/^Weekly limit · unknown/);
    expect(bar.getAttribute('title')).not.toMatch(/100% left/);
  });
  it('shows a window that reset since its reading as unknown, not full', async () => {
    const reset = { ...weekly, used_percent: 90, read_at: iso(new Date(Date.now() - 8 * 86400000)), resets_at: iso(new Date(Date.now() - 3600000)) };
    const r = await render(
      <AgentsColumn agents={[claude]} selectedAgentId={null} onSelectAgent={() => undefined} subscriptions={subs([reset])} />
    );
    const bar = barOf(rowOf(r.container, 'claude'));
    expect(bar.classList.contains('unknown')).toBe(true);
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(bar.querySelector('i')).toBeNull();
  });
  it('colours the bar by the known windows only', async () => {
    const low = { ...fiveHour, used_percent: 85, read_at: iso(new Date()), resets_at: iso(new Date(Date.now() + 3600000)) };
    const unknown = { ...weekly, used_percent: undefined, read_at: iso(new Date()), resets_at: iso(new Date(Date.now() + 86400000)) } as unknown as PlanReading;
    const r = await render(
      <AgentsColumn agents={[claude]} selectedAgentId={null} onSelectAgent={() => undefined} subscriptions={subs([low, unknown])} />
    );
    const row = rowOf(r.container, 'claude');
    // The weekly bar is unknown; the 5-hour line still says what it knows.
    expect(barOf(row).classList.contains('unknown')).toBe(true);
    expect(row.querySelector('.plan-line')?.textContent).toMatch(/^5h · 15% left/);
  });
});

// The cockpit reads the subscriptions again when a subscription agent's
// turn ends, not only once a minute; an API-key agent's turn end does not.
describe("reading usage at a turn's end", () => {
  // The clock is the test's: the once-a-minute read does not come.
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const turn = (session: string, t: string, access?: string): CockpitEvent[] => [
    ev({ session, kind: 'turn.started', turn: t, text: 'hi', agent: 'claude', agent_id: 'claude', folder: '/w', ...(access ? { access } : {}) }),
    ev({ session, kind: 'model.requested', turn: t, exchange: `x-${t}`, model: 'm' }),
    ev({ session, kind: 'model.responded', turn: t, exchange: `x-${t}`, status: 200, text: 'ok', stop_reason: 'end_turn' }),
  ];
  const done = (session: string, t: string) => ev({ session, kind: 'turn.completed', turn: t, exchange: `x-${t}`, outcome: 'finished' });

  it("reads again on a subscription turn's turn.completed, and not on an API-key one's", async () => {
    const live = liveReplay([]);
    const listSubscriptions = vi.fn(async () => subs([fiveHour]));
    const src: DataSource = { ...live.source, listAgents: async () => [claude], listSubscriptions };
    const r = await render(<App dataSource={src} />);
    await until(() => listSubscriptions.mock.calls.length >= 1, 'the first read');
    await until(() => r.container.querySelector('#agents .quota') !== null, 'the bar');
    const before = listSubscriptions.mock.calls.length;

    // An API-key agent's turn: no read.
    for (const e of turn('s2', 'T2', 'api')) await act(async () => live.push(e));
    await act(async () => live.push(done('s2', 'T2')));
    await flushTurns();
    expect(listSubscriptions.mock.calls.length).toBe(before);

    // A subscription agent's turn: read at its end.
    for (const e of turn('s1', 'T1')) await act(async () => live.push(e));
    expect(listSubscriptions.mock.calls.length).toBe(before);
    await act(async () => live.push(done('s1', 'T1')));
    await until(() => listSubscriptions.mock.calls.length === before + 1, 'a read at the turn end');
  });
});

describe('the bar colour', () => {
  beforeEach(pinClock);
  afterEach(() => vi.useRealTimers());
  it('is red at 5% left or less in any window, yellow at 20% or less, plain otherwise', async () => {
    const at = (used: number[]) =>
      render(
        <AgentsColumn
          agents={[claude]}
          selectedAgentId={null}
          onSelectAgent={() => undefined}
          subscriptions={subs(used.map((u, i) => ({ ...(i === 0 ? fiveHour : weekly), used_percent: u })))}
        />
      ).then((r) => barOf(rowOf(r.container, 'claude')).className);
    expect(await at([8, 98])).toBe('quota out');
    expect(await at([85, 10])).toBe('quota low');
    expect(await at([8, 40])).toBe('quota');
  });
  it('does not count a window that reset since its reading: the bar shows it full', async () => {
    const r = await render(
      <AgentsColumn
        agents={[claude]}
        selectedAgentId={null}
        onSelectAgent={() => undefined}
        subscriptions={subs([
          { ...fiveHour, used_percent: 100, resets_at: iso(minutes(-240)), read_at: iso(minutes(-400)) },
          { ...weekly, used_percent: 26 },
        ])}
      />
    );
    const row = rowOf(r.container, 'claude');
    expect(barOf(row).className).toBe('quota');
    expect(barOf(row).getAttribute('aria-valuenow')).toBe('74');
    expect(row.querySelector('.plan-line')?.textContent).toBe('5h · reset at 06:00');
  });
});

