// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ReplayDataSource } from '../data/ReplayDataSource';
import { callGroups } from '../data/turns';
import { DataSource, SessionSummary } from '../types';
import { click, ev, flush, jsonl, render, openCall, openSession, panelOpen, shownSession } from './helpers';

// One session, two turns. Turn 1 makes two model calls; the first asks for two
// tools. Turn 2 makes one call and answers.
function events() {
  return [
    ev({ seq: 1, session: 'lv', kind: 'session.registered', agent: 'claude', folder: '/work/levels' }),
    ev({ seq: 2, session: 'lv', kind: 'turn.started', turn: 'T1', exchange: 'x1', text: 'read the two files', agent: 'claude', folder: '/work/levels' }),
    ev({ seq: 3, session: 'lv', kind: 'model.requested', turn: 'T1', exchange: 'x1', model: 'claude-sonnet-5', tools_offered: ['Read', 'Bash', 'Edit'] }),
    ev({ seq: 4, session: 'lv', kind: 'model.responded', turn: 'T1', exchange: 'x1', status: 200, stop_reason: 'tool_use', text: 'Reading both.',
      usage: { input_tokens: 1200, output_tokens: 40, cache_read_tokens: 900, cache_write_tokens: 300 }, latency_ms: 2100, cost_usd: 0.25, cost_complete: true }),
    ev({ seq: 5, session: 'lv', kind: 'tool.requested', turn: 'T1', exchange: 'x1', tool_id: 'tA', tool_name: 'Read', tool_input: { file_path: '/work/levels/a.go' } }),
    ev({ seq: 6, session: 'lv', kind: 'tool.requested', turn: 'T1', exchange: 'x1', tool_id: 'tB', tool_name: 'Bash', tool_input: { command: 'cat b.go' } }),
    ev({ seq: 7, session: 'lv', kind: 'tool.completed', turn: 'T1', exchange: 'x2', tool_id: 'tA', tool_output: 'package a' }),
    ev({ seq: 8, session: 'lv', kind: 'tool.completed', turn: 'T1', exchange: 'x2', tool_id: 'tB', tool_output: 'package b' }),
    ev({ seq: 9, session: 'lv', kind: 'model.requested', turn: 'T1', exchange: 'x2', model: 'claude-sonnet-5', tools_offered: ['Read', 'Bash', 'Edit'] }),
    ev({ seq: 10, session: 'lv', kind: 'model.responded', turn: 'T1', exchange: 'x2', status: 200, stop_reason: 'end_turn', text: 'Both files are package declarations.',
      usage: { input_tokens: 1500, output_tokens: 20 }, latency_ms: 900, cost_usd: 0.1, cost_complete: false }),
    ev({ seq: 11, session: 'lv', kind: 'turn.completed', turn: 'T1', exchange: 'x2', outcome: 'finished' }),
    ev({ seq: 12, session: 'lv', kind: 'turn.started', turn: 'T2', exchange: 'x3', text: 'thanks' }),
    ev({ seq: 13, session: 'lv', kind: 'model.requested', turn: 'T2', exchange: 'x3', model: 'claude-sonnet-5' }),
    ev({ seq: 14, session: 'lv', kind: 'model.responded', turn: 'T2', exchange: 'x3', status: 200, stop_reason: 'end_turn', text: 'You are welcome.',
      usage: { input_tokens: 10, output_tokens: 5 }, cost_usd: 0.5, cost_complete: true }),
    ev({ seq: 15, session: 'lv', kind: 'turn.completed', turn: 'T2', exchange: 'x3', outcome: 'finished' }),
  ];
}

// The app with every turn's details shown and the panel opened on turn 1.
// A recorded file with one saved agent, so the Agents column has a row to pick.
function withSaved(src: ReplayDataSource): DataSource {
  return Object.assign(src, {
    listAgents: async () => [{ id: 'a_1', name: 'Claude Code · haiku', harness: 'claude', access: 'subscription', model: 'haiku' }],
  });
}

async function app(source: DataSource = new ReplayDataSource(jsonl(events()))) {
  const r = await render(<App dataSource={source} />);
  await flush();
  await flush();
  await click(r.container.querySelector('#convo .tb'));
  await flush();
  const q = (sel: string) => r.container.querySelector(sel);
  const qa = (sel: string) => Array.from(r.container.querySelectorAll(sel));
  return {
    r,
    q,
    qa,
    marks: () => qa('#convo .lvl-sel'),
    head: () => q('#p-head .colhead-title')?.textContent ?? '',
    open: () => panelOpen(r.container),
    crumb: (label: string) => qa('#p-head .crumb').find((c) => c.textContent === label),
    tabs: () => qa('#d-tabs .tab').map((t) => t.textContent!.replace(/ \(\d+\)$/, '')),
    // Opens call n of turn 1 through the panel: the chat has no call rows.
    call: (n: number) => openCall(r.container, 0, n),
    turnBlock: (n: number) => qa('#convo .tb')[n - 1],
  };
}

async function esc(target: EventTarget = window) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
}

describe('selection levels', () => {
  it('starts with the panel closed and nothing marked; a click on a turn opens it there', async () => {
    const r = await render(<App dataSource={new ReplayDataSource(jsonl(events()))} />);
    await flush();
    await flush();
    expect(panelOpen(r.container)).toBe(false);
    expect(r.container.querySelectorAll('#convo .lvl-sel')).toHaveLength(0);
    // Details start hidden.
    expect(r.container.querySelectorAll('#convo .wlines')).toHaveLength(0);
    await click(r.container.querySelectorAll('#convo .tb')[1]);
    await flush();
    expect(panelOpen(r.container)).toBe(true);
    const marks = r.container.querySelectorAll('#convo .lvl-sel');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toBe(r.container.querySelectorAll('#convo .tb')[1]);
    expect(r.container.querySelector('#p-head .colhead-title')!.textContent).toContain('Turn 2 of 2');
    r.unmount();
  });

  it('with nothing picked the chat is plain: no Show details, no calls, no continuity notes', async () => {
    const r = await render(<App dataSource={new ReplayDataSource(jsonl(events()))} />);
    await flush();
    await flush();
    expect(panelOpen(r.container)).toBe(false);
    expect(r.container.querySelectorAll('#convo .work-h')).toHaveLength(0);
    expect(r.container.querySelectorAll('#convo .wlines')).toHaveLength(0);
    expect(r.container.querySelectorAll('#convo .tb-cont')).toHaveLength(0);
    expect(r.container.querySelectorAll('#convo .wl')).toHaveLength(0);
    // Each turn still shows its prompt and its reply.
    expect(r.container.querySelectorAll('#convo .tb .bubble')).toHaveLength(2);
    expect(r.container.querySelectorAll('#convo .tb .m-agent')).toHaveLength(2);
    r.unmount();
  });

  it('a call opened from the panel leaves the chat as it was, with its turn marked', async () => {
    const a = await app();
    await a.call(1);
    expect(a.open()).toBe(true);
    expect(a.head()).toContain('Call 2 of 2');
    expect(a.qa('#convo .wl, #convo .work-h, #convo .wlines')).toHaveLength(0);
    expect(a.marks()).toEqual([a.turnBlock(1)]);
    a.r.unmount();
  });

  it('clicking a turn opens the panel and adds nothing to the chat', async () => {
    const r = await render(<App dataSource={new ReplayDataSource(jsonl(events()))} />);
    await flush();
    await flush();
    const before = r.container.querySelector('#c-msgs')!.innerHTML.replace(/ class="[^"]*"/g, '');
    await click(r.container.querySelector('#convo .tb'));
    await flush();
    expect(panelOpen(r.container)).toBe(true);
    // Only the turn's mark changes; no element is added or removed.
    expect(r.container.querySelector('#c-msgs')!.innerHTML.replace(/ class="[^"]*"/g, '')).toBe(before);
    r.unmount();
  });

  it('picking an agent or a session leaves a closed panel closed', async () => {
    const both = [...events(), ...events().map((e) => ({ ...e, id: `o-${e.id}`, seq: (e.seq ?? 0) + 100, session: 'other' }))];
    const r = await render(<App dataSource={withSaved(new ReplayDataSource(jsonl(both)))} />);
    await flush();
    await flush();
    expect(r.container.querySelector('#agents .agent')).not.toBeNull();
    await click(r.container.querySelector('#agents .agent'));
    await flush();
    expect(panelOpen(r.container)).toBe(false);
    await click(r.container.querySelector('#sessions button.sess'));
    await flush();
    await flush();
    expect(panelOpen(r.container)).toBe(false);
    expect(r.container.querySelectorAll('#convo .lvl-sel')).toHaveLength(0);
    r.unmount();
  });

  it('a turn, a call, and the Session link each mark exactly one thing or none', async () => {
    const a = await app();
    await click(a.turnBlock(2));
    expect(a.marks()).toHaveLength(1);
    expect(a.marks()[0]).toBe(a.turnBlock(2));

    await a.call(1);
    // At the call level the turn holding the call carries the mark.
    expect(a.marks()).toHaveLength(1);
    expect(a.marks()[0]).toBe(a.turnBlock(1));

    // The session level marks nothing in the conversation: the session card is selected.
    await click(a.crumb('Session'));
    expect(a.marks()).toHaveLength(0);
    expect(a.head()).toMatch(/^Session/);
    expect(a.qa('#sessions .sess.on')).toHaveLength(1);
    a.r.unmount();
  });

  it('picking an agent leaves the panel, the level and the session as they were', async () => {
    const a = await app(withSaved(new ReplayDataSource(jsonl(events()))));
    expect(a.q('#agents .agent')).not.toBeNull();
    const before = { open: a.open(), marks: a.marks().length, head: a.head(), on: a.q('#sessions .sess.on code')?.textContent };
    await click(a.q('#agents .agent'));
    expect({ open: a.open(), marks: a.marks().length, head: a.head(), on: a.q('#sessions .sess.on code')?.textContent }).toEqual(before);
    a.r.unmount();
  });

  it('Esc closes the panel, and the × closes it too', async () => {
    const a = await app();
    await a.call(1);
    expect(a.head()).toContain('Call 2 of 2');
    await esc();
    expect(a.open()).toBe(false);
    expect(a.marks()).toHaveLength(0);
    // A turn opens it again.
    await click(a.turnBlock(1));
    expect(a.open()).toBe(true);
    expect(a.head()).toContain('Turn 1 of 2');
    await click(a.q('#p-head .p-close'));
    expect(a.open()).toBe(false);
    a.r.unmount();
  });

  it('Esc first collapses an open event row, and only the next Esc closes the panel', async () => {
    const a = await app();
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Events'));
    await click(a.qa('#d-body tr.ev')[2]);
    expect(a.qa('#d-body tr.ev-open')).toHaveLength(1);
    await esc();
    expect(a.open()).toBe(true);
    expect(a.qa('#d-body tr.ev-open')).toHaveLength(0);
    await esc();
    expect(a.open()).toBe(false);
    // Opened again, the row is still collapsed.
    await click(a.turnBlock(1));
    expect(a.qa('#d-body tr.ev-open')).toHaveLength(0);
    a.r.unmount();
  });

  it('a row opened in Events but not on the shown tab does not hold Esc: the panel closes', async () => {
    const a = await app();
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Events'));
    await click(a.qa('#d-body tr.ev')[2]);
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Result'));
    await esc();
    expect(a.open()).toBe(false);
    a.r.unmount();
  });

  it('with the panel closed, Esc leaves an open row alone', async () => {
    const a = await app();
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Events'));
    await click(a.qa('#d-body tr.ev')[2]);
    await click(a.q('#p-head .p-close'));
    await esc();
    await click(a.turnBlock(1));
    expect(a.qa('#d-body tr.ev-open')).toHaveLength(1);
    a.r.unmount();
  });

  it('Esc in a text box first leaves the box, and only the next Esc closes the panel', async () => {
    const a = await app();
    await a.call(0);
    const box = a.q('#input') as HTMLTextAreaElement;
    box.disabled = false;
    box.focus();
    expect(document.activeElement).toBe(box);
    await esc(box);
    expect(document.activeElement).not.toBe(box);
    expect(a.open()).toBe(true);
    expect(a.head()).toContain('Call 1 of 2');
    await esc();
    expect(a.open()).toBe(false);
    a.r.unmount();
  });
});

describe('the right panel header', () => {
  it('shows the path back up, and each part goes to its level', async () => {
    const a = await app();
    await a.call(1);
    const crumbs = () => a.qa('#p-head .crumb').map((c) => c.textContent);
    expect(crumbs()).toEqual(['Session', 'Turn 1']);
    expect(a.head()).toContain('Session›Turn 1›Call 2 of 2');

    await click(a.qa('#p-head .crumb').find((c) => c.textContent === 'Turn 1'));
    expect(a.marks()[0]).toBe(a.turnBlock(1));
    expect(crumbs()).toEqual(['Session']);

    await click(a.q('#p-head .crumb'));
    expect(a.marks()).toHaveLength(0);
    expect(a.head()).toMatch(/^Session/);
    expect(crumbs()).toEqual([]);
    a.r.unmount();
  });
});

describe('the session panel', () => {
  it('shows cost (a lower bound here), turns, tokens, id, agent and folder, and a table of turns', async () => {
    const a = await app();
    await click(a.crumb('Session'));
    const strip = a.q('#d-head .strip')!.textContent!;
    // 0.25 + 0.1 (incomplete) + 0.5: a lower bound.
    expect(strip).toContain('≥$0.85');
    expect(strip).toContain('Turns2');
    expect(strip).toContain('4.0k');
    expect(strip).toContain('lv');
    expect(a.q('#d-head')!.textContent).toContain('Claude Code');
    expect(a.q('#d-head')!.textContent).toContain('/work/levels');
    expect(a.q('#d-tabs')).toBeNull();

    const rows = a.qa('#d-body table.turns tbody tr');
    expect(rows).toHaveLength(2);
    const cells = (i: number) => Array.from(rows[i].querySelectorAll('td')).map((td) => td.textContent);
    expect(cells(0)[0]).toBe('1');
    expect(cells(0)[1]).toBe('read the two files');
    expect(cells(0)[3]).toBe('≥$0.35');
    expect(cells(0)[4]).toBe('completed');
    expect(cells(1)[3]).toBe('$0.50');

    // A row goes to that turn.
    await click(rows[1]);
    expect(a.marks()[0]).toBe(a.turnBlock(2));
    expect(a.head()).toContain('Turn 2 of 2');
    a.r.unmount();
  });
});

describe('the turn panel', () => {
  it('keeps its tabs, with Result first holding the final answer', async () => {
    const a = await app();
    // Only tabs that work: no Skills placeholder.
    expect(a.tabs()).toEqual(['Result', 'Prompt', 'Events', 'Model calls', 'Tools']);
    // It opens on Result.
    expect(a.q('#d-tabs .tab.on')!.textContent).toBe('Result');
    expect(a.q('#d-body')!.textContent).toContain('Both files are package declarations.');
    a.r.unmount();
  });

  it('opens a tab with one summary line only for totals its list does not show', async () => {
    const a = await app();
    const sums: (string | null)[] = [];
    for (const t of a.qa('#d-tabs .tab')) {
      await click(t);
      const lines = a.qa('#d-body .tab-sum');
      expect(lines.length).toBeLessThanOrEqual(1);
      if (lines[0]) expect(a.q('#d-body')!.firstElementChild).toBe(lines[0]);
      sums.push(lines[0]?.textContent ?? null);
    }
    expect(sums[0]).toBe('completed · 2 model calls · 2 tool calls');
    expect(sums[1]).toBe('4 words');
    expect(sums[2]).toBe('10 events');
    expect(sums[3]).toMatch(/^2 calls · claude-sonnet-5 · ≥?\$\d/);
    expect(sums[4]).toBe('2 tool calls');
    // No line explains how to use a tab.
    expect(sums.join(' ')).not.toMatch(/click|Coming|the Tools tab/);
    a.r.unmount();
  });

  it('the strip ends with the folder, the full path in its tooltip', async () => {
    const a = await app();
    const names = a.qa('#d-head .strip > div > span').map((x) => x.textContent);
    expect(names).toEqual(['Cost', 'Tokens', 'Time', 'Turn', 'Folder']);
    const fold = a.q('#d-head .strip .fold b') as HTMLElement;
    expect(fold.textContent).toBe('/work/levels');
    expect(fold.title).toBe('/work/levels');
    // Turn 2 names no folder; the session's is not offered for it.
    await click(a.turnBlock(2));
    expect(a.qa('#d-head .strip > div > span').map((x) => x.textContent)).toEqual(['Cost', 'Tokens', 'Time', 'Turn']);
    a.r.unmount();
  });

  it.each([
    [2100, 'call 1 · 40 out · $0.25 · 2.1s'],
    [640, 'call 1 · 40 out · $0.25 · 640ms'],
    [0, 'call 1 · 40 out · $0.25 · 0ms'],
    [undefined, 'call 1 · 40 out · $0.25'],
  ])('the Tools tab call line shows latency %s with the one duration rule', async (latency, expected) => {
    const record = events().map((e) => e.seq === 4 ? { ...e, latency_ms: latency } : e);
    const a = await app(new ReplayDataSource(jsonl(record)));
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Tools'));
    expect(a.q('#d-body .tcall')!.textContent).toBe(expected);
    a.r.unmount();
  });

  // 0 output tokens is a count, not a missing one: the Model calls table already shows 0.
  it.each([
    [40, 'call 1 · 40 out · $0.25 · 2.1s', ' · 40 out'],
    [0, 'call 1 · 0 out · $0.25 · 2.1s', ' · 0 out'],
    [null, 'call 1 · $0.25 · 2.1s', null],
  ])('a reply with %s output tokens says so in the Tools call line and the Events row', async (out, line, row) => {
    // null: the reply carries no usage at all, so there is no count to show.
    const record = events().map((e) => e.seq === 4 ? { ...e, usage: out === null ? undefined : { input_tokens: 1200, output_tokens: out } } : e);
    const a = await app(new ReplayDataSource(jsonl(record)));
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Tools'));
    expect(a.q('#d-body .tcall')!.textContent).toBe(line);
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Events'));
    const replied = a.qa('#d-body tr.ev').find((r) => r.textContent!.includes('tool_use'))!;
    if (row === null) expect(replied.textContent).not.toContain(' out');
    else expect(replied.textContent).toContain(row);
    a.r.unmount();
  });
});

describe('the model call panel', () => {
  it('opens from a row in the turn Model calls tab', async () => {
    const a = await app();
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent!.startsWith('Model calls')));
    await click(a.qa('#d-body tr.ev')[1]);
    await click(a.q('#d-body .open-call'));
    expect(a.head()).toContain('Call 2 of 2');
    expect(a.marks()).toEqual([a.turnBlock(1)]);
    a.r.unmount();
  });

  it.each([[0, '0ms'], [undefined, '—']])(
    'shows latency %s as %s in both the model call list and detail',
    async (latency, expected) => {
      const record = events().map((e) => e.seq === 4 ? { ...e, latency_ms: latency } : e);
      const a = await app(new ReplayDataSource(jsonl(record)));
      await click(a.qa('#d-tabs .tab').find((t) => t.textContent!.startsWith('Model calls')));
      const table = a.q('#d-body table')!;
      const column = Array.from(table.querySelectorAll('th')).findIndex((th) => th.textContent === 'Latency');
      expect(table.querySelectorAll('tbody tr.ev')[0].querySelectorAll('td')[column].textContent).toBe(expected);

      await a.call(0);
      const metric = a.qa('#d-head .strip > div').find((d) => d.querySelector('span')?.textContent === 'Latency');
      expect(metric?.querySelector('b')?.textContent).toBe(expected);
      a.r.unmount();
    },
  );

  it.each([[0, '0ms'], [undefined, '']])(
    'shows latency %s as "%s" in the Events tab Took cell and open row',
    async (latency, expected) => {
      const record = events().map((e) => e.seq === 4 ? { ...e, latency_ms: latency } : e);
      const a = await app(new ReplayDataSource(jsonl(record)));
      await click(a.qa('#d-tabs .tab').find((t) => t.textContent!.startsWith('Events')));
      const row = a.qa('#d-body table.events tr.ev').find((tr) => tr.querySelector('code.ty')?.textContent === 'model.responded')!;
      expect(row.querySelector('td:last-child')!.textContent).toBe(expected);

      await click(row);
      const open = a.q('#d-body .ev-in')!.textContent!;
      if (expected) expect(open).toContain(`Latency${expected}`);
      else expect(open).not.toContain('Latency');
      a.r.unmount();
    },
  );

  it('shows the call strip and the Reply, Sent and Context tabs', async () => {
    const a = await app();
    await a.call(0);
    const strip = a.q('#d-head .strip')!.textContent!;
    expect(strip).toContain('$0.25');
    // Token counts use the app's own toLocaleString, so digits and grouping
    // follow the machine's locale (١٬٢٠٠ under ar-EG, 1.200 under de-DE).
    const n = (v: number) => v.toLocaleString();
    expect(strip).toContain(`${n(1_200)} in / ${n(40)} out`);
    expect(strip).toContain(`Cache${n(900)} read / ${n(300)} write`);
    expect(strip).toContain('2.1s');
    expect(strip).toContain('Stoptool_use');
    expect(a.tabs()).toEqual(['Request', 'Reply', 'Context']);
    expect(a.q('#d-tabs .tab.on')!.textContent).toBe('Request');

    // Reply: the text and the tool calls it asked for.
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Reply'));
    const body = () => a.q('#d-body')!.textContent!;
    expect(body()).toContain('Reading both.');
    const asked = a.qa('#d-body .asked tbody tr').map((tr) => tr.querySelector('code')!.textContent);
    expect(asked).toEqual(['Read', 'Bash']);

    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Request'));
    expect(body()).toContain('claude-sonnet-5');
    expect(body()).toContain('3 tools offered');
    expect(body()).toContain('Read, Bash, Edit');
    a.r.unmount();
  });

  it('an incomplete call cost shows as a lower bound', async () => {
    const a = await app();
    await a.call(1);
    expect(a.q('#d-head .strip')!.textContent).toContain('≥$0.10');
    a.r.unmount();
  });
});

describe('the conversation column', () => {
  it('opens each turn with a header and separates turns with a rule', async () => {
    const a = await app();
    const heads = () => a.qa('#convo .tb-h').map((h) => h.textContent);
    // An unopened turn's calls and model come from the turn list; an opened
    // turn's from its events. They agree. A turn a run started names its
    // agent first; turn 2 names none.
    const both = ['Turn 1 Claude Code · claude-sonnet-5 · 2 model calls', 'Turn 2 claude-sonnet-5 · 1 model call'];
    expect(heads()).toEqual(both);
    expect(a.qa('#convo .tsep')).toHaveLength(1);
    await click(a.qa('#convo .tb')[1]);
    await flush();
    expect(heads()).toEqual(both);
    a.r.unmount();
  });

});

describe('selection edge cases', () => {
  afterEach(() => vi.useRealTimers());

  it('a tool call whose exchange matches no model call is never put under another call', async () => {
    const evs = [
      ev({ seq: 1, session: 'ux', kind: 'turn.started', turn: 'U', exchange: 'x1', text: 'go' }),
      ev({ seq: 2, session: 'ux', kind: 'model.requested', turn: 'U', exchange: 'x1' }),
      ev({ seq: 3, session: 'ux', kind: 'model.responded', turn: 'U', exchange: 'x1', status: 200, stop_reason: 'tool_use' }),
      ev({ seq: 4, session: 'ux', kind: 'tool.requested', turn: 'U', exchange: 'x1', tool_id: 'own', tool_name: 'Own' }),
      // The request of exchange x9 was dropped: only its tool call arrived.
      ev({ seq: 5, session: 'ux', kind: 'tool.requested', turn: 'U', exchange: 'x9', tool_id: 'lost', tool_name: 'Lost' }),
      // No exchange at all: the only case that may fall back to the call before it.
      ev({ seq: 6, session: 'ux', kind: 'tool.requested', turn: 'U', tool_id: 'bare', tool_name: 'Bare' }),
    ];
    const turn = (await openSession(new ReplayDataSource(jsonl(evs)), 'ux'))!.turnsList[0];
    const { groups, unmatched } = callGroups(turn.detail!);
    expect(groups[0].tools.map((t) => t.requested.tool_name)).toEqual(['Own', 'Bare']);
    expect(unmatched.map((t) => t.requested.tool_name)).toEqual(['Lost']);

    // In the panel, call 1's Reply lists only the tools it asked for.
    const r = await render(<App dataSource={new ReplayDataSource(jsonl(evs))} />);
    await flush();
    await flush();
    await openCall(r.container, 0, 0);
    await click(Array.from(r.container.querySelectorAll('#d-tabs .tab')).find((t) => t.textContent === 'Reply'));
    const asked = Array.from(r.container.querySelectorAll('#d-body .asked tbody tr')).map((tr) => tr.querySelector('code')!.textContent);
    expect(asked).toEqual(['Own', 'Bare']);
    r.unmount();
  });

  // The new session's history can be empty when it loads, or already hold its
  // first turn. Either way the session panel shows.
  it.each([0, 1])('starting a new session while a call is selected shows the new session panel (%i turns loaded)', async (turns) => {
    // The clock is the test's: the next poll of the list, which does not hold
    // the new session, does not come however slow the run.
    vi.useFakeTimers();
    const replay = new ReplayDataSource(jsonl(events()));
    const freshEvents = [
      ev({ seq: 50, session: 'fresh', kind: 'turn.started', turn: 'F1', exchange: 'f1', text: 'hello' }),
      ev({ seq: 51, session: 'fresh', kind: 'model.requested', turn: 'F1', exchange: 'f1' }),
    ];
    const freshReplay = new ReplayDataSource(jsonl(freshEvents));
    const fresh: SessionSummary = {
      id: 'fresh', agent: 'claude', client: 'c', title: 'fresh', started: '2026-11-05T10:00:00Z',
      last: '2026-11-05T10:00:00Z', open: true, turns, usage: { input_tokens: 0, output_tokens: 0 },
    };
    let snapshot: ((s: SessionSummary[]) => void) | null = null;
    const source: DataSource = {
      getSessions: () => replay.getSessions(),
      getTurns: async (id) => (id === 'fresh' ? (turns === 0 ? { turns: [] } : freshReplay.getTurns(id)) : replay.getTurns(id)),
      getTurn: (s, t) => (s === 'fresh' ? freshReplay.getTurn(s, t) : replay.getTurn(s, t)),
      getHarnesses: async () => [{ name: 'claude', found: true }],
      listAgents: async () => [{ id: 'claude', name: 'Claude Code', harness: 'claude', access: 'subscription' }],
      createWorkspace: async () => 'ws_fresh',
      startInWorkspace: async () => ({ session: 'fresh', turn: 'Tfresh', state: 'working' as const }),
      sendMessage: async () => ({ session: 'fresh', turn: 'Tfresh', state: 'working' as const }),
      subscribe: (_cb, onSnapshot) => {
        snapshot = onSnapshot ?? null;
        replay.getSessions().then((l) => onSnapshot?.(l));
        return () => {};
      },
    };
    const r = await render(<App dataSource={source} />);
    await flush();
    await flush();
    await openCall(r.container, 0, 0);
    expect(r.container.querySelector('#p-head .colhead-title')!.textContent).toContain('Call 1 of 2');

    await click(r.container.querySelector('#sessions .new-session'));
    await flush();
    const set = (sel: string, value: string) => {
      const el = r.container.querySelector(sel) as HTMLInputElement | HTMLTextAreaElement;
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      set('.new-dialog input[name="folder"]', '/work/fresh');
    });
    await act(async () => {
      r.container.querySelector('.new-dialog')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    // The dialog only sets the session up; the first message goes from the box.
    await act(async () => {
      set('#c-reply textarea', 'hello');
    });
    await act(async () => {
      r.container.querySelector('#c-reply form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    const list = await replay.getSessions();
    await act(async () => snapshot!([fresh, ...list]));
    await flush();
    await flush();

    expect(shownSession(r.container)).toBe('fresh');
    expect(r.container.querySelector('#p-head .colhead-title')!.textContent).toBe(turns === 0 ? 'Session0 turns' : 'Session1 turn');
    expect(r.container.querySelector('#d-head .strip')!.textContent).toContain('Sessionfresh');
    expect(r.container.querySelectorAll('#convo .lvl-sel')).toHaveLength(0);
    r.unmount();
  });

  it('clicking another session in the list while a call is selected shows that session panel', async () => {
    const both = [...events(), ...events().map((e) => ({ ...e, id: `o-${e.id}`, seq: (e.seq ?? 0) + 100, session: 'other' }))];
    const r = await render(<App dataSource={new ReplayDataSource(jsonl(both))} />);
    await flush();
    await flush();
    await openCall(r.container, 0, 0);
    expect(r.container.querySelector('#p-head .colhead-title')!.textContent).toContain('Call 1 of 2');
    const shown = shownSession(r.container);
    const otherRow = Array.from(r.container.querySelectorAll('#sessions .sess')).find(
      (b) => (b as HTMLElement).dataset.session !== shown
    );
    await click(otherRow);
    await flush();
    await flush();
    expect(shownSession(r.container)).not.toBe(shown);
    expect(r.container.querySelector('#p-head .colhead-title')!.textContent).toBe('Session2 turns');
    expect(r.container.querySelectorAll('#convo .lvl-sel')).toHaveLength(0);
    r.unmount();
  });
});

describe('the turn panel keeps its open row across levels', () => {
  it('opening call 2 from Model calls and coming back through the Turn link keeps call 2 open', async () => {
    const a = await app();
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent!.startsWith('Model calls')));
    await click(a.qa('#d-body tr.ev')[1]);
    await click(a.q('#d-body .open-call'));
    expect(a.head()).toContain('Call 2 of 2');
    await click(a.qa('#p-head .crumb').find((c) => c.textContent === 'Turn 1'));
    expect(a.q('#d-tabs .tab.on')!.textContent).toMatch(/^Model calls/);
    const open = a.qa('#d-body tr.ev.sel');
    expect(open).toHaveLength(1);
    expect(open[0].querySelectorAll('td')[1].textContent).toBe('2');
    a.r.unmount();
  });

  it('Events rows start collapsed; an opened row stays open after a visit to the session panel', async () => {
    const a = await app();
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Events'));
    expect(a.qa('#d-body tr.ev-open')).toHaveLength(0);
    await click(a.qa('#d-body tr.ev')[2]);
    expect(a.qa('#d-body tr.ev-open')).toHaveLength(1);
    await click(a.crumb('Session'));
    expect(a.head()).toMatch(/^Session/);
    await click(a.turnBlock(1));
    expect(a.head()).toContain('Turn 1 of 2');
    expect(a.qa('#d-body tr.ev-open')).toHaveLength(1);
    // A collapsed row stays collapsed.
    await click(a.q('#d-body tr.ev.sel'));
    expect(a.qa('#d-body tr.ev-open')).toHaveLength(0);
    a.r.unmount();
  });

  it('another turn starts with its rows collapsed', async () => {
    const a = await app();
    await click(a.qa('#d-tabs .tab').find((t) => t.textContent === 'Events'));
    await click(a.qa('#d-body tr.ev')[2]);
    await click(a.turnBlock(2));
    expect(a.qa('#d-body tr.ev-open')).toHaveLength(0);
    a.r.unmount();
  });
});

describe('failed calls and hidden details', () => {
  // A stream cut off mid-reply: status 200, a stop reason, and an error.
  function cutEvents() {
    return [
      ev({ seq: 1, session: 'cut', kind: 'turn.started', turn: 'C', exchange: 'c1', text: 'go' }),
      ev({ seq: 2, session: 'cut', kind: 'model.requested', turn: 'C', exchange: 'c1', model: 'm' }),
      ev({ seq: 3, session: 'cut', kind: 'model.responded', turn: 'C', exchange: 'c1', status: 200, stop_reason: 'end_turn',
        error: 'stream interrupted', text: 'partial', usage: { input_tokens: 5, output_tokens: 2 } }),
    ];
  }

  it('a call with an error shows it and reads as failed, whatever its status', async () => {
    const r = await render(<App dataSource={new ReplayDataSource(jsonl(cutEvents()))} />);
    await flush();
    await flush();
    const q = (s: string) => r.container.querySelector(s);
    const qa = (s: string) => Array.from(r.container.querySelectorAll(s));
    // The turn level: the Events row for the reply, and the Model calls row.
    await click(q('#convo .tb'));
    await click(qa('#d-tabs .tab').find((t) => t.textContent === 'Events'));
    const replyRow = qa('#d-body tr.ev').find((tr) => tr.textContent!.includes('model.responded'))!;
    // It is the turn's default open row; open it only if it is not.
    if (!replyRow.classList.contains('sel')) await click(replyRow);
    expect(q('#d-body tr.ev-open')!.textContent).toContain('stream interrupted');
    await click(qa('#d-tabs .tab').find((t) => t.textContent!.startsWith('Model calls')));
    expect(q('#d-body tr.ev')!.textContent).toContain('failed');
    // The call level: the strip and the Reply tab.
    await openCall(r.container, 0, 0);
    expect(q('#d-head .strip')!.textContent).toContain('failed');
    await click(qa('#d-tabs .tab').find((t) => t.textContent === 'Reply'));
    expect(q('#d-body')!.textContent).toContain('stream interrupted');
    r.unmount();
  });

  it('a call clicked in A while B loads acts on A; B still opens on its session panel', async () => {
    const both = [...events(), ...events().map((e) => ({ ...e, id: `b-${e.id}`, seq: (e.seq ?? 0) + 100, session: 'bee' }))];
    const replay = new ReplayDataSource(jsonl(both));
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => (release = res));
    const source: DataSource = {
      getSessions: async () => (await replay.getSessions()).slice().sort((x) => (x.id === 'lv' ? -1 : 1)),
      getTurns: async (id) => {
        if (id === 'bee') await gate;
        return replay.getTurns(id);
      },
      getTurn: (s, t) => replay.getTurn(s, t),
    };
    const r = await render(<App dataSource={source} />);
    await flush();
    await flush();
    const q = (s: string) => r.container.querySelector(s);
    expect(shownSession(r.container)).toBe('lv');
    const rowB = Array.from(r.container.querySelectorAll('#sessions .sess')).find((b) => (b as HTMLElement).dataset.session === 'bee');
    await click(rowB);
    // A is still on screen; a call clicked there acts on A.
    await openCall(r.container, 0, 0);
    expect(shownSession(r.container)).toBe('lv');
    expect(q('#p-head .colhead-title')!.textContent).toContain('Call 1 of 2');
    await act(async () => release());
    await flush();
    await flush();
    expect(shownSession(r.container)).toBe('bee');
    expect(q('#p-head .colhead-title')!.textContent).toBe('Session2 turns');
    expect(r.container.querySelectorAll('#convo .lvl-sel')).toHaveLength(0);
    r.unmount();
  });
});
