// @vitest-environment jsdom
// A long session opens as fast as a short one, and streams as cheaply. The
// person's coordinator session has about 1,200 turns: reading every page of
// them and putting every turn on the page took seconds, and each stream event
// rendered the whole history again. Counted in reads and renders, never in
// time: opening reads one page, scrolling up reads the next, and a stream
// event renders only the turn it names.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const counts = vi.hoisted(() => ({ markdown: [] as string[] }));
vi.mock('../components/Markdown', async (load) => {
  const real = await load<typeof import('../components/Markdown')>();
  const Counted: typeof real.Markdown = (p) => {
    counts.markdown.push(p.text);
    return real.Markdown(p);
  };
  return { ...real, Markdown: Counted };
});
// The right panel shows the selected turn's reply too, on every render of the
// cockpit; it is left out so the counts are the conversation's alone.
vi.mock('../components/RightPanel', async (load) => {
  const real = await load<typeof import('../components/RightPanel')>();
  return { ...real, RightPanel: () => null };
});

import { App } from '../App';
import { LiveDataSource, TURN_PAGE } from '../data/LiveDataSource';
import { CockpitEvent } from '../types';
import { click, flush, render, unmountAll } from './helpers';

const BASE = 'http://cockpit.test';
const LONG = 1200;
const SHORT = 20;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// The turn numbered n: its row of GET /api/v0/turns, and its events.
const at = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, 0) + n * 60_000).toISOString();
function apiTurn(n: number, state = 'finished') {
  return {
    id: `T${n}`,
    session: 's1',
    number: n,
    agent: 'claude',
    agent_id: 'claude',
    folder: '/w',
    started_seq: n * 10,
    started: at(n),
    ended: state === 'running' ? undefined : at(n),
    state,
    usage: { input_tokens: 1, output_tokens: 1 },
    cost_usd: 0,
    cost_complete: true,
  };
}
function turnEvents(n: number, ended = true): CockpitEvent[] {
  const base = { session: 's1', turn: `T${n}`, exchange: `x${n}`, time: at(n) };
  const out = [
    { ...base, id: `e${n}a`, seq: n * 10, kind: 'turn.started', text: `message ${n}` },
    { ...base, id: `e${n}b`, seq: n * 10 + 1, kind: 'model.requested' },
  ] as CockpitEvent[];
  if (ended) {
    out.push(
      { ...base, id: `e${n}c`, seq: n * 10 + 2, kind: 'model.responded', status: 200, text: `reply ${n}`, stop_reason: 'end_turn' } as CockpitEvent,
      { ...base, id: `e${n}d`, seq: n * 10 + 3, kind: 'turn.completed', outcome: 'finished' } as CockpitEvent
    );
  }
  return out;
}

// A service holding one session of `count` turns. GET /turns pages as the
// framework does: newest first, `limit` a page (100 when absent), and
// next_before the started_seq of the page's oldest turn.
function fakeService(count: number) {
  const reqs: { path: string; params: URLSearchParams }[] = [];
  const enc = new TextEncoder();
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const turns = Array.from({ length: count }, (_, i) => apiTurn(i + 1));
  let seq = count * 10 + 100;
  const fn = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const p = url.pathname;
    reqs.push({ path: p, params: url.searchParams });
    if (p === '/api/v0/sessions')
      return json({
        store: 'st',
        seq,
        sessions: [{ id: 's1', agent: 'claude', folder: '/w', title: 'long', started: at(1), last: at(count), open: false, turns: turns.length, resumable: true, usage: { input_tokens: 1, output_tokens: 1 } }],
      });
    if (p === '/api/v0/agents') return json({ agents: [{ id: 'claude', name: 'Claude Code', harness: 'claude', access: 'subscription' }] });
    if (p === '/api/v0/harnesses') return json({ harnesses: [] });
    if (p === '/api/v0/turns') {
      const before = Number(url.searchParams.get('before') ?? Infinity);
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const older = [...turns].reverse().filter((t) => t.started_seq < before);
      const page = older.slice(0, limit);
      return json({ store: 'st', seq, turns: page, next_before: older.length > page.length ? page[page.length - 1].started_seq : null });
    }
    const one = p.match(/^\/api\/v0\/turns\/T(\d+)$/);
    if (one) {
      const n = Number(one[1]);
      const t = turns[n - 1];
      return json({ store: 'st', seq, turn: { ...t, prompt: `message ${n}`, reply: t.state === 'running' ? undefined : `reply ${n}` } });
    }
    const evs = p.match(/^\/api\/v0\/sessions\/s1\/events$/);
    if (evs && url.searchParams.has('turn')) {
      const n = Number(url.searchParams.get('turn')!.slice(1));
      const t = turns[n - 1];
      return json({ store: 'st', events: t ? turnEvents(n, t.state !== 'running') : [], next_after: null });
    }
    if (p === '/api/v0/events') {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          streams.push(c);
          init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json({ error: 'not found' }, 404);
  });
  const push = async (e: Partial<CockpitEvent> & { kind: string }) => {
    const full = { id: `p${++seq}`, seq, session: 's1', time: at(count + 1), ...e } as CockpitEvent;
    await act(async () => {
      for (const c of streams) c.enqueue(enc.encode(`data: ${JSON.stringify(full)}\n\n`));
    });
  };
  // A new turn starts: the list gains it, running, and the stream says so.
  const start = async () => {
    const n = turns.length + 1;
    turns.push(apiTurn(n, 'running'));
    await push({ kind: 'turn.started', turn: `T${n}`, exchange: `x${n}`, text: `message ${n}` });
    return `T${n}`;
  };
  const listReads = () => reqs.filter((q) => q.path === '/api/v0/turns');
  return { fn, reqs, listReads, push, start };
}

async function settle() {
  for (let i = 0; i < 8; i++) await flush();
}

async function mount(svc: ReturnType<typeof fakeService>) {
  vi.stubGlobal('fetch', svc.fn);
  const r = await render(<App dataSource={new LiveDataSource({ baseUrl: BASE, token: 't' })} />);
  await settle();
  return r;
}

const shownTurns = (c: HTMLElement) => [...c.querySelectorAll('#convo .tb-h b')].map((b) => b.textContent);
const msgs = (c: HTMLElement) => c.querySelector('#c-msgs') as HTMLElement;

// jsdom lays nothing out: give the chat a height and a scroll offset, as a
// browser would, then scroll it.
async function scrollTo(c: HTMLElement, top: number) {
  const el = msgs(c);
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: 600 });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 20_000 });
  el.scrollTop = top;
  await act(async () => {
    el.dispatchEvent(new Event('scroll'));
  });
  await settle();
}

// The clock is the test's: a poll of the lists, or the stream's idle limit,
// does not come however slow the run.
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  counts.markdown = [];
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a long session', () => {
  it('opens on its newest page: one read of the list, as a short session', async () => {
    for (const [count, held] of [
      [SHORT, SHORT],
      [LONG, TURN_PAGE],
    ] as const) {
      const svc = fakeService(count);
      const r = await mount(svc);
      const reads = svc.listReads();
      expect(reads).toHaveLength(1);
      expect(reads[0].params.get('limit')).toBe(String(TURN_PAGE));
      expect(reads[0].params.has('before')).toBe(false);
      const shown = shownTurns(r.container);
      expect(shown).toHaveLength(held);
      // Numbered from the API's own number, not from the place in the list.
      expect(shown[0]).toBe(`Turn ${count - held + 1}`);
      expect(shown[held - 1]).toBe(`Turn ${count}`);
      // The line above says how many turns are not read yet.
      const older = r.container.querySelector('.c-older');
      if (count === LONG) expect(older?.textContent).toBe('1,150 earlier turns');
      else expect(older).toBeNull();
      r.unmount();
    }
  });

  it('scrolling near the top reads the next older page, and the line reads one more', async () => {
    const svc = fakeService(LONG);
    const r = await mount(svc);
    // Far from the top: nothing more is read.
    await scrollTo(r.container, 15_000);
    expect(svc.listReads()).toHaveLength(1);
    await scrollTo(r.container, 300);
    const reads = svc.listReads();
    expect(reads).toHaveLength(2);
    // The next page starts below the oldest turn held (Turn 1151).
    expect(reads[1].params.get('before')).toBe(String(1151 * 10));
    expect(reads[1].params.get('limit')).toBe(String(TURN_PAGE));
    let shown = shownTurns(r.container);
    expect(shown).toHaveLength(2 * TURN_PAGE);
    expect(shown[0]).toBe('Turn 1101');
    expect(r.container.querySelector('.c-older')?.textContent).toBe('1,100 earlier turns');

    // The line itself reads the next page too.
    await click(r.container.querySelector('.c-older-load'));
    await settle();
    expect(svc.listReads()[2].params.get('before')).toBe(String(1101 * 10));
    shown = shownTurns(r.container);
    expect(shown[0]).toBe('Turn 1051');
    expect(shown).toHaveLength(3 * TURN_PAGE);
    r.unmount();
  });

  it('a list read again after older pages keeps them: it reads the newest page only', async () => {
    const svc = fakeService(LONG);
    const r = await mount(svc);
    await scrollTo(r.container, 300);
    expect(shownTurns(r.container)).toHaveLength(2 * TURN_PAGE);
    const before = svc.listReads().length;
    await svc.start();
    await settle();
    const after = svc.listReads().slice(before);
    expect(after).toHaveLength(1);
    expect(after[0].params.has('before')).toBe(false);
    const shown = shownTurns(r.container);
    expect(shown[0]).toBe('Turn 1101');
    expect(shown[shown.length - 1]).toBe('Turn 1201');
    r.unmount();
  });

  it('a stream event renders only the turn it names, at 20 turns and at 1,200 alike', async () => {
    const work: Record<number, { running: number; loaded: number }> = {};
    for (const count of [SHORT, LONG]) {
      const svc = fakeService(count);
      const r = await mount(svc);
      const running = await svc.start();
      await settle();
      // Events of the running turn: no ended turn renders again.
      counts.markdown = [];
      for (let i = 0; i < 5; i++) {
        await svc.push({ kind: 'model.requested', turn: running, exchange: `y${i}` });
        await settle();
      }
      const runningRenders = counts.markdown.length;
      // An event of a turn whose events are loaded (the one the session
      // opened on, the oldest held): that turn renders again, no other.
      const opened = `T${count - Math.min(count, TURN_PAGE) + 1}`;
      counts.markdown = [];
      await svc.push({ kind: 'tool.completed', turn: opened, exchange: 'xz', tool_id: 'tz', tool_name: 'Read', tool_output: 'ok' });
      await settle();
      const loaded = [...new Set(counts.markdown)];
      work[count] = { running: runningRenders, loaded: loaded.length };
      expect(runningRenders).toBe(0);
      expect(loaded).toEqual([`reply ${opened.slice(1)}`]);
      r.unmount();
    }
    expect(work[LONG]).toEqual(work[SHORT]);
  });
});
