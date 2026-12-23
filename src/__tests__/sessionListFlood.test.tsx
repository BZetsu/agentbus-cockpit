// @vitest-environment jsdom
// A busy stream must not flood GET /api/v0/sessions. Each read of the list
// takes a while; events that ask for the list again while one runs share at
// most one more read after it. A remount does not add readers, and a failed
// read keeps the list shown with no unhandled rejection.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { LiveDataSource } from '../data/LiveDataSource';
import { CockpitEvent } from '../types';
import { flush, render, unmountAll, until } from './helpers';

const BASE = 'http://svc.test';

// The clock is the test's: a poll of the lists or the stream's idle limit
// does not come however slow the run.
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// A service whose GET /api/v0/sessions answers only when the test lets it
// (hold), so reads stay in flight as they would on a slow service. It counts
// the reads in flight and the most ever in flight at once.
function fakeService() {
  const enc = new TextEncoder();
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let seq = 100;
  const state = { hold: false, fail: false, inFlight: 0, maxInFlight: 0, total: 0 };
  const waiting: (() => void)[] = [];
  const sessions = () =>
    json({
      store: 'st',
      seq,
      sessions: [{ id: 's1', agent: 'claude', folder: '/w', title: 'Busy one', started: '2026-12-18T10:00:00Z', last: '2026-12-18T10:00:00Z', open: true, turns: 1, resumable: true }],
      next_before: null,
    });
  const fn = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const p = url.pathname;
    if (p === '/api/v0/sessions') {
      state.total++;
      state.inFlight++;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      const failThis = state.fail;
      try {
        if (state.hold) await new Promise<void>((r) => waiting.push(r));
        if (failThis) throw new TypeError('Failed to fetch');
        return sessions();
      } finally {
        state.inFlight--;
      }
    }
    if (p === '/api/v0/agents') return json({ agents: [] });
    if (p === '/api/v0/harnesses') return json({ harnesses: [] });
    if (p === '/api/v0/turns') return json({ store: 'st', seq, turns: [], next_before: null });
    if (p === '/api/v0/events') {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          streams.push(c);
          init?.signal?.addEventListener('abort', () => {
            const i = streams.indexOf(c);
            if (i >= 0) streams.splice(i, 1);
            c.error(new DOMException('aborted', 'AbortError'));
          });
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json({ error: 'not found' }, 404);
  });
  // Events that each ask for the list again (run.started, run.ended).
  const burst = async (n: number) => {
    await act(async () => {
      for (let i = 0; i < n; i++) {
        const e = { id: `p${++seq}`, seq, session: 's1', turn: 'T1', time: '2026-12-18T10:00:01Z', kind: i % 2 ? 'run.ended' : 'run.started' } as CockpitEvent;
        for (const c of streams) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
      }
    });
    await settle();
  };
  // Lets every held read answer, and those that start meanwhile, until none waits.
  const release = async () => {
    state.hold = false;
    for (let i = 0; i < 20 && waiting.length > 0; i++) {
      await act(async () => {
        waiting.splice(0).forEach((r) => r());
      });
      await settle();
    }
  };
  return { fn, state, burst, release, streams: () => streams.length };
}

// Node's process, for its unhandledRejection event; the project has no Node types.
type Proc = { on(e: 'unhandledRejection', f: (r: unknown) => void): void; off(e: 'unhandledRejection', f: (r: unknown) => void): void };
const proc = (globalThis as unknown as { process: Proc }).process;

async function settle() {
  for (let i = 0; i < 8; i++) await flush();
}

async function mount(src: LiveDataSource) {
  const r = await render(<App dataSource={src} />);
  await settle();
  await until(() => (r.container.textContent ?? '').includes('Busy one'), 'the session list');
  return r;
}

describe('the session list under a busy stream', () => {
  it('keeps one read in flight and a bounded total, however many events arrive', async () => {
    const svc = fakeService();
    vi.stubGlobal('fetch', svc.fn);
    await mount(new LiveDataSource({ baseUrl: BASE, token: 't' }));
    const before = svc.state.total;
    svc.state.maxInFlight = 0;

    svc.state.hold = true;
    await svc.burst(60);
    expect(svc.state.maxInFlight).toBe(1);
    // One read runs; the rest wait for a single read after it.
    expect(svc.state.total - before).toBe(1);
    await svc.release();
    expect(svc.state.maxInFlight).toBe(1);
    expect(svc.state.total - before).toBeLessThanOrEqual(3);
  });

  it('does not add readers across remounts', async () => {
    const svc = fakeService();
    vi.stubGlobal('fetch', svc.fn);
    const src = new LiveDataSource({ baseUrl: BASE, token: 't' });
    const counts: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await mount(src);
      expect(svc.streams()).toBe(1);
      const before = svc.state.total;
      svc.state.hold = true;
      await svc.burst(30);
      await svc.release();
      counts.push(svc.state.total - before);
      r.unmount();
      await settle();
    }
    expect(svc.state.maxInFlight).toBe(1);
    // The same burst costs the same few reads on every mount.
    for (const c of counts) expect(c).toBeLessThanOrEqual(3);
    expect(new Set(counts).size).toBe(1);
  });

  it('keeps the shown list after a failed read, with no unhandled rejection', async () => {
    const svc = fakeService();
    vi.stubGlobal('fetch', svc.fn);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    proc.on('unhandledRejection', onUnhandled);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const r = await mount(new LiveDataSource({ baseUrl: BASE, token: 't' }));
      svc.state.fail = true;
      const before = svc.state.total;
      await svc.burst(10);
      await settle();
      await flush();
      expect(svc.state.total).toBeGreaterThan(before);
      expect(unhandled).toEqual([]);
      expect(r.container.textContent).toContain('Busy one');
    } finally {
      proc.off('unhandledRejection', onUnhandled);
      warn.mockRestore();
    }
  });
});

describe('LiveDataSource session-list reads', () => {
  it('shares calls made while a read runs into one read after it', async () => {
    const svc = fakeService();
    vi.stubGlobal('fetch', svc.fn);
    svc.state.hold = true;
    const src = new LiveDataSource({ baseUrl: BASE, token: 't' });
    const reads = Array.from({ length: 20 }, () => src.getSessionList());
    await settle();
    expect(svc.state.total).toBe(1);
    await svc.release();
    const lists = await Promise.all(reads);
    expect(lists.every((l) => l.sessions[0].id === 's1')).toBe(true);
    expect(svc.state.total).toBe(2);
    expect(svc.state.maxInFlight).toBe(1);
  });

  it('runs the queued read after a failed one, and rejects only the failed callers', async () => {
    const svc = fakeService();
    vi.stubGlobal('fetch', svc.fn);
    svc.state.hold = true;
    svc.state.fail = true;
    const src = new LiveDataSource({ baseUrl: BASE, token: 't' });
    const first = src.getSessionList();
    const firstDone = first.then(
      () => 'ok',
      () => 'failed'
    );
    await settle();
    const second = src.getSessionList();
    svc.state.fail = false;
    await svc.release();
    expect(await firstDone).toBe('failed');
    expect((await second).sessions[0].id).toBe('s1');
    expect(svc.state.maxInFlight).toBe(1);
  });
});
