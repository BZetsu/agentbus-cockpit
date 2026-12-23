import type { SavedAgent } from '../types';
// @vitest-environment jsdom
// One level plus counts in every view; the map is the one place the whole
// tree of asks is drawn (his rule, 2026-12-09 18:20 and 18:30). The tree
// follows who asked (origin kind asked), and one helper (data/tree.ts) feeds
// the Sessions list, Waiting on and the map, so they always agree.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ConvoColumn } from '../components/ConvoColumn';
import { MapPage } from '../components/MapPage';
import { SessionsColumn } from '../components/SessionsColumn';
import { shownAskers } from '../data/breadcrumb';
import { ApiTurn } from '../data/jobs';
import { belowWord, doingLook, toneOf, runningAsks, startedByPerson, turnsBelow, workTree } from '../data/tree';
import { createEmptyUsage } from '../data/turns';
import { SessionDetail, SessionSummary } from '../types';
import { click, ev, liveReplay, render, rowSession, unmountAll, until } from './helpers';

afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

function row(id: string, fields: Partial<SessionSummary> = {}): SessionSummary {
  return { id, title: `title ${id}`, agent: 'claude', client: 'claude', turns: 1, started: `2026-12-09T10:00:${String(ORDER.indexOf(id) + 10)}Z`, usage: createEmptyUsage(), ...fields } as unknown as SessionSummary;
}
const ORDER = ['p', 'b1', 'b2', 'c', 'r', 'g', 'n', 'old'];
const asked = (by: string) => ({ origin: { kind: 'asked' as const, session: by, turn: `${by}-T` } });

// The person's coordinator p asked b1 (running), b2 (finished) and c (a
// command, running). b1 asked r (running), and r asked g (running).
const SESSIONS = [
  row('p'),
  row('b1', asked('p')),
  row('b2', { ...asked('p'), state: 'completed' }),
  row('c', { ...asked('p'), agent: 'shell', first_agent: 'shell', title: 'make gate' }),
  row('r', asked('b1')),
  row('g', asked('r')),
];
const TURNS: ApiTurn[] = [
  { id: 'P1', session: 'p', number: 1, agent: 'claude', folder: '/w', state: 'completed' },
  { id: 'B11', session: 'b1', number: 1, agent: 'claude', folder: '/w', state: 'working', started: '2026-12-09T10:00:00Z' },
  { id: 'B21', session: 'b2', number: 1, agent: 'claude', folder: '/w', state: 'completed' },
  { id: 'C1', session: 'c', number: 1, agent: 'shell', folder: '/w', state: 'working' },
  { id: 'R1', session: 'r', number: 1, agent: 'codex', folder: '/w', state: 'completed' },
  { id: 'G1', session: 'g', number: 1, agent: 'claude', folder: '/w', state: 'working' },
] as ApiTurn[];
const turnsOf = (s: string) => TURNS.filter((t) => t.session === s);

function detail(id: string): SessionDetail {
  return { id, title: id, agent: 'claude', turns: 0, turnsList: [], usage: createEmptyUsage() } as unknown as SessionDetail;
}

describe('the tree of asks', () => {
  it('follows who asked: the person’s session is the one root, each ask under its asker', () => {
    const t = workTree(SESSIONS, turnsOf);
    expect(t.roots.map((n) => n.id)).toEqual(['p']);
    expect(t.node('p')!.children.map((n) => n.id)).toEqual(['b1', 'b2', 'c']);
    expect(t.node('r')!.children.map((n) => n.id)).toEqual(['g']);
  });

  it('counts only the asks still under way: a finished ask is never counted', () => {
    const t = workTree(SESSIONS, turnsOf);
    // b1 and c run; b2 finished.
    expect(t.node('p')!.running).toBe(2);
    // r's own turn ended, but g, which it asked, runs: r waits, and counts.
    expect(t.node('r')).toMatchObject({ doing: 'waiting', running: 1, live: true });
    expect(runningAsks(t, 'p').map((n) => n.id)).toEqual(['b1', 'c']);
  });

  it('Stop on a row reaches every turn under way there and below it', () => {
    const t = workTree(SESSIONS, turnsOf);
    expect(turnsBelow(t.node('b1')!).sort()).toEqual(['B11', 'G1']);
  });

  it('the list holds only what the person started: no asked session, no command', () => {
    expect(SESSIONS.filter(startedByPerson).map((s) => s.id)).toEqual(['p']);
    expect(startedByPerson(row('x', { agent: 'shell', first_agent: 'shell' }))).toBe(false);
  });

  it('a loop in the records is cut, not followed for ever', () => {
    const t = workTree([row('a', asked('b')), row('b', asked('a'))]);
    expect(t.roots.length).toBe(1);
  });
});

describe('the Sessions list', () => {
  it('leaves out asked sessions and commands', async () => {
    const lr = liveReplay([
      ev({ session: 'p', kind: 'turn.started', turn: 'T1', text: 'coordinate', agent: 'claude', folder: '/w' }),
      ev({ session: 'p', kind: 'run.ended', turn: 'T1' }),
      ev({ session: 'b', kind: 'turn.started', turn: 'B1', text: 'build', agent: 'claude', folder: '/w', origin: { kind: 'asked', session: 'p', turn: 'T1' } }),
      ev({ session: 'c', kind: 'turn.started', turn: 'C1', text: 'make gate', agent: 'shell', folder: '/w', origin: { kind: 'asked', session: 'p', turn: 'T1' } }),
    ]);
    const r = await render(<App dataSource={lr.source} />);
    const listed = () => Array.from(r.container.querySelectorAll('#sessions [data-session]')).map((x) => rowSession(x));
    await until(() => listed().includes('p'), 'the person’s session listed');
    expect(listed()).toEqual(['p']);
    r.unmount();
  });

  it('a row is the title, the status icon, cost and time: no count, no status block, no badge, no vendor', async () => {
    const t = workTree(SESSIONS, turnsOf);
    const r = await render(<SessionsColumn sessions={[SESSIONS[0]]} selectedSessionId={null} onSelectSession={() => {}} nodeOf={t.node} />);
    const card = r.container.querySelector('#sessions [data-session="p"]')!.closest('.sess')!;
    expect(card.querySelectorAll('.s-below, .s-asks, .status-row, .kind-pill, .row-who, .s-from, .s-ag').length).toBe(0);
    expect(card.textContent).not.toMatch(/running below|asked|waiting on/);
    expect(card.textContent).not.toMatch(/Claude|Codex|claude/);
    // Its own turn is done while its asks run: grey, the word on hover.
    expect(card.querySelector('.live')!.className).toBe('live dim');
    expect(card.querySelector('.live')!.getAttribute('title')).toBe('waiting on 2');
  });

  it('a row whose asks all finished shows no running dot', async () => {
    const done: ApiTurn[] = TURNS.map((x) => ({ ...x, state: 'completed' }) as ApiTurn);
    const t = workTree(SESSIONS, (s) => done.filter((x) => x.session === s));
    const r = await render(<SessionsColumn sessions={[SESSIONS[0]]} selectedSessionId={null} onSelectSession={() => {}} nodeOf={t.node} />);
    expect(r.container.querySelector('#sessions .live')).toBeNull();
  });

  it('the map button sits at the right edge of the All agents row, not the header, and opens the map', async () => {
    const onMap = vi.fn();
    const r = await render(
      <SessionsColumn sessions={[SESSIONS[0]]} selectedSessionId={null} onSelectSession={() => {}} onListAgent={() => {}} agents={[]} onMap={onMap} onNewSession={() => {}} />
    );
    const head = r.container.querySelector('#sessions > header.colhead')!;
    // The header holds the title and + New only.
    expect(head.querySelector('.list-map')).toBeNull();
    expect(head.lastElementChild!.classList.contains('new-session')).toBe(true);
    const bar = r.container.querySelector('#sessions .colbody > .list-bar')!;
    expect(bar.firstElementChild!.textContent).toContain('All agents');
    expect(bar.lastElementChild!.classList.contains('list-map')).toBe(true);
    await click(bar.querySelector('.list-map'));
    expect(onMap).toHaveBeenCalled();
  });
});

describe('Waiting on', () => {
  const waits = runningAsks(workTree(SESSIONS, turnsOf), 'p');

  it('shows one level only: the sessions this one asked, never theirs', async () => {
    const r = await render(<ConvoColumn session={detail('p')} selectedTurn={null} onSelectTurn={() => {}} waits={waits} />);
    const rows = [...r.container.querySelectorAll('.waiting-on .wait-row')];
    expect(rows.map((x) => x.getAttribute('data-session'))).toEqual(['b1', 'c']);
    // r and g, asked below b1, are not here: b1's own Waiting on shows r.
    expect(r.container.querySelector('.waiting-on [data-session="r"], .waiting-on [data-session="g"]')).toBeNull();
  });

  it('each row is one line: dot, kind pill, title, state, time, Stop; no vendor', async () => {
    const r = await render(
      <ConvoColumn session={detail('p')} selectedTurn={null} onSelectTurn={() => {}} waits={waits} onStopAsked={async () => 'stopping' as const} onOpenSession={() => {}} />
    );
    const row = r.container.querySelector('.waiting-on [data-session="b1"]')!;
    expect([...row.children].map((c) => c.className)).toEqual(['live run', 'chip kind-pill', 'wait-title', 'wait-state run', 'wait-time', 'wait-stop-slot']);
    expect(row.querySelector('.kind-pill')!.textContent).toBe('agent');
    expect(r.container.querySelector('.waiting-on [data-session="c"] .kind-pill')!.textContent).toBe('command');
    expect(row.querySelector('.live')!.getAttribute('title')).toBe('working');
    expect(row.querySelector('.wait-title')!.textContent).toBe('title b1');
    expect(row.querySelector('.wait-state')!.textContent).toBe('working');
    expect(row.textContent).not.toMatch(/Claude|Codex|claude|opus/);
  });

  it('every row has Stop, a "waiting on N" row too, and it stops every turn under it', async () => {
    const t = workTree(SESSIONS, turnsOf);
    const onStop = vi.fn(async (_turn: string) => 'stopping' as const);
    const r = await render(
      <ConvoColumn session={detail('b1')} selectedTurn={null} onSelectTurn={() => {}} waits={runningAsks(t, 'b1')} onStopAsked={onStop} />
    );
    const row = r.container.querySelector('.waiting-on [data-session="r"]')!;
    expect(row.querySelector('.wait-state')!.textContent).toBe('waiting on 1');
    await click(row.querySelector('.wait-stop'));
    expect(onStop.mock.calls.map((c) => c[0])).toEqual(['G1']);
  });

  it('its title opens that session', async () => {
    const onOpen = vi.fn();
    const r = await render(<ConvoColumn session={detail('p')} selectedTurn={null} onSelectTurn={() => {}} waits={waits} onOpenSession={onOpen} />);
    await act(async () => r.container.querySelector<HTMLButtonElement>('.waiting-on [data-session="b1"] .origin-link')!.click());
    expect(onOpen).toHaveBeenCalledWith('b1');
  });

  it('goes when nothing is under way', async () => {
    const r = await render(<ConvoColumn session={detail('p')} selectedTurn={null} onSelectTurn={() => {}} waits={[]} />);
    expect(r.container.querySelector('.waiting-on')).toBeNull();
  });
});

describe('the breadcrumb', () => {
  it('is one short line: the top asker and the direct one, "…" for the rest', () => {
    const c = (id: string) => ({ id, label: id });
    expect(shownAskers([c('a'), c('me')])).toEqual([c('a')]);
    expect(shownAskers([c('a'), c('b'), c('me')])).toEqual([c('a'), c('b')]);
    expect(shownAskers([c('a'), c('b'), c('d'), c('e'), c('me')])).toEqual([c('a'), null, c('e')]);
  });
});

describe('a session whose newest turn failed', () => {
  // The row has not caught up (it still says working); the turn list holds
  // the newest turn, and it failed.
  const rows = [row('p', { turns: 1 }), row('f', { ...asked('p'), state: 'working', turns: 2 })];
  const turns = [
    { id: 'P1', session: 'p', number: 1, agent: 'claude', folder: '/w', state: 'completed' },
    { id: 'F1', session: 'f', number: 1, agent: 'claude', folder: '/w', state: 'completed' },
    { id: 'F2', session: 'f', number: 2, agent: 'claude', folder: '/w', state: 'failed' },
  ] as ApiTurn[];
  const t = workTree(rows, (s) => turns.filter((x) => x.session === s));

  it('reads as failed, not working, and is not counted as running', () => {
    expect(t.node('f')!.live).toBe(false);
    expect(t.node('p')!.running).toBe(0);
    expect(doingLook(t.node('f')!, 0)).toEqual({ word: 'failed', cls: 'bad' });
  });

  it('shows failed in the Sessions list', async () => {
    // The person started it; its row still says working.
    const own = [row('s', { state: 'working', turns: 2 })];
    const ownTurns = [
      { id: 'S1', session: 's', number: 1, agent: 'claude', folder: '/w', state: 'completed' },
      { id: 'S2', session: 's', number: 2, agent: 'claude', folder: '/w', state: 'failed' },
    ] as ApiTurn[];
    const ot = workTree(own, (x) => ownTurns.filter((y) => y.session === x));
    const l = await render(<SessionsColumn sessions={own} selectedSessionId={null} onSelectSession={() => {}} nodeOf={ot.node} />);
    expect(l.container.querySelector('.s-icons .turn-state')?.getAttribute('data-state')).toBe('failed');
    l.unmount();
  });

  it('a list row the turn list says ended is not running, even when the row still says open', async () => {
    const own = [row('o', { state: 'working', open: true, turns: 1 })];
    const ownTurns = [{ id: 'O1', session: 'o', number: 1, agent: 'claude', folder: '/w', state: 'completed' }] as ApiTurn[];
    const ot = workTree(own, (x) => ownTurns.filter((y) => y.session === x));
    const l = await render(<SessionsColumn sessions={own} selectedSessionId={null} onSelectSession={() => {}} nodeOf={ot.node} />);
    expect(l.container.querySelector('.s-icons .live')).toBeNull();
    expect(l.container.querySelector('.s-icons .turn-state')?.getAttribute('data-state')).toBe('completed');
    l.unmount();
  });

  it('a list row with no tree node falls back to the row', async () => {
    const own = [row('o', { state: 'working', open: true, turns: 1 })];
    const l = await render(<SessionsColumn sessions={own} selectedSessionId={null} onSelectSession={() => {}} />);
    expect(l.container.querySelector('.s-icons .live')).not.toBeNull();
    l.unmount();
  });

  it('shows red on the map', async () => {
    window.history.replaceState(null, '', '/map');
    const r = await render(<MapPage tree={t} onOpen={() => {}} onClose={() => {}} />);
    // p is a root, so it shows; f is finished, so p's fold opens it.
    await click(r.container.querySelector('.map-node[data-session="p"] > .map-level > .map-fold .map-more'));
    const line = r.container.querySelector('.map-node[data-session="f"] > .map-line')!;
    expect(line.getAttribute('data-look')).toBe('bad');
    expect(line.getAttribute('data-state')).toBe('failed');
    expect(line.querySelector('.live')!.getAttribute('title')).toBe('failed');
    r.unmount();
  });
});

describe('the state dot', () => {
  it('is an image named by its state, in the list and on the map', async () => {
    const t = workTree(SESSIONS, turnsOf);
    window.history.replaceState(null, '', '/map');
    const m = await render(<MapPage tree={t} onOpen={() => {}} onClose={() => {}} />);
    const dot = m.container.querySelector('.map-node[data-session="b1"] > .map-line .live')!;
    expect(dot.getAttribute('role')).toBe('img');
    expect(dot.getAttribute('aria-label')).toBe('working');
    // Plain nested lists: no tree widget roles without arrow keys.
    expect(m.container.querySelector('[role="tree"], [role="treeitem"], [role="group"]')).toBeNull();
    m.unmount();
    const l = await render(<SessionsColumn sessions={[SESSIONS[0]]} selectedSessionId={null} onSelectSession={() => {}} nodeOf={t.node} />);
    const ldot = l.container.querySelector('.s-icons .live')!;
    expect(ldot.getAttribute('role')).toBe('img');
    expect(ldot.getAttribute('aria-label')).toBe("waiting on 2");
    l.unmount();
  });
});

describe('the map', () => {

  it('draws the whole tree; finished work folds to a count that opens on a click', async () => {
    window.history.replaceState(null, '', '/map');
    const t = workTree(SESSIONS, turnsOf);
    const r = await render(<MapPage tree={t} onOpen={() => {}} onClose={() => {}} />);
    const shown = () => [...r.container.querySelectorAll('.map .map-node')].map((n) => n.getAttribute('data-session'));
    // Running work always shows, at every depth; b2 finished and is folded.
    expect(shown()).toEqual(['p', 'b1', 'r', 'g', 'c']);
    const more = r.container.querySelector<HTMLButtonElement>('.map-node[data-session="p"] > .map-level > .map-fold .map-more')!;
    expect(more.textContent).toBe('1 finished');
    await click(more);
    expect(shown()).toEqual(['p', 'b1', 'r', 'g', 'c', 'b2']);
    await click(r.container.querySelector('.map-node[data-session="p"] > .map-level > .map-fold .map-more'));
    expect(shown()).not.toContain('b2');
  });

  it('each node shows its state colour, title, time and cost, and a click opens its session', async () => {
    const t = workTree([row('p', { cost_usd: 1.25 }), row('b1', asked('p'))], turnsOf);
    const onOpen = vi.fn();
    const r = await render(<MapPage tree={t} onOpen={onOpen} onClose={() => {}} />);
    const line = r.container.querySelector('.map-node[data-session="b1"] > .map-line')!;
    expect(line.getAttribute('data-look')).toBe('run');
    expect(line.querySelector('.map-time')).not.toBeNull();
    expect(r.container.querySelector('.map-node[data-session="p"] > .map-line .map-cost')!.textContent).toContain('1.25');
    await click(line.querySelector('.map-title'));
    expect(onOpen).toHaveBeenCalledWith('b1');
  });

  it('is live: a session asked after it opened shows at once', async () => {
    const before = workTree(SESSIONS.slice(0, 2), turnsOf);
    const r = await render(<MapPage tree={before} onOpen={() => {}} onClose={() => {}} />);
    expect(r.container.querySelector('.map-node[data-session="r"]')).toBeNull();
    const n = row('n', { ...asked('b1'), state: 'working' });
    await act(async () => r.root.render(<MapPage tree={workTree([...SESSIONS.slice(0, 2), n], turnsOf)} onOpen={() => {}} onClose={() => {}} />));
    expect(r.container.querySelector('.map-node[data-session="b1"] .map-node[data-session="n"]')).not.toBeNull();
  });

  it('has one view: every root shows, idle or not; below the roots one fold rule at every level', async () => {
    // done and idle are roots with nothing running; done has a finished ask.
    const rows = [...SESSIONS, row('done', { state: 'completed' }), row('d1', { ...asked('done'), state: 'completed' }), row('idle', { state: 'completed' })];
    const t = workTree(rows, turnsOf);
    window.history.replaceState(null, '', '/map');
    const r = await render(<MapPage tree={t} onOpen={() => {}} onClose={() => {}} />);
    const top = () => [...r.container.querySelectorAll('.map > .map-level > li')].map((n) => n.getAttribute('data-session') ?? n.className);
    // Every root is its own line, in the list's order; no count at the top.
    expect(top()).toEqual(['p', 'done', 'idle']);
    // A root's finished asks fold to one count that opens on a click.
    expect(r.container.querySelector('.map-node[data-session="d1"]')).toBeNull();
    const fold = () => r.container.querySelector<HTMLButtonElement>('.map-node[data-session="done"] > .map-level > .map-fold .map-more')!;
    expect(fold().textContent).toBe('1 finished');
    await click(fold());
    expect(r.container.querySelector('.map-node[data-session="d1"]')).not.toBeNull();
    expect(fold().textContent).toBe('Fold finished');
    // No view filter.
    expect(r.container.querySelector('[data-part]')).toBeNull();
    r.unmount();
  });

  it('has one title, the map’s own; the left is the Agents column', async () => {
    window.history.replaceState(null, '', '/map');
    const lr = liveReplay([]);
    const r = await render(<App dataSource={lr.source} />);
    await until(() => !!r.container.querySelector('main[aria-label="Map"]'), 'the map');
    expect([...r.container.querySelectorAll('.colhead-title')].filter((h) => h.textContent === 'Map').length).toBe(1);
    expect(r.container.querySelector('#agents')).not.toBeNull();
    expect(r.container.querySelector('.pg-list')).toBeNull();
    // Its foot is the cockpit's own, unchanged: no back link of the map's.
    expect(r.container.querySelector('#agents .side-links a[href="/"]')).toBeNull();
    expect(r.container.querySelector('#agents .side-links [aria-current="page"]')!.textContent).toBe('Cockpit');
    r.unmount();
  });

  it('the X at the top right leaves it, back to the session he came from', async () => {
    const lr = liveReplay([ev({ session: 'p', kind: 'turn.started', turn: 'T1', text: 'coordinate', agent: 'claude', folder: '/w' }), ev({ session: 'p', kind: 'run.ended', turn: 'T1' })]);
    window.history.replaceState(null, '', '/');
    const r = await render(<App dataSource={lr.source} />);
    await until(() => !!r.container.querySelector('#sessions [data-session="p"]'), 'the list');
    await click(r.container.querySelector('#sessions [data-session="p"]'));
    await click(r.container.querySelector('#sessions .list-map'));
    await until(() => !!r.container.querySelector('main[aria-label="Map"]'), 'the map');
    const x = r.container.querySelector('main[aria-label="Map"] .colhead > .map-close')!;
    expect(x.getAttribute('aria-label')).toBe('Close the map');
    await click(x);
    await until(() => !r.container.querySelector('main[aria-label="Map"]'), 'the map closed');
    expect(window.location.pathname).toBe('/');
    expect(r.container.querySelector('#sessions [data-session="p"]')!.closest('.sess')!.className).toContain('on');
    r.unmount();
  });

  it('Escape leaves it, to the cockpit when no session was open', async () => {
    window.history.replaceState(null, '', '/map');
    const r = await render(<App dataSource={liveReplay([]).source} />);
    await until(() => !!r.container.querySelector('main[aria-label="Map"]'), 'the map');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await until(() => !r.container.querySelector('main[aria-label="Map"]'), 'the map closed');
    expect(window.location.pathname).toBe('/');
    r.unmount();
  });

  it('Escape in a dialog on the map closes the dialog, not the map', async () => {
    const onClose = vi.fn();
    window.history.replaceState(null, '', '/map');
    const r = await render(<MapPage tree={workTree(SESSIONS, turnsOf)} onOpen={() => {}} onClose={onClose} />);
    const marked = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    marked.preventDefault();
    await act(async () => {
      window.dispatchEvent(marked);
    });
    expect(onClose).not.toHaveBeenCalled();
    r.unmount();
  });

  it('loaded directly at /map, the Agents column lists the saved agents', async () => {
    window.history.replaceState(null, '', '/map');
    const listAgents = vi.fn(async () => [{ id: 'a1', name: 'Builder', harness: 'claude' } as SavedAgent]);
    const r = await render(<App dataSource={liveReplay([], { listAgents }).source} />);
    await until(() => !!r.container.querySelector('#agents [data-agent="a1"]'), 'the saved agent on the map');
    expect(listAgents).toHaveBeenCalled();
    r.unmount();
  });

  it('opens the agent dialog from the Agents column, as the cockpit does', async () => {
    window.history.replaceState(null, '', '/map');
    const lr = liveReplay([], {
      listAgents: async () => [],
      getHarnesses: async () => [],
      createAgent: vi.fn(),
    });
    const r = await render(<App dataSource={lr.source} />);
    await until(() => !!r.container.querySelector('#agents .add-agent'), 'the Agents column');
    expect(document.querySelector('.agents-dialog')).toBeNull();
    await click(r.container.querySelector('#agents .add-agent'));
    await until(() => !!document.querySelector('.agents-dialog'), 'the agent dialog on the map');
    r.unmount();
  });

  it('opens from /map in the app, live from the stream; a node opens its session in the cockpit', async () => {
    window.history.replaceState(null, '', '/map');
    const lr = liveReplay([]);
    const r = await render(<App dataSource={lr.source} />);
    await until(() => !!r.container.querySelector('.map'), 'the map page');
    // The person's session p asks b, whose run holds it open: both show, b
    // under p.
    lr.push(ev({ session: 'p', kind: 'turn.started', turn: 'T1', text: 'coordinate', agent: 'claude', folder: '/w' }));
    lr.push(ev({ session: 'b', kind: 'run.started', hold: 'h-b', agent: 'claude', folder: '/w' }));
    lr.push(ev({ session: 'b', kind: 'turn.started', turn: 'B1', text: 'build', agent: 'claude', folder: '/w', origin: { kind: 'asked', session: 'p', turn: 'T1' } }));
    await until(() => !!r.container.querySelector('.map-node[data-session="p"] .map-node[data-session="b"]'), 'the asked session under its asker');
    // A new ask shows without a reload.
    lr.push(ev({ session: 'b2', kind: 'run.started', hold: 'h-b2', agent: 'claude', folder: '/w' }));
    lr.push(ev({ session: 'b2', kind: 'turn.started', turn: 'B2', text: 'review', agent: 'claude', folder: '/w', origin: { kind: 'asked', session: 'p', turn: 'T1' } }));
    await until(() => !!r.container.querySelector('.map-node[data-session="b2"]'), 'the new ask on the map');
    await click(r.container.querySelector('.map-node[data-session="b"] > .map-line .map-title'));
    await until(() => window.location.pathname === '/' && !!r.container.querySelector('#c-head'), 'the cockpit, on the asked session');
    r.unmount();
  });
});

describe('one colour per state, from one helper', () => {
  it('green working, amber held for you, red failed, grey the rest', () => {
    expect(toneOf('working')).toBe('run');
    expect(toneOf('waiting-for-approval')).toBe('warn');
    expect(toneOf('failed')).toBe('bad');
    for (const st of ['submitted', 'completed', 'canceled'] as const) expect(toneOf(st)).toBe('dim');
  });

  it('the same session has the same dot in the list, Waiting on and the map', async () => {
    const t = workTree(SESSIONS, turnsOf);
    const dot = (c: Element) => [c.className, c.getAttribute('title')];
    const l = await render(<SessionsColumn sessions={[SESSIONS[0]]} selectedSessionId={null} onSelectSession={() => {}} nodeOf={t.node} />);
    const inList = dot(l.container.querySelector('.s-icons .live')!);
    l.unmount();
    window.history.replaceState(null, '', '/map');
    const m = await render(<MapPage tree={t} onOpen={() => {}} onClose={() => {}} />);
    expect(dot(m.container.querySelector('.map-node[data-session="p"] > .map-line .live')!)).toEqual(inList);
    const onMap = dot(m.container.querySelector('.map-node[data-session="r"] > .map-line .live')!);
    m.unmount();
    const w = await render(<ConvoColumn session={detail('b1')} selectedTurn={null} onSelectTurn={() => {}} waits={runningAsks(t, 'b1')} />);
    expect(dot(w.container.querySelector('.waiting-on [data-session="r"] .live')!)).toEqual(onMap);
    w.unmount();
  });
});

describe('the map: the count of a node’s asks under way', () => {
  it('shows on the map, with each node’s kind pill', async () => {
    const t = workTree(SESSIONS, turnsOf);
    expect(belowWord(2)).toBe('2 running below');
    window.history.replaceState(null, '', '/map');
    const m = await render(<MapPage tree={t} onOpen={() => {}} onClose={() => {}} />);
    expect(m.container.querySelector('.map-node[data-session="p"] > .map-line .map-below')!.textContent).toBe('2 running below');
    expect(m.container.querySelector('.map-node[data-session="p"] > .map-line .kind-pill')!.textContent).toBe('agent');
    expect(m.container.querySelector('.map-node[data-session="c"] > .map-line .kind-pill')!.textContent).toBe('command');
    m.unmount();
  });

});
