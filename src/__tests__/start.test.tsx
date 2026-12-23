// @vitest-environment jsdom
// Starting sessions and continuing them from the cockpit, against a fake
// client API (GET /agents, POST /turns, with session for a next turn).
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, TURN_END_POLL_MS } from '../App';
import { NEAR_BATCH_MS, TOO_LATE } from '../components/ConvoColumn';
import { checkConnection } from '../data/connection';
import { isAgentBusCopy } from '../data/folders';
import { SETTLE_MS } from '../data/listEvents';
import { FOLDER_CHECK_POLL_MS, LiveDataSource } from '../data/LiveDataSource';
import { resetClock } from '../data/liveStatus';
import { buildTurns } from '../data/turns';
import { CockpitEvent } from '../types';
import { choose as chooseOpt, click, continuedLine, ev, flush, optionsOf, panelOpen, render, rowSession, selectIn, shownSession, untilAdvanced } from './helpers';

const BASE = 'http://cockpit.test';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function row(id: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    agent: 'claude',
    folder: '/w',
    started: '2026-11-05T09:00:00Z',
    last: '2026-11-05T09:10:00Z',
    open: false,
    turns: 1,
    usage: { input_tokens: 1, output_tokens: 1 },
    ...fields,
  };
}

function oneTurn(session: string, prompt: string, n = 1): CockpitEvent[] {
  const t = `T${n}-${session}`;
  return [
    ev({ session, kind: 'turn.started', turn: t, exchange: `x${n}`, text: prompt }),
    ev({ session, kind: 'model.requested', turn: t, exchange: `x${n}` }),
    ev({ session, kind: 'model.responded', turn: t, exchange: `x${n}`, status: 200, text: 'ok', stop_reason: 'end_turn' }),
    ev({ session, kind: 'turn.completed', turn: t, exchange: `x${n}`, outcome: 'finished' }),
  ];
}

// The idempotency_key of the last message the cockpit sent: its turn's
// turn.started carries it, as the service stores it.
function sentKey(svc: { reqs: Req[] }): string {
  const posts = svc.reqs.filter((q) => q.method === 'POST' && q.path === '/api/v0/turns');
  return (posts[posts.length - 1]?.body as { idempotency_key?: string } | undefined)?.idempotency_key ?? '';
}

// The body of the last POST /api/v0/turns.
function sentBody(svc: { reqs: Req[] }): unknown {
  const posts = svc.reqs.filter((q) => q.method === 'POST' && q.path === '/api/v0/turns');
  return posts[posts.length - 1]?.body;
}

// The body of the last POST /api/v0/workspaces and POST /api/v0/sessions: the
// first two of the three calls a new session makes.
// A typed path always carries an idempotency_key (the folder check answers
// 202 and the same POST is sent again); it is checked to be there, then left
// out so a test can compare the rest.
function workspaceBody(svc: { reqs: Req[] }): unknown {
  const posts = svc.reqs.filter((q) => q.method === 'POST' && q.path === '/api/v0/workspaces');
  const body = posts[posts.length - 1]?.body as Record<string, unknown> | undefined;
  if (!body || !('folder' in body || 'folders' in body)) return body;
  expect(typeof body.idempotency_key).toBe('string');
  const { idempotency_key: _key, ...rest } = body;
  return rest;
}
function sessionBody(svc: { reqs: Req[] }): unknown {
  const posts = svc.reqs.filter((q) => q.method === 'POST' && q.path === '/api/v0/sessions');
  return posts[posts.length - 1]?.body;
}

// GET /api/v0/turns rows for one session's events, newest first: the
// service's own rules, as the replay source applies them.
function apiTurns(events: CockpitEvent[]) {
  const session = events[0]?.session ?? '';
  return buildTurns(session, events)
    .filter((t) => t.detail!.events.some((e) => e.kind === 'turn.started'))
    .map((t) => ({
      id: t.id,
      session,
      agent: t.agent ?? '',
      folder: t.folder ?? '',
      model: t.model,
      model_calls: t.modelCalls,
      idempotency_key: t.detail!.events.find((e) => e.kind === 'turn.started')?.idempotency_key,
      started_seq: t.startedSeq!,
      started: t.startedAt,
      ended: t.endedAt,
      state: t.state,
      outcome: t.outcome,
      usage: t.usage,
      cost_usd: t.costUsd ?? 0,
      cost_complete: t.costComplete,
    }))
    .reverse();
}

interface Req {
  method: string;
  path: string;
  query?: string;
  body: unknown;
}

// A fake service. `sessions` and `events` can be changed during a test; the
// stream sends whatever push() is given.
function fakeService(opts: {
  sessions: ReturnType<typeof row>[];
  events?: Record<string, CockpitEvent[]>;
  // GET /harnesses. GET /agents lists `saved`, and POST, PUT and DELETE
  // under /agents change it.
  agents?: unknown[];
  saved?: Record<string, unknown>[];
  // POST /turns for a new session's first turn (its session is 'new1').
  runs?: (body: unknown) => Response | Promise<Response>;
  // GET /openapi.json. Without it the service has no description (404).
  openapi?: unknown;
  // POST /workspaces: the first of the three calls. Without it, a workspace
  // ws_new1 is made from the body.
  workspaces?: (body: unknown) => Response | Promise<Response>;
  // GET /machine-actions/<id>: a typed folder's check, read while queued.
  // Without it every action reads done.
  machineAction?: (id: string) => Response | Promise<Response>;
  // GET /workspaces: the workspace list. Without it the service has none (404).
  workspaceList?: Record<string, unknown>[];
  // POST /sessions: the second call. Without it, session 'new1' is made.
  makeSession?: (body: { workspace?: string; title?: string }) => Response | Promise<Response>;
  // POST /turns with session: a session's next turn.
  messages?: (id: string, body: unknown) => Response | Promise<Response>;
  // POST /turns/<id>/stop. Without it the service answers 404.
  stop?: (turn: string) => Response | Promise<Response>;
  // Turns per page of GET /turns.
  turnPage?: number;
  // PATCH /sessions/<id>: a rename. Without it the row's title changes.
  rename?: (id: string, body: unknown) => Response | Promise<Response>;
  // GET /folders. Without it the service has no such path (404).
  folders?: unknown[];
  // GET /runners: the machines, one runner each. Without it, 404.
  runners?: unknown[];
  // GET /sessions/<id>. Without it the service answers 404.
  oneSession?: (id: string) => Response;
  // Fields added to a turn's GET /turns row, by turn id.
  turnFields?: Record<string, Record<string, unknown>>;
}) {
  const reqs: Req[] = [];
  const enc = new TextEncoder();
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let seq = 100;
  const state: { sessions: typeof opts.sessions; events: Record<string, CockpitEvent[]>; saved: Record<string, unknown>[] } = {
    sessions: opts.sessions,
    events: opts.events ?? {},
    saved: opts.saved ?? SAVED.map((a) => ({ ...a })),
  };
  // Stored events have a seq: number the ones the test gave in order.
  let stored = 0;
  for (const list of Object.values(state.events)) for (const e of list) e.seq ??= ++stored;
  // As a real store's, a later event's seq is above every stored one.
  seq = Math.max(seq, stored);
  const fn = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    reqs.push({ method, path: url.pathname, query: url.search, body });
    const p = url.pathname;
    if (p === '/api/v0/sessions' && method === 'GET') return json({ store: 'st_1', seq, sessions: state.sessions });
    if (p === '/api/v0/harnesses') return json({ harnesses: opts.agents ?? [] });
    if (p === '/api/v0/folders' && opts.folders) return json({ folders: opts.folders });
    if (p === '/api/v0/runners' && opts.runners) return json({ runners: opts.runners });
    if (p === '/api/v0/agents' && method === 'GET') return json({ agents: state.saved });
    if (p === '/api/v0/agents' && method === 'POST') {
      const f = body as Record<string, unknown>;
      if (state.saved.some((a) => String(a.name).toLowerCase() === String(f.name).toLowerCase()))
        return json({ error: `an agent named "${f.name}" already exists` }, 400);
      const made = { id: `a_${state.saved.length + 1}`, ...f };
      state.saved.push(made);
      return json(made, 201);
    }
    const am = p.match(/^\/api\/v0\/agents\/([^/]+)$/);
    if (am && method === 'PUT') {
      const i = state.saved.findIndex((a) => a.id === am[1]);
      state.saved[i] = { id: am[1], ...(body as object) };
      return json(state.saved[i]);
    }
    if (am && method === 'DELETE') {
      state.saved = state.saved.filter((a) => a.id !== am[1]);
      return new Response(null, { status: 204 });
    }
    const sm = p.match(/^\/api\/v0\/sessions\/([^/]+)$/);
    if (sm && method === 'GET' && opts.oneSession) return opts.oneSession(sm[1]);
    if (sm && method === 'PATCH') {
      if (opts.rename) return opts.rename(sm[1], body);
      const title = (body as { title: string }).title;
      state.sessions = state.sessions.map((x) => (x.id === sm[1] ? { ...x, title } : x));
      return json({ seq: ++seq, id: 'evt_r', title });
    }
    const session = (body as { session?: string } | undefined)?.session;
    if (p === '/api/v0/runs') return json({ error: 'no such API path' }, 404);
    if (p === '/api/v0/openapi.json' && opts.openapi) return json(opts.openapi);
    // A new session is three calls: POST /workspaces, POST /sessions, then
    // POST /turns with the created session. The workspace owns the folder and
    // the mode; the first turn of a fresh session names 'new1'.
    const ma = p.match(/^\/api\/v0\/machine-actions\/([^/]+)$/);
    if (ma && method === 'GET') {
      if (opts.machineAction) return opts.machineAction(decodeURIComponent(ma[1]));
      return json({ id: decodeURIComponent(ma[1]), kind: 'folder.check', machine: 'con_1', state: 'done', result: { folder_ref: 'fld_1' } });
    }
    if (p === '/api/v0/workspaces' && method === 'GET' && opts.workspaceList) return json({ workspaces: opts.workspaceList });
    if (p === '/api/v0/workspaces' && method === 'POST') {
      if (opts.workspaces) return opts.workspaces(body);
      const b = body as { folder?: string; folder_ref?: string; machine?: string; mode?: string };
      return json({ workspace: 'ws_new1', folder: b.folder, folder_ref: b.folder_ref, machine: b.machine, mode: b.mode ?? 'copy', sandbox: b.mode !== 'direct' }, 201);
    }
    if (p === '/api/v0/sessions' && method === 'POST') {
      const b = body as { workspace?: string; title?: string };
      return opts.makeSession ? opts.makeSession(b) : json({ session: 'new1', workspace: b.workspace, title: b.title }, 201);
    }
    const stopAt = /^\/api\/v0\/turns\/([^/]+)\/stop$/.exec(p);
    if (stopAt && method === 'POST' && opts.stop) return opts.stop(decodeURIComponent(stopAt[1]));
    if (p === '/api/v0/turns' && method === 'POST') {
      // The freshly created session is 'new1'; its first turn is 'Tn'. An
      // existing session's next turn is 'Tnext' (or the messages hook).
      const isFirst = session === 'new1';
      if (isFirst && opts.runs) return opts.runs(body);
      if (!isFirst && opts.messages) return opts.messages(session!, body);
      const turn = isFirst ? 'Tn' : 'Tnext';
      return json({ session, turn, state: 'running', base_url: `${BASE}/s/${session}/t/${turn}` }, 202);
    }
    if (p === '/api/v0/turns' && method === 'GET') {
      // Newest first, opts.turnPage turns a page, paged by before.
      const all = apiTurns(state.events[url.searchParams.get('session') ?? ''] ?? []).map((t) => ({ ...t, ...opts.turnFields?.[t.id] }));
      const before = Number(url.searchParams.get('before') ?? Infinity);
      const older = all.filter((t) => t.started_seq < before);
      const page = older.slice(0, opts.turnPage ?? 100);
      const more = older.length > page.length;
      return json({ store: 'st_1', seq, turns: page, next_before: more ? page[page.length - 1].started_seq : null });
    }
    // GET /api/v0/turns/<id>: the single turn, with its whole prompt and reply
    // (the list carries neither). The cockpit loads each shown turn's text here.
    const tm = p.match(/^\/api\/v0\/turns\/([^/]+)$/);
    if (tm && method === 'GET') {
      const turnId = tm[1];
      const named = url.searchParams.get('session');
      for (const s of named ? [named] : Object.keys(state.events)) {
        const t = buildTurns(s, state.events[s] ?? []).find((x) => x.id === turnId);
        if (t) {
          return json({
            store: 'st_1',
            seq,
            turn: {
              id: t.id,
              session: s,
              state: t.state,
              started_seq: t.startedSeq,
              prompt: t.detail!.rawPrompt ?? '',
              reply: t.detail!.agentResponse,
              model: t.model,
              model_calls: t.modelCalls,
              ...opts.turnFields?.[t.id],
            },
          });
        }
      }
      return json({ error: 'no such turn' }, 404);
    }
    const m = p.match(/^\/api\/v0\/sessions\/([^/]+)\/events$/);
    if (m && method === 'GET' && url.searchParams.has('turn')) {
      const turn = url.searchParams.get('turn')!;
      const list = Object.values(state.events).flat().filter((e) => e.turn === turn);
      return json({ store: 'st_1', events: list, next_after: null });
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
  const push = async (e: CockpitEvent) => {
    e.seq = ++seq;
    const list = (state.events[e.session] ??= []);
    list.push(e);
    await act(async () => {
      for (const c of streams) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
    });
  };
  // Streams an event as it is, seq and all, without storing it.
  const send = async (e: CockpitEvent) => {
    await act(async () => {
      for (const c of streams) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
    });
  };
  return { fn, reqs, push, send, state };
}

async function settle() {
  for (let i = 0; i < 6; i++) await flush();
}

async function setValue(el: Element | null, value: string) {
  if (!el) throw new Error('no field');
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submitForm(form: Element | null) {
  if (!form) throw new Error('no form');
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();
}

// A new session: the dialog sets it up, then the first message is typed in
// the conversation box and sent like any other.
async function startWith(r: { container: HTMLElement }, dialog: Element | null, text: string) {
  await submitForm(dialog);
  await settle();
  await setValue(r.container.querySelector('#c-reply textarea'), text);
  await submitForm(r.container.querySelector('#c-reply form'));
}

async function mount(svc: ReturnType<typeof fakeService>) {
  vi.stubGlobal('fetch', svc.fn);
  const r = await render(<App dataSource={new LiveDataSource({ baseUrl: BASE, token: 't' })} />);
  await settle();
  return r;
}

const ACCESS = (subModels: string[]) => [
  { kind: 'subscription', label: 'Subscription', models: subModels },
  { kind: 'openrouter', label: 'OpenRouter key', models: ['deepseek/deepseek-v4.1-flash'], any_model: true, key_env: 'OPENROUTER_API_KEY' },
  { kind: 'api', label: 'API key', disabled: true, models: [] },
];
const AGENTS = [
  { name: 'claude', label: 'Claude Code', found: true, version: '2.1.318', signed_in: true, access: ACCESS(['sonnet', 'opus', 'haiku']) },
  { name: 'codex', label: 'Codex', found: false, access: ACCESS(['gpt-5.5']) },
  { name: 'opencode', label: 'opencode', disabled: true, found: false, access: [] },
];
const SAVED = [
  { id: 'claude', name: 'Claude Code', harness: 'claude', access: 'subscription' },
  { id: 'codex', name: 'Codex', harness: 'codex', access: 'subscription' },
];

// The clock is the test's: a poll of the lists, the stream's idle limit, or a
// minute on a running line does not come however slow the run. The offset
// learned from an earlier test's events is dropped, so no line counts its time.
beforeEach(() => {
  vi.useFakeTimers();
  resetClock();
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('New session', () => {
  it('the dialog lists the saved agents and disables the ones whose harness is not installed', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    expect(dialog).not.toBeNull();
    const options = await optionsOf(dialog, 'agent');
    expect(options.map((o) => o[0])).toEqual(['claude', 'codex']);
    expect(options[0][2]).toBe(false);
    expect(options[1][2]).toBe(true);
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    // An agent and a folder, then an optional name. No message box: the first
    // message is typed in the conversation.
    expect(Array.from(dialog.querySelectorAll('input, [role="combobox"], textarea')).map((e) => e.getAttribute('name'))).toEqual(['agent', 'folder', 'name']);
    // No browser-drawn select anywhere in the dialog.
    expect(dialog.querySelector('select')).toBeNull();
    expect(dialog.textContent).toContain('Claude Code · default model · Subscription');
    r.unmount();
  });

  it('submit posts /turns with the body, remembers the folder, and selects the new session when it streams in', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await startWith(r, dialog, 'read the README');

    // The three calls, in order: the folder and mode on the workspace, the
    // workspace on the session, the message on the turn. The turn carries no
    // folder or mode.
    expect(workspaceBody(svc)).toEqual({ folder: '/Users/ana/x', mode: 'copy' });
    expect(sessionBody(svc)).toEqual({ workspace: 'ws_new1', idempotency_key: expect.any(String) });
    const run = svc.reqs.find((q) => q.path === '/api/v0/turns' && q.method === 'POST');
    expect(run?.method).toBe('POST');
    expect(run?.body).toEqual({ session: 'new1', agent: 'claude', prompt: 'read the README', idempotency_key: expect.any(String) });
    expect(r.container.querySelector('.new-dialog')).toBeNull();
    expect(JSON.parse(localStorage.getItem('agentbus.folders') ?? '[]')).toEqual(['/Users/ana/x']);
    // Recent folders: nothing else is kept, no mode either.
    expect(Object.keys(localStorage).sort()).toEqual(['agentbus.folders']);

    // The new session appears in the stream; the cockpit selects it.
    svc.state.sessions = [row('new1', { open: true, resumable: false, last: '2026-11-05T10:00:00Z' }), row('s1')];
    await svc.push(ev({ session: 'new1', kind: 'session.registered', agent: 'claude', folder: '/Users/ana/x' }));
    await svc.push(ev({ session: 'new1', kind: 'turn.started', turn: 'Tn', exchange: 'xn', text: 'read the README' }));
    await settle();
    expect(r.container.querySelector('#sessions .sess.on code')?.textContent).toBe('new1');
    expect(r.container.querySelector('.tb .bubble')?.textContent).toBe('read the README');
    r.unmount();
  });

  it('the dialog has no message box: it sets the session up, and the first message is typed in the conversation', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    expect(dialog.querySelector('textarea')).toBeNull();
    expect(dialog.textContent).not.toMatch(/first message/i);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await submitForm(dialog);
    // Starting made only the workspace: no session and no turn yet.
    expect(workspaceBody(svc)).toEqual({ folder: '/Users/ana/x', mode: 'copy' });
    expect(svc.reqs.some((q) => q.method === 'POST' && q.path === '/api/v0/sessions')).toBe(false);
    expect(svc.reqs.some((q) => q.method === 'POST' && q.path === '/api/v0/turns')).toBe(false);
    expect(r.container.querySelector('.new-dialog')).toBeNull();
    r.unmount();
  });

  it('after Start, the conversation box has the focus', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await submitForm(dialog);
    const box = r.container.querySelector('#c-reply textarea');
    expect(box).not.toBeNull();
    expect(document.activeElement).toBe(box);
    r.unmount();
  });

  it('a new session whose first message is "!ls" makes a shell turn, like every later "!" message', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await startWith(r, dialog, '!ls');
    // The line runs on the shell agent, without its "!": not a Claude turn
    // with the prompt "!ls".
    expect(sentBody(svc)).toEqual({ session: 'new1', agent: 'shell', prompt: 'ls', idempotency_key: expect.any(String) });
    r.unmount();
  });

  it('a queued first message shows in the new session at once, and stays until its turn starts', async () => {
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      runs: () => json({ session: 'new1', turn: 'Tq', state: 'queued', ahead: 0 }, 202),
    });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await startWith(r, dialog, 'fix the build');
    await settle();
    // Not listed yet, no turn started: the message is already there, queued.
    const queued = () => r.container.querySelector('#convo .tb.pending.queued');
    expect(queued()?.querySelector('.bubble')?.textContent).toBe('fix the build');
    // The session is listed; its turn is still queued (left out of the turn
    // list): the same message stays, queued.
    svc.state.sessions = [row('new1', { open: true, resumable: true, last: '2026-11-05T10:00:00Z' }), row('s1')];
    await svc.push(ev({ session: 'new1', kind: 'session.registered', agent: 'claude', folder: '/Users/ana/x' }));
    await settle();
    expect(r.container.querySelector('#convo')?.getAttribute('data-session')).toBe('new1');
    expect(queued()?.querySelector('.bubble')?.textContent).toBe('fix the build');
    // Its turn starts: the turn shows the message, and the queued copy goes.
    await svc.push(ev({ session: 'new1', kind: 'turn.started', turn: 'Tq', exchange: 'xq', text: 'fix the build' }));
    await settle();
    expect(queued()).toBeNull();
    expect([...r.container.querySelectorAll('#convo .bubble')].map((b) => b.textContent)).toEqual(['fix the build']);
    r.unmount();
  });

  it('on a service that lists folders, none is picked for the person; the one picked goes by folder_ref and connector', async () => {
    const folders = [
      { ref: 'fld_00000000000000a1', name: 'app', machine: 'con_1', runner: 'run_1' },
      { ref: 'fld_00000000000000b2', name: 'site', machine: 'con_2', runner: 'run_2' },
    ];
    const svc = fakeService({ sessions: [row('s1', { folder: '/Users/ana/old' })], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    const lead = () => Array.from(dialog.querySelectorAll('.nd-recent button')) as HTMLButtonElement[];
    // Only the recent folder shows; the listed ones are found by typing.
    expect(lead().map((b) => b.textContent)).toEqual(['old']);
    expect(lead()[0].getAttribute('title')).toBe('/Users/ana/old');
    // Nothing is picked until the person picks. Start with no folder says
    // which field is missing, and starts nothing.
    expect(dialog.querySelector('.nd-recent button.on')).toBeNull();
    expect((dialog.querySelector('input[name="folder"]') as HTMLInputElement).value).toBe('');
    expect(dialog.textContent).not.toContain('Pick a folder to start.');
    await click(dialog.querySelector('button[type="submit"]') as HTMLButtonElement);
    expect(dialog.querySelector('.nd-missing')?.textContent).toBe('Pick a folder to start.');
    expect((dialog.querySelector('input[name="folder"]') as HTMLInputElement).getAttribute('aria-invalid')).toBe('true');
    await setValue(dialog.querySelector('input[name="folder"]'), 'site');
    expect(lead().map((b) => b.textContent)).toEqual(['site']);
    await click(lead()[0]);
    await act(async () => {});
    expect(lead().map((b) => b.textContent)).toEqual(['old']);
    expect((dialog.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(false);
    await startWith(r, dialog, 'read the README');
    // A listed folder goes by its reference and machine, on the workspace.
    expect(workspaceBody(svc)).toEqual({ folder_ref: 'fld_00000000000000b2', machine: 'con_2', mode: 'copy' });
    expect(sentBody(svc)).toEqual({ session: 'new1', agent: 'claude', prompt: 'read the README', idempotency_key: expect.any(String) });
    expect(r.container.querySelector('.new-dialog')).toBeNull();
    // A folder by reference is not a path to remember.
    expect(localStorage.getItem('agentbus.folders')).toBeNull();
    r.unmount();
  });

  it('a path typed over a listed folder is sent as a path', async () => {
    const folders = [{ ref: 'fld_00000000000000a1', name: 'app', machine: 'con_1' }];
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    expect(dialog.querySelector('.nd-recent button.on')).toBeNull();
    await startWith(r, dialog, 'x');
    expect(workspaceBody(svc)).toEqual({ folder: '/Users/ana/x', mode: 'copy' });
    expect(sentBody(svc)).toEqual({ session: 'new1', agent: 'claude', prompt: 'x', idempotency_key: expect.any(String) });
    r.unmount();
  });

  it('a first message the service refuses shows its words on the message, with Edit, in the new session', async () => {
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      runs: () => json({ error: 'no saved agent named claude' }, 400),
    });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await startWith(r, dialog, 'x');
    // The dialog only set the session up, so it is closed; the refusal is on
    // the message, which stays to edit and send again.
    expect(r.container.querySelector('.new-dialog')).toBeNull();
    const failed = r.container.querySelector('#convo .tb.pending.failed');
    expect(failed?.querySelector('.bubble')?.textContent).toBe('x');
    expect(failed?.textContent).toContain('no saved agent named Claude Code');
    expect(failed?.querySelector('.pend-back')).not.toBeNull();
    r.unmount();
  });

  it('with no sessions, the column shows a short line and New; the chat says the first step', async () => {
    const svc = fakeService({ sessions: [], agents: AGENTS });
    const r = await mount(svc);
    expect(r.container.querySelector('#sessions .empty')?.textContent).toBe('No sessions yet. Press New and pick a folder to start one.');
    // The line names the button as it reads on screen.
    expect(r.container.querySelector('#sessions .colhead button.new-session')?.textContent).toBe('New');
    expect(r.container.querySelector('#sessions .colhead button.new-session')).not.toBeNull();
    expect(r.container.querySelector('#convo .form-hint')?.textContent).toContain('Start a session: pick a folder and send a first message.');
    r.unmount();
  });

  it.each([
    { state: 'no sessions', sessions: [] },
    { state: 'only archived sessions', sessions: [row('archived', { archived: true })] },
  ])('opens the new agent dialog from the narrow Sessions list with $state', async ({ sessions }) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 900px)',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const r = await mount(fakeService({ sessions, agents: AGENTS, saved: [] }));
    try {
      expect(r.container.querySelector('#app')?.getAttribute('data-column')).toBe('sessions');
      const addAgent = r.container.querySelector('#sessions .next-step-go');
      expect(addAgent?.textContent).toBe('Add agent');
      await click(addAgent);
      expect(document.querySelector('.agents-dialog')).not.toBeNull();
    } finally {
      r.unmount();
    }
  });

  it('with no agent saved, New waits and the chat says to add one first', async () => {
    const svc = fakeService({ sessions: [], agents: AGENTS, saved: [] });
    const r = await mount(svc);
    expect(r.container.querySelector('#sessions button.new-session')).toBeNull();
    // No New button here, so the column does not name it: it gives the first step.
    expect(r.container.querySelector('#sessions .empty')?.textContent).toBe('No sessions yet. Add an agent first.');
    // The line names the Agents column's button as it reads on screen.
    expect(r.container.querySelector('#agents button.add-agent')?.textContent).toBe('New');
    expect(r.container.querySelector('#convo .next-step')!.textContent).toContain('Add your first agent to start a session.');
    expect(r.container.querySelector('#convo .next-step-go')!.textContent).toBe('Add agent');
    r.unmount();
  });
});

// Where a session runs is its agent's mode (his call 2026-12-09 05:45: no
// point of drift). New session picks the agent only.
describe('Where it runs follows the agent', () => {
  // SessionRequest's properties as framework ede827f describes them.
  const OWN = { components: { schemas: { SessionRequest: { properties: Object.fromEntries(['agent', 'folder', 'folder_ref', 'idempotency_key', 'machine', 'report', 'reviews', 'title', 'workspace'].map((k) => [k, {}])) } } } };
  const open = async (svc: ReturnType<typeof fakeService>) => {
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    return { r, dialog: r.container.querySelector('.new-dialog')! };
  };

  it('New session has no Where it runs choice', async () => {
    const { r, dialog } = await open(fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS }));
    expect(dialog.querySelector('[data-mode]')).toBeNull();
    expect(dialog.querySelector('.nd-sandbox')).toBeNull();
    expect(dialog.textContent).not.toContain('Where it runs');
    r.unmount();
  });

  it('a service that picks the workspace gets the agent and the folder on POST /sessions, and no workspace', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, openapi: OWN });
    const { r, dialog } = await open(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await startWith(r, dialog, 'go');
    expect(svc.reqs.some((q) => q.method === 'POST' && q.path === '/api/v0/workspaces')).toBe(false);
    expect(sessionBody(svc)).toEqual({ agent: 'claude', folder: '/Users/ana/x', idempotency_key: expect.any(String) });
    const run = svc.reqs.find((q) => q.path === '/api/v0/turns' && q.method === 'POST');
    expect(run?.body).toEqual({ session: 'new1', agent: 'claude', prompt: 'go', idempotency_key: (sessionBody(svc) as { idempotency_key: string }).idempotency_key });
    r.unmount();
  });

  it('an older service gets a workspace first, in the agent’s mode, then the session in it', async () => {
    for (const [mode, sent] of [
      ['sandbox', 'sandbox'],
      ['direct', 'direct'],
      [undefined, 'copy'],
    ] as const) {
      const saved = SAVED.map((a) => (a.id === 'claude' ? { ...a, ...(mode ? { mode } : {}) } : { ...a }));
      const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, saved });
      const { r, dialog } = await open(svc);
      await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
      await startWith(r, dialog, 'go');
      expect(workspaceBody(svc)).toEqual({ folder: '/Users/ana/x', mode: sent });
      expect(sessionBody(svc)).toEqual({ workspace: 'ws_new1', idempotency_key: expect.any(String) });
      r.unmount();
    }
  });

  it('a listed folder goes as folder_ref with its machine; several folders keep the workspace path, even on a new service', async () => {
    const folders = [
      { ref: 'fld_00000000000000a1', name: 'framework', machine: 'con_1', runner: 'run_1' },
      { ref: 'fld_00000000000000b2', name: 'cockpit', machine: 'con_1', runner: 'run_1' },
    ];
    // One listed folder: the new route, no workspace.
    const one = fakeService({ sessions: [row('s1', { folder: undefined })], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders, openapi: OWN });
    const a = await open(one);
    await click(a.dialog.querySelectorAll('.nd-recent button')[0] as HTMLButtonElement);
    await startWith(a.r, a.dialog, 'go');
    expect(one.reqs.some((q) => q.method === 'POST' && q.path === '/api/v0/workspaces')).toBe(false);
    expect(sessionBody(one)).toEqual({ agent: 'claude', folder_ref: 'fld_00000000000000a1', machine: 'con_1', idempotency_key: expect.any(String) });
    expect(sessionBody(one)).not.toHaveProperty('folders');
    a.r.unmount();

    // Two folders: the route takes one, so the workspace is made first, in
    // the agent's mode, and the session names it.
    const two = fakeService({ sessions: [row('s1', { folder: undefined })], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders, openapi: OWN });
    const b = await open(two);
    const picks = () => Array.from(b.dialog.querySelectorAll('.nd-recent button')) as HTMLButtonElement[];
    await click(picks()[0]);
    await click(b.dialog.querySelector('button.nd-add-folder') as HTMLButtonElement);
    await click(picks()[1]);
    await startWith(b.r, b.dialog, 'go');
    expect(workspaceBody(two)).toEqual({
      folders: [{ folder_ref: 'fld_00000000000000a1' }, { folder_ref: 'fld_00000000000000b2' }],
      machine: 'con_1',
      mode: 'copy',
    });
    expect(sessionBody(two)).toMatchObject({ workspace: 'ws_new1' });
    expect(sessionBody(two)).not.toHaveProperty('folder');
    b.r.unmount();
  });

  it('a Direct agent works in one folder: no + Add folder', async () => {
    const saved = SAVED.map((a) => (a.id === 'claude' ? { ...a, mode: 'direct' } : { ...a }));
    const { r, dialog } = await open(fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, saved }));
    expect(dialog.querySelector('button.nd-add-folder')).toBeNull();
    r.unmount();
  });

  it('two folders, then a Direct agent: Start waits and says to keep one folder', async () => {
    const saved = [
      { id: 'cp', name: 'Copier', harness: 'claude', access: 'subscription', mode: 'copy' },
      { id: 'dr', name: 'Chief', harness: 'claude', access: 'subscription', mode: 'direct' },
    ];
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, saved });
    const { r, dialog } = await open(svc);
    await chooseOpt(dialog, 'agent', 'cp');
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await click(dialog.querySelector('button.nd-add-folder') as HTMLButtonElement);
    await setValue(dialog.querySelector('input[name="folder-2"]'), '/Users/ana/y');
    await chooseOpt(dialog, 'agent', 'dr');
    expect(dialog.querySelector('.nd-one')?.textContent).toBe('A Direct agent works in one folder. Remove the others.');
    await submitForm(dialog);
    await settle();
    expect(svc.reqs.some((q) => q.method === 'POST' && (q.path === '/api/v0/workspaces' || q.path === '/api/v0/sessions'))).toBe(false);
    // Removing the second folder lets it start.
    await click(dialog.querySelector('button[aria-label="Remove folder 2"]') as HTMLButtonElement);
    expect(dialog.querySelector('.nd-one')).toBeNull();
    await startWith(r, dialog, 'go');
    expect(workspaceBody(svc)).toEqual({ folder: '/Users/ana/x', mode: 'direct' });
    r.unmount();
  });
});

describe('The mode mark', () => {
  it('is on the agent, not the session: no session row carries a mode mark, whatever its mode', async () => {
    const svc = fakeService({
      sessions: [
        row('box', { sandbox: true, mode: 'sandbox' }),
        row('copy', { sandbox: true, mode: 'copy', last: '2026-11-05T09:02:00Z' }),
        row('plain', { sandbox: false, mode: 'direct', last: '2026-11-05T09:01:00Z' }),
      ],
      events: { box: oneTurn('box', 'hi'), copy: oneTurn('copy', 'hi'), plain: oneTurn('plain', 'hi') },
      agents: AGENTS,
    });
    const r = await mount(svc);
    expect(r.container.querySelectorAll('#sessions .sess').length).toBe(3);
    expect(r.container.querySelector('#sessions .sess .s-sandbox, #sessions .sess .mode-ic')).toBeNull();
    r.unmount();
  });
});

describe('The Discarded mark', () => {
  const marks = (r: { container: HTMLElement }) =>
    Array.from(r.container.querySelectorAll('#convo .tb-discarded')).map((e) => e.textContent);

  it('marks a turn the record says a discard dropped', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true })],
      events: { s1: oneTurn('s1', 'first') },
      turnFields: { 'T1-s1': { discarded: true } },
    });
    const r = await mount(svc);
    expect(marks(r)).toEqual(['Discarded']);
    r.unmount();
  });

  it('marks a turn when a workspace.discarded event names it, live', async () => {
    const svc = fakeService({ sessions: [row('s1', { resumable: true })], events: { s1: oneTurn('s1', 'first') } });
    const r = await mount(svc);
    expect(marks(r)).toEqual([]);
    await svc.push(ev({ session: 's1', kind: 'workspace.discarded', discarded: { dropped_turns: ['T1-s1'] } }));
    await settle();
    expect(marks(r)).toEqual(['Discarded']);
    r.unmount();
  });
});

describe('The started turn', () => {
  // POST /turns names the turn it starts; the cockpit shows that turn in the
  // new session once it is on screen.
  it('starting a session shows its turn when it arrives', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    // The panel is open, so the selection shows.
    await click(r.container.querySelector('#convo .tb'));
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await startWith(r, dialog, 'read the README');

    svc.state.sessions = [row('new1', { open: true, last: '2026-11-05T10:00:00Z' }), row('s1')];
    await svc.push(ev({ session: 'new1', kind: 'run.started', hold: 'h1', turn: 'Tn', agent: 'claude', folder: '/Users/ana/x' }));
    await svc.push(ev({ session: 'new1', kind: 'turn.started', turn: 'Tn', text: 'read the README' }));
    await settle();
    expect(r.container.querySelector('#sessions .sess.on code')?.textContent).toBe('new1');
    // A new session opens on its empty conversation with the panel closed, so
    // no turn is marked; the turn is the one shown, and a click opens it.
    expect(r.container.querySelector('#convo .tb .bubble')?.textContent).toBe('read the README');
    expect(r.container.querySelectorAll('#convo .lvl-sel')).toHaveLength(0);
    await click(r.container.querySelector('#convo .tb'));
    expect(r.container.querySelector('#convo .tb.lvl-sel .bubble')?.textContent).toBe('read the README');
    r.unmount();
  });

  // Only a click on a turn or a call opens the panel; a turn that arrives does not.
  it('a started turn arriving leaves a closed panel closed', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    expect(panelOpen(r.container)).toBe(false);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await startWith(r, dialog, 'read the README');
    svc.state.sessions = [row('new1', { open: true, last: '2026-11-05T10:00:00Z' }), row('s1')];
    await svc.push(ev({ session: 'new1', kind: 'run.started', hold: 'h1', turn: 'Tn', agent: 'claude', folder: '/Users/ana/x' }));
    await svc.push(ev({ session: 'new1', kind: 'turn.started', turn: 'Tn', text: 'read the README' }));
    await settle();
    expect(shownSession(r.container)).toBe('new1');
    expect(panelOpen(r.container)).toBe(false);
    expect(r.container.querySelectorAll('#convo .lvl-sel')).toHaveLength(0);
    r.unmount();
  });

  it('sending a message selects the new turn when it arrives', async () => {
    const svc = fakeService({ sessions: [row('s1', { resumable: true })], events: { s1: oneTurn('s1', 'first') } });
    const r = await mount(svc);
    // Opened on the session panel, so selecting the turn is a change.
    await click(r.container.querySelector('#convo .tb'));
    await click(r.container.querySelector('#p-head .crumb'));
    expect(r.container.querySelector('#convo .tb.lvl-sel')).toBeNull();
    await setValue(r.container.querySelector('#c-reply textarea'), 'and now the tests');
    await submitForm(r.container.querySelector('#c-reply form'));
    // Not yet arrived: nothing is selected for it.
    expect(r.container.querySelector('#convo .tb.lvl-sel')).toBeNull();

    await svc.push(ev({ session: 's1', kind: 'turn.started', turn: 'Tnext', text: 'and now the tests' }));
    await settle();
    const marked = r.container.querySelector('#convo .tb.lvl-sel');
    expect(marked?.querySelector('.bubble')?.textContent).toBe('and now the tests');
    r.unmount();
  });

  // Send in A, switch to B, send again; B's
  // reply lands first, then A's, then B's turn streams in. A's late reply must
  // not take the selection from B's turn.
  it('a late reply from a session left behind does not take the selection', async () => {
    const replies: Record<string, (r: Response) => void> = {};
    const svc = fakeService({
      sessions: [row('A', { resumable: true }), row('B', { resumable: true, last: '2026-11-05T09:05:00Z' })],
      events: { A: oneTurn('A', 'first in A'), B: oneTurn('B', 'first in B') },
      messages: (id) => new Promise<Response>((resolve) => (replies[id] = resolve)),
    });
    const r = await mount(svc);
    // Open the panel so the selected turn is marked.
    await click(r.container.querySelector('#convo .tb'));
    const pick = async (id: string) => {
      const rowEl = Array.from(r.container.querySelectorAll('#sessions .sess')).find((b) => rowSession(b) === id);
      // The selected card is not a button; picking it again changes nothing.
      if (rowEl && !rowEl.classList.contains('on')) await click(rowEl);
      await settle();
    };
    const send = async (text: string) => {
      await setValue(r.container.querySelector('#c-reply textarea'), text);
      await submitForm(r.container.querySelector('#c-reply form'));
    };
    await pick('A');
    await send('second in A');
    await pick('B');
    expect(shownSession(r.container)).toBe('B');
    await send('second in B');
    await act(async () => replies.B(json({ session: 'B', turn: 'TB2', state: 'running', base_url: `${BASE}/s/B/t/TB2` }, 202)));
    await settle();
    await act(async () => replies.A(json({ session: 'A', turn: 'TA2', state: 'running', base_url: `${BASE}/s/A/t/TA2` }, 202)));
    await settle();
    await svc.push(ev({ session: 'B', kind: 'turn.started', turn: 'TB2', text: 'second in B' }));
    await settle();
    const marked = r.container.querySelector('#convo .tb.lvl-sel');
    expect(marked?.querySelector('.bubble')?.textContent).toBe('second in B');
    r.unmount();
  });

  // A start whose reply lands after the person picked another session must
  // not pull them to the new session when it is listed. A pick of an agent
  // changes no session, so the new session is still opened.
  for (const how of ['session', 'agent'] as const) {
    it(`a start whose reply lands after a pick of another ${how} ${how === 'session' ? 'leaves the selection where it was put' : 'still opens the new session'}`, async () => {
      let reply: ((r: Response) => void) | null = null;
      const svc = fakeService({
        sessions: [row('s1'), row('s2', { agent: 'codex', last: '2026-11-05T09:05:00Z' }), row('s3', { last: '2026-11-05T09:01:00Z' })],
        events: { s1: oneTurn('s1', 'one'), s2: oneTurn('s2', 'two'), s3: oneTurn('s3', 'three') },
        agents: AGENTS,
        runs: () => new Promise<Response>((resolve) => (reply = resolve)),
      });
      const r = await mount(svc);
      await click(r.container.querySelector('#sessions button.new-session'));
      await settle();
      const dialog = r.container.querySelector('.new-dialog')!;
      await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
      await startWith(r, dialog, 'go');

      // Before the reply, the person picks something else.
      let want: string | undefined;
      if (how === 'session') {
        const other = Array.from(r.container.querySelectorAll('#sessions .sess')).find((b) => rowSession(b) === 's3');
        await click(other ?? null);
        want = 's3';
      } else {
        const codex = Array.from(r.container.querySelectorAll('#agents .agent, .side-chat.agent')).find(
          (b) => b.querySelector('b')?.textContent?.toLowerCase().includes('codex')
        );
        await click(codex ?? null);
        // A pick of an agent changes no session: the new session's conversation
        // stays up, and no listed session is on.
        want = undefined;
      }
      await settle();
      expect(r.container.querySelector('#sessions .sess.on code')?.textContent).toBe(want);
      if (how === 'agent') want = 'new1';

      // The reply lands, and the new session is listed.
      await act(async () => reply!(json({ session: 'new1', turn: 'Tn', state: 'running', base_url: `${BASE}/s/new1/t/Tn` }, 202)));
      await settle();
      svc.state.sessions = [row('new1', { open: true, last: '2026-11-05T10:00:00Z' }), ...svc.state.sessions];
      await svc.push(ev({ session: 'new1', kind: 'run.started', hold: 'h1', turn: 'Tn', agent: 'claude', folder: '/Users/ana/x' }));
      await svc.push(ev({ session: 'new1', kind: 'turn.started', turn: 'Tn', text: 'go' }));
      await settle();
      expect(r.container.querySelector('#sessions .sess.on code')?.textContent).toBe(want);
      expect(shownSession(r.container)).toBe(want);
      r.unmount();
    });
  }

  it('a turn whose agent exited 1 shows failed, as the turn list says, and the box takes a message again', async () => {
    const svc = fakeService({ sessions: [row('s1', { resumable: true })], events: { s1: oneTurn('s1', 'first') } });
    const r = await mount(svc);
    await setValue(r.container.querySelector('#c-reply textarea'), 'go');
    await submitForm(r.container.querySelector('#c-reply form'));
    await svc.push(ev({ session: 's1', kind: 'run.started', hold: 'h2', turn: 'Tnext' }));
    await svc.push(ev({ session: 's1', kind: 'turn.started', turn: 'Tnext', text: 'go', idempotency_key: sentKey(svc) }));
    await settle();
    // A running turn never blocks the box: a message would queue behind it.
    expect((r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement).disabled).toBe(false);
    // The agent exits 1 before any model call: the turn is over.
    await svc.push(ev({ session: 's1', kind: 'run.ended', hold: 'h2', turn: 'Tnext', exit_code: 1 }));
    await settle();
    const states = Array.from(r.container.querySelectorAll('#convo .tb')).map((t) => t.querySelector('.tb-state')?.textContent ?? '');
    expect(states).toEqual(['', 'failed']);
    expect((r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement).disabled).toBe(false);
    r.unmount();
  });
});

describe('New session: name, no first message, folders', () => {
  const patches = (svc: { reqs: Req[] }) => svc.reqs.filter((q) => q.method === 'PATCH');
  const posts = (svc: { reqs: Req[] }) => svc.reqs.filter((q) => q.method === 'POST' && q.path === '/api/v0/turns');
  async function openDialog(svc: ReturnType<typeof fakeService>) {
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    return { r, dialog: r.container.querySelector('.new-dialog')! };
  }

  it('a name given with a first message names the session right after it starts', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await setValue(dialog.querySelector('input[name="name"]'), '  Login fix ');
    await startWith(r, dialog, 'read the README');
    await settle();
    // The name goes on the session (POST /sessions), its own noun; no PATCH.
    expect(sentBody(svc)).toEqual({ session: 'new1', agent: 'claude', prompt: 'read the README', idempotency_key: expect.any(String) });
    expect(sessionBody(svc)).toEqual({ workspace: 'ws_new1', title: 'Login fix', idempotency_key: expect.any(String) });
    expect(patches(svc)).toEqual([]);
    r.unmount();
  });

  it('with no name, the session is created with no title', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await startWith(r, dialog, 'read the README');
    await settle();
    expect(sessionBody(svc)).toEqual({ workspace: 'ws_new1', idempotency_key: expect.any(String) });
    expect(patches(svc)).toEqual([]);
    r.unmount();
  });

  it('with no first message, the conversation opens empty and its first message starts the session', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await setValue(dialog.querySelector('input[name="name"]'), 'Login fix');
    const start = dialog.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(start.disabled).toBe(false);
    await submitForm(dialog);
    await settle();
    // Nothing is sent yet: a session starts with its first turn.
    expect(posts(svc)).toEqual([]);
    expect(r.container.querySelector('.new-dialog')).toBeNull();
    expect(r.container.querySelector('#c-head .colhead-title')?.textContent).toBe('Login fix');
    expect(r.container.querySelectorAll('#c-msgs .tb').length).toBe(0);
    expect(r.container.querySelector('#sessions .sess.on')).toBeNull();
    const input = r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement;
    expect(input.disabled).toBe(false);
    // No picker beside Send: the header names the agent the session starts on.
    expect(r.container.querySelector('#c-reply .next-agent')).toBeNull();
    expect((r.container.querySelector('#c-head .c-agent') as HTMLElement).dataset.agent).toBe('claude');

    await setValue(input, 'read the README');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    expect(sentBody(svc)).toEqual({
      session: 'new1',
      agent: 'claude',
      prompt: 'read the README',
      idempotency_key: expect.stringMatching(/^cockpit-msg-/),
    });
    // The name is on the session; the one key covers all three calls.
    expect(sessionBody(svc)).toEqual({ workspace: 'ws_new1', title: 'Login fix', idempotency_key: expect.stringMatching(/^cockpit-msg-/) });
    expect(patches(svc)).toEqual([]);
    expect(r.container.querySelector('.tb.pending .bubble')?.textContent).toBe('read the README');
    expect(JSON.parse(localStorage.getItem('agentbus.folders') ?? '[]')).toEqual(['/Users/ana/x']);

    // A second message goes to the session the first one opened.
    await setValue(r.container.querySelector('#c-reply textarea'), 'and the tests');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    expect(posts(svc).length).toBe(2);
    expect(sentBody(svc)).toMatchObject({ session: 'new1', prompt: 'and the tests' });

    // The session arrives: it replaces the draft.
    svc.state.sessions = [row('new1', { open: true, last: '2026-11-05T10:00:00Z', title: 'Login fix' }), row('s1')];
    await svc.push(ev({ session: 'new1', kind: 'session.registered', agent: 'claude', folder: '/Users/ana/x' }));
    await svc.push(ev({ session: 'new1', kind: 'turn.started', turn: 'Tn', exchange: 'xn', text: 'read the README' }));
    await settle();
    expect(r.container.querySelector('#sessions .sess.on code')?.textContent).toBe('new1');
    expect(r.container.querySelector('.tb .bubble')?.textContent).toBe('read the README');
    r.unmount();
  });

  it('the next message being typed stays in the box when the session replaces the draft', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const { r, dialog } = await openDialog(svc);
    const box = () => r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement;
    const card = (id: string) => r.container.querySelector(`#sessions .sess[data-session="${id}"]`);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await submitForm(dialog);
    await settle();
    await setValue(box(), 'read the README');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();

    // Typed, not sent, while the first message starts the session.
    await act(async () => box().focus());
    await setValue(box(), 'then fix the login test');
    svc.state.sessions = [row('new1', { open: true, last: '2026-11-05T10:00:00Z' }), row('s1')];
    await svc.push(ev({ session: 'new1', kind: 'session.registered', agent: 'claude', folder: '/Users/ana/x' }));
    await svc.push(ev({ session: 'new1', kind: 'turn.started', turn: 'Tn', exchange: 'xn', text: 'read the README' }));
    await settle();
    expect(shownSession(r.container)).toBe('new1');
    expect(box().value).toBe('then fix the login test');
    expect(document.activeElement).toBe(box());

    // It is the session's own text now: a switch away and back shows it again.
    await click(card('s1'));
    await settle();
    expect(shownSession(r.container)).toBe('s1');
    expect(box().value).toBe('');
    await click(card('new1'));
    await settle();
    expect(shownSession(r.container)).toBe('new1');
    expect(box().value).toBe('then fix the login test');
    r.unmount();
  });

  const workspacePosts = (svc: { reqs: Req[] }) => svc.reqs.filter((q) => q.method === 'POST' && q.path === '/api/v0/workspaces');

  it('a bad folder for an empty-draft session is refused at the form: the dialog stays with the input and the refusal, and nothing is created', async () => {
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      // The folder is checked when the workspace is created, which now happens
      // while the form is still open.
      workspaces: () => json({ error: 'folder must be an absolute path to an existing directory, at most 4096 bytes' }, 400),
    });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/config/Sites/temp');
    await setValue(dialog.querySelector('input[name="name"]'), 'Fix login');
    // No first message: a session opened empty. The workspace is still made now.
    await submitForm(dialog);
    await settle();

    // The dialog stays open with the folder and name kept and the refusal in
    // plain words. No draft conversation and no session were made.
    const back = r.container.querySelector('.new-dialog')!;
    expect(back).not.toBeNull();
    expect((back.querySelector('input[name="folder"]') as HTMLInputElement).value).toBe('/config/Sites/temp');
    expect((back.querySelector('input[name="name"]') as HTMLInputElement).value).toBe('Fix login');
    expect(back.querySelector('.form-error')?.textContent).toBe('That folder does not exist.');
    expect(workspacePosts(svc)).toHaveLength(1);
    expect(sessionBody(svc)).toBeUndefined();
    expect(posts(svc)).toEqual([]);
    // No message card anywhere: the failure never reached a conversation.
    expect(r.container.querySelector('.tb.pending')).toBeNull();
    r.unmount();
  });

  it('a typed folder the machine is still checking shows as checking; the session starts only after the 201', async () => {
    vi.useFakeTimers();
    let n = 0;
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      // 202 first (the id is the one the workspace will have), then 201.
      workspaces: () =>
        ++n === 1
          ? json({ id: 'ma_1', kind: 'folder.check', machine: 'con_1', state: 'queued', result: { workspace: 'ws_later' } }, 202)
          : json({ workspace: 'ws_later', mode: 'copy' }, 201),
    });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await submitForm(dialog);
    // Waiting for the check: the folder reads as checking, Start is held, and
    // no session was asked for.
    expect(dialog.querySelector('.nd-checking')?.textContent).toBe('The machine is checking the folder…');
    expect((dialog.querySelector('button.nd-start') as HTMLButtonElement).disabled).toBe(true);
    expect(dialog.querySelector('button.nd-start')?.textContent).toBe('Checking…');
    expect(sessionBody(svc)).toBeUndefined();
    // The machine's next answer comes at the next poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FOLDER_CHECK_POLL_MS);
    });
    await settle();
    // The check was read at its machine action, then the POST sent once more.
    expect(svc.reqs.filter((q) => q.method === 'GET' && q.path === '/api/v0/machine-actions/ma_1')).toHaveLength(1);
    expect(workspacePosts(svc)).toHaveLength(2);
    expect(r.container.querySelector('.new-dialog')).toBeNull();
    // The session is made in the 201's workspace when the first message goes.
    expect(sessionBody(svc)).toBeUndefined();
    await setValue(r.container.querySelector('#c-reply textarea'), 'go');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    expect(sessionBody(svc)).toMatchObject({ workspace: 'ws_later' });
    r.unmount();
  });

  it('a typed folder the machine refuses after checking shows the refusal; nothing is created', async () => {
    vi.useFakeTimers();
    let n = 0;
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      workspaces: () =>
        ++n === 1
          ? json({ id: 'ma_1', kind: 'folder.check', machine: 'con_1', state: 'queued', result: { workspace: 'ws_later' } }, 202)
          : json({ error: 'not sent again after a refusal' }, 500),
      // The check ends refused, in the machine's words.
      machineAction: (id) =>
        json({ id, kind: 'folder.check', machine: 'con_1', state: 'refused', refused: 'the folder does not exist on that machine' }),
    });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/nope');
    await submitForm(dialog);
    // The machine's next answer comes at the next poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FOLDER_CHECK_POLL_MS);
    });
    await settle();
    const back = r.container.querySelector('.new-dialog')!;
    expect(back.querySelector('.form-error')?.textContent).toBe('That folder does not exist.');
    expect(back.querySelector('.nd-checking')).toBeNull();
    expect(sessionBody(svc)).toBeUndefined();
    // The check was read at its machine action, and the POST not sent again.
    expect(svc.reqs.filter((q) => q.method === 'GET' && q.path === '/api/v0/machine-actions/ma_1')).toHaveLength(1);
    expect(workspacePosts(svc)).toHaveLength(1);
    r.unmount();
  });

  it('an empty-draft session makes its workspace up front; the first message adds the session and turn to it', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await setValue(dialog.querySelector('input[name="name"]'), 'Fix login');
    await submitForm(dialog);
    await settle();
    // The workspace was made as the draft opened (the folder checked then), and
    // the folder is remembered. No session or turn yet.
    expect(r.container.querySelector('.new-dialog')).toBeNull();
    expect(workspaceBody(svc)).toEqual({ folder: '/Users/ana/x', mode: 'copy' });
    expect(workspacePosts(svc)).toHaveLength(1);
    expect(sessionBody(svc)).toBeUndefined();
    expect(posts(svc)).toEqual([]);
    expect(r.container.querySelector('#c-head .colhead-title')?.textContent).toBe('Fix login');
    expect(JSON.parse(localStorage.getItem('agentbus.folders') ?? '[]')).toEqual(['/Users/ana/x']);

    // The first message adds the session and turn to the workspace already
    // made; it is not re-created.
    await setValue(r.container.querySelector('#c-reply textarea'), 'read the README');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    expect(workspacePosts(svc)).toHaveLength(1);
    expect(sessionBody(svc)).toEqual({ workspace: 'ws_new1', title: 'Fix login', idempotency_key: expect.stringMatching(/^cockpit-msg-/) });
    expect(sentBody(svc)).toEqual({ session: 'new1', agent: 'claude', prompt: 'read the README', idempotency_key: expect.stringMatching(/^cockpit-msg-/) });
    r.unmount();
  });

  it("a draft's first message refused at the turn stays a failed card and does not disturb a newer draft", async () => {
    let failTurn: ((r: Response) => void) | null = null;
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      // The workspace and session succeed; the first turn is held, then refused
      // (an agent problem, not the folder).
      runs: () => new Promise<Response>((resolve) => (failTurn = resolve)),
    });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await submitForm(dialog);
    await settle();
    await setValue(r.container.querySelector('#c-reply textarea'), 'first in A');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    // Open a second empty draft while the first turn is still in flight.
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const d2 = r.container.querySelector('.new-dialog')!;
    await setValue(d2.querySelector('input[name="folder"]'), '/Users/ana/y');
    await submitForm(d2);
    await settle();
    expect(r.container.querySelector('.new-dialog')).toBeNull();

    // The first turn is refused now. The form does not reopen, and the second
    // draft and its box are untouched.
    await act(async () => failTurn!(json({ error: 'no saved agent named claude' }, 400)));
    await settle();
    expect(r.container.querySelector('.new-dialog')).toBeNull();
    expect(r.container.querySelector('#c-head .colhead-title')?.textContent).toBe('New session');
    expect((r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement).disabled).toBe(false);
    r.unmount();
  });

  it("a draft's first turn refused keeps a second pending message rather than losing it", async () => {
    let failTurn: ((r: Response) => void) | null = null;
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      runs: () => new Promise<Response>((resolve) => (failTurn = resolve)),
    });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await submitForm(dialog);
    await settle();
    // Two messages before the first turn resolves: the second rides on it.
    await setValue(r.container.querySelector('#c-reply textarea'), 'first');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    await setValue(r.container.querySelector('#c-reply textarea'), 'second');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();

    // The first turn is refused. Both messages stay as failed cards, each
    // recoverable with Edit; nothing is torn down, so no input is lost.
    await act(async () => failTurn!(json({ error: 'no saved agent named claude' }, 400)));
    await settle();
    expect(r.container.querySelector('.new-dialog')).toBeNull();
    const bubbles = Array.from(r.container.querySelectorAll('.tb.pending.failed .bubble')).map((b) => b.textContent);
    expect(bubbles.sort()).toEqual(['first', 'second']);
    r.unmount();
  });

  it('a refused second empty-draft folder does not strand the first draft\'s awaited turn', async () => {
    let releaseTurn: ((r: Response) => void) | null = null;
    let badFolder = false;
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      // The first draft's turn is held in flight; the second draft's workspace
      // is refused while it is still pending.
      runs: () => new Promise<Response>((resolve) => (releaseTurn = resolve)),
      workspaces: (body) => {
        if (badFolder) return json({ error: 'folder must be an absolute path to an existing directory, at most 4096 bytes' }, 400);
        const b = body as { folder?: string; folder_ref?: string; machine?: string; mode?: string };
        return json({ workspace: 'ws_new1', folder: b.folder, folder_ref: b.folder_ref, machine: b.machine, mode: b.mode ?? 'copy', sandbox: b.mode !== 'direct' }, 201);
      },
    });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await submitForm(dialog);
    await settle();
    // First draft's first message: its turn hangs, so its awaited-turn is still
    // pending.
    await setValue(r.container.querySelector('#c-reply textarea'), 'go');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    // A second empty session with a bad folder is refused at its workspace call.
    badFolder = true;
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const d2 = r.container.querySelector('.new-dialog')!;
    await setValue(d2.querySelector('input[name="folder"]'), '/bad');
    await submitForm(d2);
    await settle();
    expect(d2.querySelector('.form-error')?.textContent).toBe('That folder does not exist.');

    // The first draft's turn now completes and its session streams in: it must
    // still be selected, not stranded by the refused second draft.
    await act(async () => releaseTurn!(json({ session: 'new1', turn: 'Tn', state: 'running', base_url: `${BASE}/s/new1/t/Tn` }, 202)));
    await settle();
    svc.state.sessions = [row('new1', { open: true, last: '2026-11-05T10:00:00Z' }), row('s1')];
    await svc.push(ev({ session: 'new1', kind: 'session.registered', agent: 'claude', folder: '/Users/ana/x' }));
    await svc.push(ev({ session: 'new1', kind: 'turn.started', turn: 'Tn', text: 'go' }));
    await settle();
    expect(r.container.querySelector('#sessions .sess.on code')?.textContent).toBe('new1');
    r.unmount();
  });

  it('picking a session drops the draft', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await submitForm(dialog);
    await settle();
    expect(r.container.querySelector('#c-head .colhead-title')?.textContent).toBe('New session');
    await click(r.container.querySelector('#sessions .sess'));
    await settle();
    expect(r.container.querySelector('#convo')?.getAttribute('data-session')).toBe('s1');
    expect(posts(svc)).toEqual([]);
    r.unmount();
  });

  it('shows the folders of the newest 10 sessions, from the record, short, with the whole path on hover', async () => {
    // 12 sessions, each in its own folder; session n started n minutes past 9.
    // Two folders end in the same part (app): each shows enough to tell them apart.
    const path = (n: number) => (n === 12 ? '/Users/ana/work/app' : n === 11 ? '/Users/ana/play/app' : `/Users/ana/p${n}`);
    const sessions = Array.from({ length: 12 }, (_, i) =>
      row(`s${i + 1}`, { folder: path(i + 1), started: `2026-11-05T09:${String(i + 1).padStart(2, '0')}:00Z` })
    );
    // Listed oldest first, so the order shown is the record's, not the list's.
    const svc = fakeService({ sessions, events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const { r, dialog } = await openDialog(svc);
    const picks = Array.from(dialog.querySelectorAll('.nd-recent button'));
    expect(picks.map((b) => b.getAttribute('title'))).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map(path));
    expect(picks.map((b) => b.textContent)).toEqual(['work/app', 'play/app', 'p10', 'p9', 'p8', 'p7', 'p6', 'p5', 'p4', 'p3']);
    // A pick fills the field with the whole path.
    await click(picks[1]);
    expect((dialog.querySelector('input[name="folder"]') as HTMLInputElement).value).toBe('/Users/ana/play/app');
    // Nothing read from or kept in this browser for it.
    expect(localStorage.getItem('agentbus.folders')).toBeNull();
    r.unmount();
  });

  it('a refused typed folder shows plain words, never the service text, and the field stays', async () => {
    const folders = [{ ref: 'fld_00000000000000a1', name: 'app', machine: 'con_1' }];
    const answers = [
      'folder must be an absolute path to an existing directory, at most 4096 bytes',
      'this server has no folders of its own: name folder_ref and machine from GET /api/v0/folders, which lists the folders its runners own',
      'the folder does not exist on the chosen machine',
      'the folder is a file, not a directory',
      'folder must be an absolute path or start with ~/, at most 4096 bytes',
      'the store is busy',
    ];
    const svc = fakeService({
      sessions: [row('s1', { folder: undefined })],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      folders,
      // The folder is checked when the workspace is created, the first call.
      workspaces: () => json({ error: answers.shift() }, 400),
    });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/config/Sites/');
    await startWith(r, dialog, 'x');
    await settle();
    expect(dialog.querySelector('.form-error')?.textContent).toBe('That folder does not exist.');
    await submitForm(dialog);
    await settle();
    expect(dialog.querySelector('.form-error')?.textContent).toBe('This service cannot use that folder. Pick one of the folders listed under the field.');
    for (const words of [
      'That folder does not exist.',
      // The path is there, but it is a file.
      'That is a file, not a folder.',
      // The typed path is a full one, so this refusal is about its length,
      // which the service's words name.
      'folder must be an absolute path or start with ~/, at most 4096 bytes',
      // A refusal that is not about the folder keeps the service's words.
      'the store is busy',
    ]) {
      await submitForm(dialog);
      await settle();
      expect(dialog.querySelector('.form-error')?.textContent).toBe(words);
    }
    // One field: a typed path, with the listed folders under it.
    expect((dialog.querySelector('input[name="folder"]') as HTMLInputElement).value).toBe('/config/Sites/');
    expect(Array.from(dialog.querySelectorAll('.nd-recent button')).map((b) => b.textContent)).toEqual(['app']);
    expect(dialog.textContent).not.toContain('-folder');
    r.unmount();
  });

  it('a relative path is refused as one, never as a folder that does not exist', async () => {
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      workspaces: () => json({ error: 'folder must be an absolute path or start with ~/, at most 4096 bytes' }, 400),
    });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), 'agentbus-playground');
    await submitForm(dialog);
    await settle();
    expect(dialog.querySelector('.form-error')?.textContent).toBe('That is not a full path. Type one that starts with / or ~/.');
    expect(Array.from(dialog.querySelectorAll('.form-error code')).map((c) => c.textContent)).toEqual(['/', '~/']);
    expect((dialog.querySelector('input[name="folder"]') as HTMLInputElement).value).toBe('agentbus-playground');
    expect(sessionBody(svc)).toBeUndefined();
    r.unmount();
  });

  it('a full path over 4096 bytes keeps the service words, which name the limit', async () => {
    const refusal = 'folder must be an absolute path or start with ~/, at most 4096 bytes';
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      workspaces: () => json({ error: refusal }, 400),
    });
    const { r, dialog } = await openDialog(svc);
    for (const long of [`/Users/ana/${'a'.repeat(4096)}`, `~/${'a'.repeat(4096)}`]) {
      await setValue(dialog.querySelector('input[name="folder"]'), long);
      await submitForm(dialog);
      await settle();
      expect(dialog.querySelector('.form-error')?.textContent).toBe(refusal);
    }
    expect(sessionBody(svc)).toBeUndefined();
    r.unmount();
  });
});

describe('The prompt box', () => {
  it('is enabled when the session is resumable, and sends to /turns with session and a pending message', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true })],
      events: { s1: oneTurn('s1', 'first') },
    });
    const r = await mount(svc);
    const input = r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement;
    expect(input.disabled).toBe(false);
    await setValue(input, 'and now the tests');
    await submitForm(r.container.querySelector('#c-reply form'));

    expect(svc.reqs.some((q) => q.path.endsWith('/messages'))).toBe(false);
    const sent = svc.reqs.find((q) => q.path === '/api/v0/turns' && q.method === 'POST');
    expect(sent?.method).toBe('POST');
    expect(sent?.body).toEqual({ session: 's1', prompt: 'and now the tests', idempotency_key: expect.stringMatching(/^cockpit-msg-/) });
    const pending = r.container.querySelector('.tb.pending .bubble');
    expect(pending?.textContent).toBe('and now the tests');
    // While it is pending the box still takes a message: it would queue.
    expect((r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement).disabled).toBe(false);

    // The turn fills in from the stream and the pending copy goes.
    const key = sentKey(svc);
    for (const e of oneTurn('s1', 'and now the tests', 2))
      await svc.push(e.kind === 'turn.started' ? { ...e, idempotency_key: key } : e);
    await settle();
    expect(r.container.querySelector('.tb.pending')).toBeNull();
    const bubbles = Array.from(r.container.querySelectorAll('.tb .bubble')).map((b) => b.textContent);
    expect(bubbles).toEqual(['first', 'and now the tests']);
    r.unmount();
  });

  it('is disabled for a session started in a terminal, with the reason', async () => {
    const svc = fakeService({ sessions: [row('s1', { resumable: false })], events: { s1: oneTurn('s1', 'first') } });
    const r = await mount(svc);
    expect((r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement).disabled).toBe(true);
    expect(r.container.querySelector('#c-reply .reply-why')?.textContent).toBe('Started in a terminal. Continue it there.');
    r.unmount();
  });

  it('says why when a cockpit session’s first turn did not start', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: false })],
      events: { s1: oneTurn('s1', 'first') },
      turnFields: { 'T1-s1': { agent: 'claude', state: 'failed', error: 'the agent could not be started.' } },
    });
    const r = await mount(svc);
    expect((r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement).disabled).toBe(true);
    expect(r.container.querySelector('#c-reply .reply-why')?.textContent).toBe(
      'The first turn did not start: the agent could not be started. Start a new session.'
    );
    r.unmount();
  });

  it('never says terminal for a cockpit session that cannot continue', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: false })],
      events: { s1: oneTurn('s1', 'first') },
      turnFields: { 'T1-s1': { agent: 'claude' } },
    });
    const r = await mount(svc);
    expect(r.container.querySelector('#c-reply .reply-why')?.textContent).toBe('This session cannot take another message. Start a new one.');
    r.unmount();
  });

  it("shows a failed turn's reason on its state label, with no error box", async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true })],
      events: { s1: oneTurn('s1', 'first') },
      turnFields: { 'T1-s1': { state: 'failed', error: 'the relay refused: quota reached' } },
    });
    const r = await mount(svc);
    expect(r.container.querySelector('.tb .turn-error')).toBeNull();
    expect(r.container.querySelector('.tb .tb-state')?.textContent).toBe('failed · the relay refused: quota reached');
    r.unmount();
  });

  it('shows a failed turn with no error as failed alone', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true })],
      events: { s1: oneTurn('s1', 'first') },
      turnFields: { 'T1-s1': { state: 'failed', error: '  ' } },
    });
    const r = await mount(svc);
    expect(r.container.querySelector('.tb .turn-error')).toBeNull();
    expect(r.container.querySelector('.tb .tb-state')?.textContent).toBe('failed');
    r.unmount();
  });

  it('takes a message while a turn is running, as Queue', async () => {
    const running = oneTurn('s1', 'first').slice(0, 2); // started and requested, no reply yet
    const svc = fakeService({ sessions: [row('s1', { resumable: false, open: true })], events: { s1: running } });
    const r = await mount(svc);
    expect((r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement).disabled).toBe(false);
    expect(r.container.querySelector('#c-reply .reply-why')).toBeNull();
    await setValue(r.container.querySelector('#c-reply textarea'), 'after that');
    expect((r.container.querySelector('#c-reply button.go') as HTMLButtonElement).textContent).toBe('Queue');
    r.unmount();
  });

  // A turn whose reply is stored but whose run.ended is not: the service
  // holds it open for its last writes, so Send must wait.
  const closing = (session: string) => [
    ev({ session, kind: 'run.started', turn: `T1-${session}`, hold: 'h1' }),
    ...oneTurn(session, 'first').slice(0, 3).map((e) => ({ ...e, session, turn: `T1-${session}` })),
  ];
  const sendBtn = (r: { container: HTMLElement }) => r.container.querySelector('#c-reply button.go') as HTMLButtonElement;
  const box = (r: { container: HTMLElement }) => r.container.querySelector('#c-reply textarea') as HTMLTextAreaElement;

  it('between the reply and run.ended a message queues; after it, Send', async () => {
    const svc = fakeService({ sessions: [row('s1', { resumable: true, open: true })], events: { s1: closing('s1') } });
    const r = await mount(svc);
    // The reply is on screen; the turn is not closed.
    expect(r.container.querySelector('#convo .m-agent')?.textContent).toContain('ok');
    expect(box(r).disabled).toBe(false);
    await setValue(box(r), 'next');
    expect(sendBtn(r).textContent).toBe('Queue');
    expect(sendBtn(r).disabled).toBe(false);
    expect(r.container.querySelector('#c-reply .reply-why')).toBeNull();
    await setValue(box(r), '');

    // run.ended arrives: the row is no longer open, the turn is finished.
    svc.state.sessions = [row('s1', { resumable: true, open: false })];
    await svc.push(ev({ session: 's1', kind: 'run.ended', turn: 'T1-s1', hold: 'h1', exit_code: 0 }));
    await settle();
    expect(box(r).disabled).toBe(false);
    expect(sendBtn(r).textContent).toBe('Send');
    await setValue(box(r), 'next');
    expect(sendBtn(r).disabled).toBe(false);
    r.unmount();
  });

  it('a message sent while a turn runs shows as queued, then as its turn', async () => {
    const running = oneTurn('s1', 'first').slice(0, 2);
    let key = '';
    const svc = fakeService({
      sessions: [row('s1', { resumable: false, open: true })],
      events: { s1: running },
      messages: (_id, body) => {
        key = String((body as Record<string, unknown>).idempotency_key);
        return json({ session: 's1', turn: 't_2', state: 'queued', ahead: 1 }, 202);
      },
    });
    const r = await mount(svc);
    await setValue(box(r), 'after that');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    const p = r.container.querySelector('.tb.pending.queued');
    expect(p?.querySelector('.bubble')?.textContent).toBe('after that');
    expect(p?.querySelector('.tb-state')?.textContent).toBe('submitted · runs after the working turn');
    expect(box(r).value).toBe('');
    // A second one queues beside it.
    await setValue(box(r), 'and then this');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    expect(r.container.querySelectorAll('.tb.pending.queued').length).toBe(2);
    expect(svc.reqs.filter((q) => q.method === 'POST' && q.path === '/api/v0/turns').length).toBe(2);
    expect(key).toMatch(/^cockpit-msg-/);
    r.unmount();
  });

  it('a failed send stays on screen with the reason and Edit, and goes when its own turn is listed', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true })],
      events: { s1: oneTurn('s1', 'first') },
      messages: () => json({ error: 'the store could not be written' }, 500),
    });
    const r = await mount(svc);
    await setValue(box(r), 'first message');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    const failed = () => r.container.querySelector('.tb.pending.failed');
    expect(failed()?.querySelector('.bubble')?.textContent).toBe('first message');
    expect(failed()?.querySelector('.form-error')?.textContent).toBe('the store could not be written');
    expect(failed()?.querySelector('.pend-back')?.textContent).toBe('Edit');
    // The service had taken it after all: its turn arrives with its key, and
    // the failed copy goes.
    const key = sentKey(svc);
    for (const e of oneTurn('s1', 'first message', 2)) await svc.push(e.kind === 'turn.started' ? { ...e, idempotency_key: key } : e);
    await settle();
    expect(failed()).toBeNull();
    r.unmount();
  });

  it('a message in a session with turns names no agent: it runs on the session’s one agent', async () => {
    const running = oneTurn('s1', 'first')
      .slice(0, 2)
      .map((e) => (e.kind === 'turn.started' ? { ...e, agent: 'claude', agent_id: 'claude' } : e));
    const svc = fakeService({
      sessions: [row('s1', { resumable: false, open: true })],
      events: { s1: running },
      agents: AGENTS,
      messages: (id) => json({ session: id, turn: 't_q', state: 'queued', ahead: 1 }, 202),
    });
    const r = await mount(svc);
    expect(r.container.querySelector('#c-reply .next-agent')).toBeNull();
    for (const text of ['one', 'two']) {
      await setValue(box(r), text);
      await submitForm(r.container.querySelector('#c-reply form'));
      await settle();
      expect(sentBody(svc)).toMatchObject({ prompt: text });
      expect((sentBody(svc) as { agent?: string }).agent).toBeUndefined();
    }
    r.unmount();
  });

  it('a queued turn that started is not offered for a retry', async () => {
    vi.useFakeTimers();
    const running = oneTurn('s1', 'first').slice(0, 2);
    const svc = fakeService({
      sessions: [row('s1', { resumable: false, open: true })],
      events: { s1: running },
      messages: (id) => json({ session: id, turn: 't_s', state: 'queued', ahead: 1 }, 202),
    });
    const inner = svc.fn.getMockImplementation()!;
    svc.fn.mockImplementation(async (input: string, init?: RequestInit) => {
      if (new URL(input).pathname === '/api/v0/turns/t_s')
        return json({ store: 'st_1', seq: 1, turn: { id: 't_s', session: 's1', agent: 'codex', folder: '/w', prompt: 'p', state: 'failed', started_seq: 5, error: 'agent' } });
      return inner(input, init);
    });
    const r = await mount(svc);
    await setValue(box(r), 'ran, then failed');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });
    await settle();
    expect(r.container.querySelector('.tb.pending.failed')).toBeNull();
    r.unmount();
  });

  it('a queued message is still there after a switch to another session and back', async () => {
    const running = oneTurn('s1', 'first').slice(0, 2);
    const svc = fakeService({
      sessions: [row('s1', { resumable: false, open: true }), row('s2', { resumable: true })],
      events: { s1: running, s2: oneTurn('s2', 'other') },
      messages: (id) => json({ session: id, turn: 't_q', state: 'queued', ahead: 1 }, 202),
    });
    const r = await mount(svc);
    await setValue(box(r), 'wait for me');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    expect(r.container.querySelector('.tb.pending.queued')).not.toBeNull();
    await click(r.container.querySelector('#sessions [data-session="s2"]'));
    await settle();
    expect(r.container.querySelector('.tb.pending')).toBeNull();
    await click(r.container.querySelector('#sessions [data-session="s1"]'));
    await settle();
    expect(r.container.querySelector('.tb.pending.queued .bubble')?.textContent).toBe('wait for me');
    r.unmount();
  });

  it('a message queued behind nothing waits like any message, and names the runner only after a few seconds', async () => {
    vi.useFakeTimers();
    const svc = fakeService({
      sessions: [row('s1', { resumable: true })],
      events: { s1: oneTurn('s1', 'first') },
      messages: (id) => json({ session: id, turn: 't_q', state: 'queued' }, 202),
    });
    const r = await mount(svc);
    await setValue(box(r), 'go');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    const state = () => r.container.querySelector('.tb.pending .tb-state')?.textContent;
    // The same line as a message the service took at once.
    expect(state()).toBe('waiting for the agent');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(state()).toBe('waiting for the agent');
    // Still queued a few seconds on: no runner has taken it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });
    expect(state()).toBe('submitted · waiting for a runner');
    r.unmount();
  });

  describe('a message still queued', () => {
    const queuedSvc = (stop: (turn: string) => Response) =>
      fakeService({
        sessions: [row('s1', { resumable: true })],
        events: { s1: oneTurn('s1', 'first') },
        messages: (id) => json({ session: id, turn: 't_q', state: 'queued', ahead: 1 }, 202),
        stop,
      });
    const sendQueued = async (svc: ReturnType<typeof fakeService>) => {
      const r = await mount(svc);
      await setValue(box(r), 'make it blue');
      await submitForm(r.container.querySelector('#c-reply form'));
      await settle();
      return r;
    };
    const row_ = (r: { container: HTMLElement }) => r.container.querySelector('.tb.pending.queued');
    const stops = (svc: ReturnType<typeof fakeService>) => svc.reqs.filter((q) => q.method === 'POST' && q.path.endsWith('/stop')).map((q) => q.path);

    it('Cancel stops its turn before it starts, and the message goes', async () => {
      const svc = queuedSvc(() => json({}, 202));
      const r = await sendQueued(svc);
      expect(row_(r)!.querySelector('.bubble')!.textContent).toBe('make it blue');
      await click(row_(r)!.querySelector('.pend-cancel'));
      await settle();
      expect(stops(svc)).toEqual(['/api/v0/turns/t_q/stop']);
      expect(row_(r)).toBeNull();
      expect(box(r).value).toBe('');
      r.unmount();
    });

    it('Edit stops it and puts its text back in the box, to send again as a new turn', async () => {
      const svc = queuedSvc(() => json({}, 202));
      const r = await sendQueued(svc);
      await click(row_(r)!.querySelector('.pend-edit'));
      await settle();
      expect(stops(svc)).toEqual(['/api/v0/turns/t_q/stop']);
      expect(row_(r)).toBeNull();
      expect(box(r).value).toBe('make it blue');
      r.unmount();
    });

    it('a Cancel that comes after the turn started leaves the message and says so', async () => {
      const svc = queuedSvc(() => json({ error: 'the turn has ended' }, 409));
      const r = await sendQueued(svc);
      await click(row_(r)!.querySelector('.pend-cancel'));
      await settle();
      expect(row_(r)!.textContent).toContain(TOO_LATE);
      r.unmount();
    });
  });

  it('what was typed stays in its own session’s box across a switch and back', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true }), row('s2', { resumable: true })],
      events: { s1: oneTurn('s1', 'first'), s2: oneTurn('s2', 'other') },
      messages: (id) => json({ session: id, turn: 't_n', state: 'running' }, 202),
    });
    const r = await mount(svc);
    await setValue(box(r), 'half a thought');
    await click(r.container.querySelector('#sessions [data-session="s2"]'));
    await settle();
    expect(box(r).value).toBe('');
    await setValue(box(r), 'for two');
    await click(r.container.querySelector('#sessions [data-session="s1"]'));
    await settle();
    expect(box(r).value).toBe('half a thought');
    await click(r.container.querySelector('#sessions [data-session="s2"]'));
    await settle();
    expect(box(r).value).toBe('for two');
    // A sent message leaves the box, and does not come back to it.
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    await click(r.container.querySelector('#sessions [data-session="s1"]'));
    await settle();
    await click(r.container.querySelector('#sessions [data-session="s2"]'));
    await settle();
    expect(box(r).value).toBe('');
    r.unmount();
  });

  it('a turn another client sent does not clear a failed or a queued message', async () => {
    const running = oneTurn('s1', 'first').slice(0, 2);
    let n = 0;
    const svc = fakeService({
      sessions: [row('s1', { resumable: false, open: true })],
      events: { s1: running },
      messages: (id) => (++n === 1 ? json({ error: 'no' }, 400) : json({ session: id, turn: 't_q', state: 'queued', ahead: 1 }, 202)),
    });
    const r = await mount(svc);
    await setValue(box(r), 'will fail');
    await submitForm(r.container.querySelector('#c-reply form'));
    await setValue(box(r), 'will queue');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    // A turn with no key, from elsewhere.
    for (const e of oneTurn('s1', 'from a terminal', 2)) await svc.push(e);
    await settle();
    expect(r.container.querySelector('.tb.pending.failed .bubble')?.textContent).toBe('will fail');
    expect(r.container.querySelector('.tb.pending.queued .bubble')?.textContent).toBe('will queue');
    r.unmount();
  });

  it('Edit takes a failed message back into the box', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true })],
      events: { s1: oneTurn('s1', 'first') },
      messages: () => json({ error: 'no' }, 400),
    });
    const r = await mount(svc);
    await setValue(box(r), 'lost?');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    await setValue(box(r), 'typed since');
    await click(r.container.querySelector('.tb.pending.failed .pend-back'));
    expect(box(r).value).toBe('typed since\nlost?');
    expect(r.container.querySelector('.tb.pending')).toBeNull();
    r.unmount();
  });

  it('a queued message whose turn ends without starting shows as failed, with why', async () => {
    vi.useFakeTimers();
    const running = oneTurn('s1', 'first').slice(0, 2);
    const svc = fakeService({
      sessions: [row('s1', { resumable: false, open: true })],
      events: { s1: running },
      messages: (id) => json({ session: id, turn: 't_q', state: 'queued', ahead: 1 }, 202),
    });
    const inner = svc.fn.getMockImplementation()!;
    svc.fn.mockImplementation(async (input: string, init?: RequestInit) => {
      if (new URL(input).pathname === '/api/v0/turns/t_q')
        return json({ store: 'st_1', seq: 1, turn: { id: 't_q', session: 's1', agent: '', folder: '', prompt: 'p', state: 'failed', error: 'this session cannot be continued from here' } });
      return inner(input, init);
    });
    const r = await mount(svc);
    await setValue(box(r), 'after that');
    await submitForm(r.container.querySelector('#c-reply form'));
    await settle();
    expect(r.container.querySelector('.tb.pending.queued')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });
    await settle();
    const failed = r.container.querySelector('.tb.pending.failed');
    expect(failed?.querySelector('.form-error')?.textContent).toBe('this session cannot be continued from here');
    r.unmount();
  });

  it('on a 409 shows the service reason on the message, which stays', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true })],
      events: { s1: oneTurn('s1', 'first') },
      messages: () => json({ error: 'a turn is already running in this session' }, 409),
    });
    const r = await mount(svc);
    await setValue(box(r), 'again');
    await submitForm(r.container.querySelector('#c-reply form'));
    const failed = r.container.querySelector('.tb.pending.failed');
    expect(failed?.querySelector('.form-error')?.textContent).toBe('a turn is already running in this session');
    expect(failed?.querySelector('.bubble')?.textContent).toBe('again');
    expect(sendBtn(r).textContent).toBe('Send');
    expect(svc.reqs.filter((q) => q.method === 'POST' && q.path === '/api/v0/turns').length).toBe(1);
    r.unmount();
  });

  it('shows the reason of a 409 that cannot be continued', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true })],
      events: { s1: oneTurn('s1', 'first') },
      messages: () => json({ error: 'this session cannot be continued from here' }, 409),
    });
    const r = await mount(svc);
    await setValue(box(r), 'again');
    await submitForm(r.container.querySelector('#c-reply form'));
    expect(r.container.querySelector('.tb.pending.failed .form-error')?.textContent).toBe('this session cannot be continued from here');
    expect(r.container.querySelector('.tb.pending.failed .bubble')?.textContent).toBe('again');
    r.unmount();
  });
});

describe('Agents', () => {
  const formLabels = (r: { container: HTMLElement }) =>
    Array.from(r.container.querySelectorAll('.agent-form .ad-set :is(label, .nd-field) > span:first-child')).map((x) => x.textContent);

  it('+ Agent opens the form: Name, Description, Harness, Access, Model, and nothing that does not work', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#agents button.add-agent'));
    await settle();
    expect(formLabels(r)).toEqual([
      'Name',
      'Description (optional)',
      'Mode',
      'Setup',
      'Harness',
      'Access',
      'Model (optional)',
    ]);
    const form = r.container.querySelector('.agent-form')!;
    // A harness or an access the service marks not available is left out, not shown disabled.
    expect(form.querySelector('[data-harness="opencode"]')).toBeNull();
    expect(form.querySelector('[data-access="api"]')).toBeNull();
    expect(form.textContent).not.toMatch(/Not available yet|coming soon/i);
    expect(form.querySelector('select')).toBeNull();
    // A subscription agent starts with no model, so the harness picks its
    // own; the name follows harness and model.
    expect((form.querySelector('input[name="name"]') as HTMLInputElement).value).toBe('Claude Code');
    const models = (await optionsOf(form, 'model')).map((o) => o[0]);
    expect(models).toEqual(['sonnet', 'opus', 'haiku', '']);
    r.unmount();
  });

  // A subscription that takes any model name: the field is free text, a
  // new agent names none (the tool's default), and none is saved when the
  // field stays empty.
  it('a subscription agent starts with no model and takes a typed name', async () => {
    const codex = {
      name: 'codex',
      label: 'Codex',
      found: true,
      access: [{ kind: 'subscription', label: 'ChatGPT sign-in', models: [], any_model: true }, ...ACCESS([]).slice(1)],
    };
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: [codex] });
    const r = await mount(svc);
    await click(r.container.querySelector('#agents button.add-agent'));
    await settle();
    const form = () => r.container.querySelector('.agent-form')!;
    expect(selectIn(form(), 'model')).toBeNull();
    const model = form().querySelector('input[name="model"]') as HTMLInputElement;
    expect(model.value).toBe('');
    expect(model.placeholder).toBe("Codex's default");
    expect((form().querySelector('input[name="name"]') as HTMLInputElement).value).toBe('Codex');
    await submitForm(form());
    const post = svc.reqs.find((q) => q.path === '/api/v0/agents' && q.method === 'POST');
    expect(post?.body).toEqual({ name: 'Codex', harness: 'codex', access: 'subscription', mode: 'direct', home: 'person' });
    r.unmount();
  });

  it('an OpenRouter agent takes any model id, asks for no key variable, and is saved', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#agents button.add-agent'));
    await settle();
    const form = () => r.container.querySelector('.agent-form')!;
    await click(form().querySelector('[data-access="openrouter"]'));
    expect(selectIn(form(), 'model')).toBeNull();
    const model = form().querySelector('input[name="model"]') as HTMLInputElement;
    expect(model.value).toBe('deepseek/deepseek-v4.1-flash');
    await setValue(model, 'qwen/qwen3-coder:free');
    expect((form().querySelector('input[name="name"]') as HTMLInputElement).value).toBe('Claude Code · qwen/qwen3-coder:free');
    // No key variable field: the OpenRouter key is pasted in Settings only.
    expect(form().querySelector('input[name="key_env"]')).toBeNull();
    expect(form().querySelector('details.ad-advanced')).toBeNull();
    await submitForm(form());
    const post = svc.reqs.find((q) => q.path === '/api/v0/agents' && q.method === 'POST');
    expect(post?.body).toEqual({
      name: 'Claude Code · qwen/qwen3-coder:free',
      harness: 'claude',
      access: 'openrouter',
      model: 'qwen/qwen3-coder:free',
      mode: 'direct',
      home: 'person',
    });
    // The form closes, and the new agent is a row of the Agents column, with
    // no session yet.
    expect(r.container.querySelector('.agent-form')).toBeNull();
    await settle();
    const rows = Array.from(r.container.querySelectorAll('#agents [data-agent]')).map((x) => x.textContent);
    expect(rows.some((t) => t!.includes('Claude Code · qwen/qwen3-coder:free') && t!.includes('OpenRouter · qwen/qwen3-coder:free'))).toBe(true);
    r.unmount();
  });

  it('a name the person typed stays when the model changes; a refused save shows the API words', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#agents button.add-agent'));
    await settle();
    const form = () => r.container.querySelector('.agent-form')!;
    await setValue(form().querySelector('input[name="name"]'), 'Codex');
    await chooseOpt(form(), 'model', 'haiku');
    expect((form().querySelector('input[name="name"]') as HTMLInputElement).value).toBe('Codex');
    await submitForm(form());
    expect(r.container.querySelector('.agent-form .form-error')?.textContent).toBe('an agent named "Codex" already exists');
    r.unmount();
  });

  // A save in flight cannot be left: its answer would close whatever form
  // came next and lose its edits.
  it('while a save is in flight, Cancel and Escape do nothing', async () => {
    let finish: (r: Response) => void = () => {};
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const inner = svc.fn.getMockImplementation()!;
    svc.fn.mockImplementation(async (input: string, init?: RequestInit) => {
      if (new URL(input).pathname === '/api/v0/agents' && init?.method === 'POST') return new Promise<Response>((res) => (finish = res));
      return inner(input, init);
    });
    const r = await mount(svc);
    await click(r.container.querySelector('#agents button.add-agent'));
    await settle();
    await submitForm(r.container.querySelector('.agent-form'));
    // Every field, choice and button, Cancel too, sits in one disabled
    // fieldset (a browser disables all of them; jsdom does not say so per
    // control).
    const set = r.container.querySelector('.agent-form > fieldset') as HTMLFieldSetElement;
    expect(set.disabled).toBe(true);
    expect(set.querySelectorAll('input, button').length).toBe(r.container.querySelectorAll('.agent-form input, .agent-form button').length);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(r.container.querySelector('.agent-form')).not.toBeNull();
    await act(async () => finish(json({ id: 'a_9', name: 'Claude Code · sonnet', harness: 'claude', access: 'subscription', model: 'sonnet' }, 201)));
    await settle();
    expect(r.container.querySelector('.agent-form')).toBeNull();
    r.unmount();
  });

  it('lists every saved agent in the Agents column, with no Saved button', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await settle();
    expect(r.container.querySelector('#agents .manage-agents')).toBeNull();
    const ids = Array.from(r.container.querySelectorAll('#agents [data-agent]')).map((x) => x.getAttribute('data-agent'));
    expect(ids).toEqual(['claude', 'codex']);
    r.unmount();
  });

  // A session is a list of turns, each naming its agent: no session belongs
  // to an agent, so the Agents column lists only the saved agents.
  it('the saved agents list holds no sessions, and no row for a removed agent', async () => {
    const svc = fakeService({
      sessions: [
        // Started on a saved agent since removed, then switched to codex.
        row('s2', { agent: 'codex', first_agent: 'claude', first_agent_id: 'a_gone', last: '2026-11-05T09:20:00Z' }),
        row('s1', { first_agent: 'claude', first_agent_id: 'claude' }),
      ],
      events: { s1: oneTurn('s1', 'one'), s2: oneTurn('s2', 'two') },
      agents: AGENTS,
    });
    const r = await mount(svc);
    await settle();
    const rows = Array.from(r.container.querySelectorAll('#agents [data-agent]'));
    expect(rows.map((x) => x.getAttribute('data-agent'))).toEqual(['claude', 'codex']);
    for (const x of rows) expect(x.textContent).not.toMatch(/session|running/);
    expect(r.container.querySelector('#agents [data-session], #agents .sess')).toBeNull();
    expect(r.container.textContent).not.toContain('removed agent');
    // Both sessions are in the Sessions column, with no agent or vendor on
    // their rows (2026-12-09).
    const shown = (id: string) => r.container.querySelector(`#sessions [data-session="${id}"]`);
    expect(shown('s2')).not.toBeNull();
    expect(shown('s1')).not.toBeNull();
    expect(r.container.querySelector('#sessions .s-ag')).toBeNull();
    r.unmount();
  });

  it('opens on the newest session\'s agent even when the saved agents arrive first', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => (release = res));
    const svc = fakeService({ sessions: [row('s1', { first_agent: 'claude', first_agent_id: 'claude' })], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS,
      saved: [{ id: 'a_empty', name: 'Empty', harness: 'codex', access: 'subscription' }, ...SAVED] });
    const inner = svc.fn.getMockImplementation()!;
    svc.fn.mockImplementation(async (input: string, init?: RequestInit) => {
      if (new URL(input).pathname === '/api/v0/sessions') await gate;
      return inner(input, init);
    });
    vi.stubGlobal('fetch', svc.fn);
    const r = await render(<App dataSource={new LiveDataSource({ baseUrl: BASE, token: 't' })} />);
    await settle();
    await act(async () => release());
    await settle();
    expect(r.container.querySelector('#agents .agent.on')?.getAttribute('data-agent')).toBe('claude');
    expect(r.container.querySelector('#sessions [data-session="s1"]')).not.toBeNull();
    r.unmount();
  });

  it('while a remove is in flight, its confirm waits; then the row is gone', async () => {
    let finish: () => void = () => {};
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const inner = svc.fn.getMockImplementation()!;
    svc.fn.mockImplementation(async (input: string, init?: RequestInit) => {
      // The DELETE answers only when the test says, as the service would.
      if (init?.method === 'DELETE') return new Promise<Response>((res) => (finish = () => res(inner(input, init))));
      return inner(input, init);
    });
    const r = await mount(svc);
    await settle();
    await click(r.container.querySelector('#agents [data-agent="codex"]'));
    await click(r.container.querySelector('#agents [data-agent="codex"] .ag-remove'));
    // Remove asks first; while the remove is in flight the confirm waits.
    await click(r.container.querySelector('.ag-remove-ask .confirm-go'));
    expect((r.container.querySelector('.ag-remove-ask .confirm-go') as HTMLButtonElement).disabled).toBe(true);
    expect((r.container.querySelector('.ag-remove-ask .dlg-cancel') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish());
    await settle();
    expect(svc.reqs.find((q) => q.method === 'DELETE')?.path).toBe('/api/v0/agents/codex');
    expect(r.container.querySelector('#agents [data-agent="codex"]')).toBeNull();
    r.unmount();
  });

  it('a row edits its agent with PUT, and Remove removes it after the cockpit\'s own confirm', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await settle();
    await click(r.container.querySelector('#agents [data-agent="claude"]'));
    await click(r.container.querySelector('#agents [data-agent="claude"] .ag-edit'));
    await settle();
    const form = () => r.container.querySelector('.agent-form')!;
    expect((form().querySelector('input[name="name"]') as HTMLInputElement).value).toBe('Claude Code');
    await chooseOpt(form(), 'model', 'opus');
    await submitForm(form());
    const put = svc.reqs.find((q) => q.method === 'PUT');
    expect(put?.path).toBe('/api/v0/agents/claude');
    expect(put?.body).toEqual({ name: 'Claude Code', harness: 'claude', access: 'subscription', model: 'opus', description: '', mode: 'copy' });
    expect(r.container.querySelector('.agent-form')).toBeNull();

    await click(r.container.querySelector('#agents [data-agent="codex"]'));
    const confirm = vi.spyOn(window, 'confirm');
    await click(r.container.querySelector('#agents [data-agent="codex"] .ag-remove'));
    expect(svc.reqs.filter((q) => q.method === 'DELETE')).toEqual([]);
    expect(r.container.querySelector('.ag-remove-ask')!.getAttribute('role')).toBe('alertdialog');
    await click(r.container.querySelector('.ag-remove-ask .confirm-go'));
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
    expect(svc.reqs.filter((q) => q.method === 'DELETE').map((q) => q.path)).toEqual(['/api/v0/agents/codex']);
    expect(r.container.querySelector('#agents [data-agent="codex"]')).toBeNull();
    r.unmount();
  });
});

describe('Connect check timeout', () => {
  it('a service that never finishes the body gives a plain error after 10 seconds', async () => {
    vi.useFakeTimers();
    const body = new ReadableStream<Uint8Array>({ start() {} }); // never closes
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
    const result = checkConnection({ address: 'http://127.0.0.1:8787', token: 't' }, 'http://localhost:5173');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toBe('AgentBus at http://127.0.0.1:8787 did not answer within 10 seconds.');
  });

  it('a fetch that never answers gives the same error', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const result = checkConnection({ address: 'http://127.0.0.1:8787', token: 't' }, 'http://localhost:5173');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toBe('AgentBus at http://127.0.0.1:8787 did not answer within 10 seconds.');
  });
});

describe('Startup quota checks', () => {
  // Claude Code's quota check: a model call with no turn id, flagged as a probe.
  const check = (session: string) => [
    ev({ seq: 1, session, kind: 'turn.started', exchange: 'q1', text: 'quota', probe: true }),
    ev({ seq: 2, session, kind: 'model.requested', exchange: 'q1', probe: true }),
    ev({ seq: 3, session, kind: 'model.responded', exchange: 'q1', status: 200, probe: true }),
  ];

  it('create no turn in a session that has turns', () => {
    const events = [...check('s9'), ...oneTurn('s9', 'real').map((e, i) => ({ ...e, seq: 10 + i }))];
    const turns = buildTurns('s9', events);
    expect(turns.map((t) => t.prompt)).toEqual(['real']);
  });

  it('a session whose only events are checks shows no turns', () => {
    expect(buildTurns('s9', check('s9'))).toEqual([]);
  });
});

describe('The turn list from the API', () => {
  const turnReads = (svc: ReturnType<typeof fakeService>) =>
    svc.reqs.filter((q) => q.path === '/api/v0/turns' && q.method === 'GET').length;
  const eventReads = (svc: ReturnType<typeof fakeService>, turn: string) =>
    svc.reqs.filter((q) => /^\/api\/v0\/sessions\/[^/]+\/events$/.test(q.path) && new URLSearchParams(q.query).get('turn') === turn).length;

  it('reads every page by next_before and shows the turns oldest first, never the session events', async () => {
    const events = [...oneTurn('s1', 'one', 1), ...oneTurn('s1', 'two', 2), ...oneTurn('s1', 'three', 3)];
    const svc = fakeService({ sessions: [row('s1', { turns: 3 })], events: { s1: events }, turnPage: 2 });
    const r = await mount(svc);
    // Two pages: two turns, then one.
    expect(turnReads(svc)).toBe(2);
    const bubbles = Array.from(r.container.querySelectorAll('#convo .tb .bubble')).map((b) => b.textContent);
    expect(bubbles).toEqual(['one', 'two', 'three']);
    expect(Array.from(r.container.querySelectorAll('#convo .tb-h b')).map((b) => b.textContent)).toEqual([
      'Turn 1',
      'Turn 2',
      'Turn 3',
    ]);
    // Turn 1 is open: its events were read, and only its.
    expect(eventReads(svc, 'T1-s1')).toBe(1);
    expect(eventReads(svc, 'T2-s1')).toBe(0);
    // Every read of a session's events names one turn, or only its "!"
    // commands from before 0.5 (the command.* kinds).
    expect(
      svc.reqs.some((q) => {
        const p = new URLSearchParams(q.query);
        return /\/sessions\/[^/]+\/events$/.test(q.path) && !p.has('turn') && !(p.get('kind') ?? '').startsWith('command.');
      })
    ).toBe(false);
    r.unmount();
  });

  it('a turn arriving on the stream shows without a reload; events of the open turn join it', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'first') } });
    const r = await mount(svc);
    const before = turnReads(svc);
    const bubbles = () => Array.from(r.container.querySelectorAll('#convo .tb .bubble')).map((b) => b.textContent);
    expect(bubbles()).toEqual(['first']);

    // A new turn: the list is read again and the turn is shown, with its state.
    await svc.push(ev({ session: 's1', kind: 'turn.started', turn: 'T9', exchange: 'x9', text: 'from elsewhere' }));
    await settle();
    expect(turnReads(svc)).toBe(before + 1);
    expect(bubbles()).toEqual(['first', 'from elsewhere']);
    // While it runs, one live line stands where its reply will be.
    expect(r.container.querySelectorAll('#convo .tb')[1].querySelector('.m-live')?.textContent).toMatch(/^starting the agent · \d+s$/);

    // A tool call of the open turn (turn 1) joins its events from the stream:
    // no read of its events, and no read of the list (a tool call changes no row).
    const reads = turnReads(svc);
    await svc.push(ev({ session: 's1', kind: 'tool.requested', turn: 'T1-s1', exchange: 'x1', tool_id: 'z', tool_name: 'Zed' }));
    await settle();
    expect(eventReads(svc, 'T1-s1')).toBe(1);
    expect(turnReads(svc)).toBe(reads);
    await click(r.container.querySelectorAll('#convo .tb')[0]);
    await click(Array.from(r.container.querySelectorAll('#d-tabs .tab')).find((t) => t.textContent === 'Tools'));
    expect(Array.from(r.container.querySelectorAll('#d-body .tcard .k')).map((k) => k.textContent)).toEqual(['Zed']);

    // The new turn ends: the list is read again and its state follows.
    await svc.push(ev({ session: 's1', kind: 'turn.completed', turn: 'T9', exchange: 'x9', outcome: 'finished' }));
    await settle();
    expect(r.container.querySelectorAll('#convo .tb')[1].querySelector('.tb-state')).toBeNull();
    expect(r.container.querySelectorAll('#convo .tb')[1].querySelector('.m-live')).toBeNull();
    r.unmount();
  });

  it('an event the list already counts (seq at or below its seq) reads nothing again', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'first') } });
    const r = await mount(svc);
    const before = turnReads(svc);
    // The fake's list is computed at seq 100; this event is older than that.
    await svc.send(ev({ seq: 50, session: 's1', kind: 'model.responded', turn: 'T1-s1', exchange: 'x1', status: 200 }));
    await settle();
    expect(turnReads(svc)).toBe(before);
    r.unmount();
  });

});

// A second turn whose turn.started carries the given extra fields.
function nextTurn(session: string, extra: Record<string, unknown>, more: CockpitEvent[] = []): CockpitEvent[] {
  const t = `T2-${session}`;
  return [
    ev({ session, kind: 'turn.started', turn: t, exchange: 'x2', text: 'next one', ...extra }),
    ev({ session, kind: 'model.requested', turn: t, exchange: 'x2' }),
    ...more.map((e) => ({ ...e, turn: t })),
    ev({ session, kind: 'model.responded', turn: t, exchange: 'x2', status: 200, text: 'ok', stop_reason: 'end_turn' }),
    ev({ session, kind: 'turn.completed', turn: t, exchange: 'x2', outcome: 'finished' }),
  ];
}

async function openTurn2(events: CockpitEvent[]) {
  const svc = fakeService({ sessions: [row('s1', { resumable: true, turns: 2 })], events: { s1: events } });
  const r = await mount(svc);
  const blocks = r.container.querySelectorAll('.tb');
  await click(blocks[blocks.length - 1]);
  await settle();
  return { svc, r };
}

// How a turn continued is in the turn panel, under its strip; the chat never shows it.
const chatNotes = (r: { container: HTMLElement }) => r.container.querySelectorAll('#convo .tb-cont').length;

describe('How a turn continued', () => {
  it('is in the turn panel, never in the chat', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true, turns: 2 })],
      events: { s1: [...oneTurn('s1', 'first'), ...nextTurn('s1', { continuity: 'replay', replay_from: 'T1-s1' })] },
    });
    const r = await mount(svc);
    expect(chatNotes(r)).toBe(0);
    const blocks = () => r.container.querySelectorAll('.tb');
    await click(blocks()[1]);
    await settle();
    expect(chatNotes(r)).toBe(0);
    expect(continuedLine(r.container)).toBe('Continued from turn 1 (replay)');
    // Turn 1 started fresh: no line.
    await click(blocks()[0]);
    await settle();
    expect(continuedLine(r.container)).toBeNull();
    r.unmount();
  });

  it('shows "Continued from turn N (replay)" for own replay', async () => {
    const { r } = await openTurn2([
      ...oneTurn('s1', 'first'),
      ...nextTurn('s1', { continuity: 'replay', replay_from: 'T1-s1' }),
    ]);
    expect(continuedLine(r.container)).toBe('Continued from turn 1 (replay)');
    expect(chatNotes(r)).toBe(0);
    r.unmount();
  });

  it('shows "Resumed (vendor resume)" for the vendor resume, and nothing without continuity', async () => {
    const a = await openTurn2([...oneTurn('s1', 'first'), ...nextTurn('s1', { continuity: 'resume' })]);
    expect(continuedLine(a.r.container)).toBe('Resumed (vendor resume)');
    a.r.unmount();
    const b = await openTurn2([...oneTurn('s1', 'first'), ...nextTurn('s1', {})]);
    expect(continuedLine(b.r.container)).toBeNull();
    b.r.unmount();
  });

  it('shows "Continued after turn N was interrupted (reason)" from recovered_from and recovered_reason', async () => {
    const a = await openTurn2([
      ...oneTurn('s1', 'first'),
      ...nextTurn('s1', { continuity: 'replay', replay_from: 'T1-s1', recovered_from: ' T1-s1 ', recovered_reason: 'the agent stopped' }),
    ]);
    expect(continuedLine(a.r.container)).toBe('Continued after turn 1 was interrupted (the agent stopped)');
    a.r.unmount();
    const b = await openTurn2([...oneTurn('s1', 'first'), ...nextTurn('s1', { recovered_from: 'T1-s1' })]);
    expect(continuedLine(b.r.container)).toBe('Continued after turn 1 was interrupted');
    b.r.unmount();
  });

  it.each([['{}', {}], ['[]', []], ['{foo}', { foo: 'bar' }], ['blank', '   '], ['number', 42]])(
    'ignores a recovered_from of %s and shows the replay line',
    async (_n, value) => {
      const { r } = await openTurn2([
        ...oneTurn('s1', 'first'),
        ...nextTurn('s1', { continuity: 'replay', replay_from: 'T1-s1', recovered_from: value }),
      ]);
      expect(continuedLine(r.container)).toBe('Continued from turn 1 (replay)');
      r.unmount();
    }
  );
});

describe('Failures in a turn', () => {
  it('shows the error of a replay.failed event in the turn', async () => {
    const failed = ev({ session: 's1', kind: 'replay.failed', error: 'the request is not in the layout the gateway knows' });
    const { r } = await openTurn2([
      ...oneTurn('s1', 'first'),
      ...nextTurn('s1', { continuity: 'replay', replay_from: 'T1-s1' }, [failed]),
    ]);
    const errs = Array.from(r.container.querySelectorAll('.tb .turn-error')).map((e) => e.textContent);
    expect(errs).toEqual(['The earlier turns could not be replayed: the request is not in the layout the gateway knows']);
    r.unmount();
  });

  it('an error line stays on its turn when another turn is picked or the panel closes', async () => {
    const failed = ev({ session: 's1', kind: 'replay.failed', error: 'history unreadable' });
    const { r } = await openTurn2([
      ...oneTurn('s1', 'first'),
      ...nextTurn('s1', { continuity: 'replay', replay_from: 'T1-s1' }, [failed]),
    ]);
    const errs = () => Array.from(r.container.querySelectorAll('.tb')).map((t) => t.querySelector('.turn-error')?.textContent ?? null);
    const want = [null, 'The earlier turns could not be replayed: history unreadable'];
    expect(errs()).toEqual(want);
    // Turn 1 picked: turn 2's error stays.
    await click(r.container.querySelectorAll('.tb')[0]);
    await settle();
    expect(errs()).toEqual(want);
    // The panel closed: still there.
    await click(r.container.querySelector('#p-head .p-close'));
    expect(errs()).toEqual(want);
    r.unmount();
  });

  it('shows a replay.failed streamed into an open turn', async () => {
    const { svc, r } = await openTurn2([...oneTurn('s1', 'first'), ...nextTurn('s1', { continuity: 'replay', replay_from: 'T1-s1' })]);
    expect(r.container.querySelector('.turn-error')).toBeNull();
    await svc.push(ev({ session: 's1', kind: 'replay.failed', turn: 'T2-s1', error: 'history unreadable' }));
    await settle();
    expect(r.container.querySelector('.turn-error')?.textContent).toContain('history unreadable');
    r.unmount();
  });

  it('shows the service reason for a plain-text error on the message, which stays', async () => {
    const svc = fakeService({
      sessions: [row('s1', { resumable: true })],
      events: { s1: oneTurn('s1', 'first') },
      messages: () =>
        new Response('session s1 was continued by own replay, and no turn of it has a finished reply to replay', { status: 409 }),
    });
    const r = await mount(svc);
    await setValue(r.container.querySelector('#c-reply textarea'), 'try again');
    await submitForm(r.container.querySelector('#c-reply form'));
    // The message stays, failed, with the service's words.
    const failed = r.container.querySelector('.tb.pending.failed');
    expect(failed?.querySelector('.form-error')?.textContent).toBe(
      'session s1 was continued by own replay, and no turn of it has a finished reply to replay'
    );
    expect(failed?.querySelector('.bubble')?.textContent).toBe('try again');
    r.unmount();
  });
});

// The Sessions column lists every session, newest first, whatever agent is
// selected; a session is renamed from its row or the conversation's header.
describe('The sessions list and rename', () => {
  const titles = (c: HTMLElement) => Array.from(c.querySelectorAll('#sessions .sess')).map((b) => rowSession(b));

  it('lists every session newest first, and picking an agent filters nothing', async () => {
    const svc = fakeService({
      sessions: [
        row('s3', { agent: 'codex', first_agent: 'codex', last: '2026-11-05T09:30:00Z' }),
        row('s2', { first_agent: 'claude', last: '2026-11-05T09:20:00Z' }),
        row('s1', { agent: 'codex', first_agent: 'claude', last: '2026-11-05T09:10:00Z' }),
      ],
      events: { s1: oneTurn('s1', 'one'), s2: oneTurn('s2', 'two'), s3: oneTurn('s3', 'three') },
      agents: AGENTS,
    });
    const r = await mount(svc);
    expect(titles(r.container)).toEqual(['s3', 's2', 's1']);
    for (const a of Array.from(r.container.querySelectorAll('#agents .agent'))) {
      await click(a);
      await settle();
      expect(titles(r.container)).toEqual(['s3', 's2', 's1']);
    }
    r.unmount();
  });

  // jsdom has no layout: this checks every row is rendered, oldest last.
  // That the column scrolls to it was checked in a browser.
  it('a long list renders every session, the oldest last', async () => {
    const many = Array.from({ length: 60 }, (_, i) => row(`s${i}`, { last: `2026-11-05T09:${String(59 - i).padStart(2, '0')}:00Z` }));
    const svc = fakeService({ sessions: many, events: { s0: oneTurn('s0', 'zero') } });
    const r = await mount(svc);
    expect(titles(r.container)).toHaveLength(60);
    expect(titles(r.container)[59]).toBe('s59');
    r.unmount();
  });

  it('the pencil on a row renames it: Enter saves through PATCH, and the row shows the name', async () => {
    const svc = fakeService({
      sessions: [row('s1', { title: 'first words' }), row('s2', { title: 'other', last: '2026-11-05T09:05:00Z' })],
      events: { s1: oneTurn('s1', 'one'), s2: oneTurn('s2', 'two') },
    });
    const r = await mount(svc);
    const s2 = r.container.querySelector('#sessions .sess[data-session="s2"]')!.closest('.sess-row')!;
    await click(s2.querySelector('.s-rename'));
    const box = r.container.querySelector('#sessions .title-edit input') as HTMLInputElement;
    expect(box.value).toBe('other');
    await setValue(box, '  Login fix  ');
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();
    const patch = svc.reqs.filter((q) => q.method === 'PATCH');
    expect(patch).toEqual([{ method: 'PATCH', path: '/api/v0/sessions/s2', query: '', body: { title: 'Login fix' } }]);
    expect(r.container.querySelector('#sessions .title-edit')).toBeNull();
    expect(r.container.querySelector('#sessions .sess[data-session="s2"] .s-tt')?.textContent).toBe('Login fix');
    // The rename selects nothing: s1 stays on screen.
    expect(shownSession(r.container)).toBe('s1');
    r.unmount();
  });

  it.each([
    { pencil: '#sessions .s-rename', isComposing: true, keyCode: 0 },
    { pencil: '#c-head .c-rename', isComposing: true, keyCode: 0 },
    { pencil: '#sessions .s-rename', isComposing: false, keyCode: 229 },
    { pencil: '#c-head .c-rename', isComposing: false, keyCode: 229 },
  ])('Enter confirming an IME candidate keeps the name editor open ($pencil, isComposing=$isComposing, keyCode=$keyCode)', async ({ pencil, isComposing, keyCode }) => {
    const svc = fakeService({ sessions: [row('s1', { title: 'first words' })], events: { s1: oneTurn('s1', 'one') } });
    const r = await mount(svc);
    await click(r.container.querySelector(pencil));
    const box = r.container.querySelector('.title-edit input') as HTMLInputElement;
    await setValue(box, '日本語');
    const confirm = new KeyboardEvent('keydown', { key: 'Enter', isComposing, keyCode, bubbles: true, cancelable: true });
    await act(async () => {
      // Safari can end composition before delivering the confirming Enter.
      if (!isComposing) box.dispatchEvent(new CompositionEvent('compositionend', { data: '日本語', bubbles: true }));
      box.dispatchEvent(confirm);
    });
    await settle();
    expect(svc.reqs.filter((q) => q.method === 'PATCH')).toEqual([]);
    expect(r.container.querySelector('.title-edit input')).toBe(box);
    expect(box.disabled).toBe(false);
    expect(confirm.defaultPrevented).toBe(false);

    await act(async () => {
      if (isComposing) box.dispatchEvent(new CompositionEvent('compositionend', { data: '日本語', bubbles: true }));
    });
    // A separate, ordinary Enter saves the completed name.
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
    });
    await settle();
    expect(svc.reqs.filter((q) => q.method === 'PATCH').map((q) => q.body)).toEqual([{ title: '日本語' }]);
    expect(r.container.querySelector('.title-edit')).toBeNull();
    r.unmount();
  });

  it('Escape cancels a rename and sends nothing; a refusal shows the API words and keeps the box', async () => {
    const svc = fakeService({
      sessions: [row('s1', { title: 'first words' })],
      events: { s1: oneTurn('s1', 'one') },
      rename: () => json({ error: 'title is at most 120 characters' }, 400),
    });
    const r = await mount(svc);
    // The selected row's name starts a rename when clicked.
    await click(r.container.querySelector('#sessions .sess.on .s-tt'));
    let box = r.container.querySelector('#sessions .title-edit input') as HTMLInputElement;
    await setValue(box, 'something');
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await settle();
    expect(r.container.querySelector('#sessions .title-edit')).toBeNull();
    expect(svc.reqs.some((q) => q.method === 'PATCH')).toBe(false);
    expect(r.container.querySelector('#sessions .sess.on .s-tt')?.textContent).toBe('first words');

    await click(r.container.querySelector('#sessions .sess.on .s-tt'));
    box = r.container.querySelector('#sessions .title-edit input') as HTMLInputElement;
    await setValue(box, 'x'.repeat(10));
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();
    expect(r.container.querySelector('#sessions .title-edit .form-error')?.textContent).toBe('title is at most 120 characters');
    expect(r.container.querySelector('#sessions .title-edit input')).not.toBeNull();
    r.unmount();
  });

  it("the conversation's header renames the session too", async () => {
    const svc = fakeService({ sessions: [row('s1', { title: 'first words' })], events: { s1: oneTurn('s1', 'one') } });
    const r = await mount(svc);
    await click(r.container.querySelector('#c-head .c-rename'));
    const box = r.container.querySelector('#c-head .title-edit input') as HTMLInputElement;
    await setValue(box, 'Header name');
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();
    expect(svc.reqs.filter((q) => q.method === 'PATCH').map((q) => q.body)).toEqual([{ title: 'Header name' }]);
    expect(r.container.querySelector('#c-head .colhead-title')?.textContent).toBe('Header name');
    expect(r.container.querySelector('#sessions .sess.on .s-tt')?.textContent).toBe('Header name');
    r.unmount();
  });

  it('a refusal in the header shows the API words; a long name of emoji is sent whole', async () => {
    const svc = fakeService({
      sessions: [row('s1', { title: 'first words' })],
      events: { s1: oneTurn('s1', 'one') },
      rename: () => json({ error: 'title is at most 120 characters' }, 400),
    });
    const r = await mount(svc);
    await click(r.container.querySelector('#c-head .c-rename'));
    const box = r.container.querySelector('#c-head .title-edit input') as HTMLInputElement;
    // 80 emoji are 80 characters to the API and 160 UTF-16 units: the box keeps them all.
    const emoji = '\u{1F600}'.repeat(80);
    expect(box.maxLength).toBe(-1);
    await setValue(box, emoji);
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();
    expect(svc.reqs.filter((q) => q.method === 'PATCH').map((q) => q.body)).toEqual([{ title: emoji }]);
    expect(r.container.querySelector('#c-head .title-edit .form-error')?.textContent).toBe('title is at most 120 characters');
    expect(r.container.querySelector('#c-head .title-edit')?.classList.contains('colhead-title')).toBe(false);
    r.unmount();
  });

  it('a session.renamed from the stream reads the list again', async () => {
    const svc = fakeService({ sessions: [row('s1', { title: 'first words' })], events: { s1: oneTurn('s1', 'one') } });
    const r = await mount(svc);
    svc.state.sessions = [row('s1', { title: 'Named elsewhere' })];
    await svc.push(ev({ session: 's1', kind: 'session.renamed', title: 'Named elsewhere', old_title: 'first words' }));
    await settle();
    expect(r.container.querySelector('#sessions .sess.on .s-tt')?.textContent).toBe('Named elsewhere');
    r.unmount();
  });
});

describe('New session: the machine, then a folder on it', () => {
  const machine = (name: string, id: string, online: boolean) => ({
    id,
    name,
    role: 'runner',
    machine: id,
    online,
    last_seen: '2026-11-12T08:00:00Z',
    labels: [],
    harnesses: [],
  });
  const MACHINES = [
    machine('mac', 'con_a', true),
    machine('vm', 'con_c', true),
    machine('box', 'con_b', false),
    // A connector from before 0.5 is never a machine to pick.
    { ...machine('old', 'con_d', true), role: 'connector' },
  ];
  const FOLDERS = [
    { ref: 'fld_00000000000000a1', name: 'app', machine: 'con_a', runner: 'run_mac' },
    { ref: 'fld_00000000000000c1', name: 'infra', machine: 'con_c', runner: 'run_vm' },
  ];
  async function openDialog(svc: ReturnType<typeof fakeService>) {
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    return { r, dialog: r.container.querySelector('.new-dialog')! };
  }
  const picks = (dialog: Element) => Array.from(dialog.querySelectorAll('.nd-recent button')).map((b) => b.textContent);
  const choose = (dialog: Element, v: string) => chooseOpt(dialog, 'machine', v);

  it('lists the machines, offline ones disabled, and shows only the picked machine\'s folders and recents', async () => {
    // Each session's machine is its workspace's, from the workspace list.
    const svc = fakeService({
      sessions: [row('s1', { folder: '/Users/ana/web', workspace: 'ws_a' }), row('s2', { folder: '/work/ops', workspace: 'ws_c' })],
      workspaceList: [
        { workspace: 'ws_a', machine: 'con_a', sandbox: true, created: '2026-11-05T09:00:00Z' },
        { workspace: 'ws_c', machine: 'con_c', sandbox: true, created: '2026-11-05T09:00:00Z' },
      ],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      folders: FOLDERS,
      runners: MACHINES,
    });
    const { r, dialog } = await openDialog(svc);
    const options = await optionsOf(dialog, 'machine');
    expect(options).toEqual([
      ['con_a', 'mac', false],
      ['con_c', 'vm', false],
      ['con_b', 'box', true],
    ]);
    expect(selectIn(dialog, 'machine')!.value).toBe('con_a');
    // Only the machine's recent folder shows; its other listed folder is found by typing.
    expect(picks(dialog)).toEqual(['web']);
    // A folder picked on one machine is dropped when the machine changes.
    await click(dialog.querySelector('.nd-recent button'));
    expect(dialog.querySelector('.nd-recent button.on')?.textContent).toBe('web');
    await choose(dialog, 'con_c');
    expect(picks(dialog)).toEqual(['ops']);
    expect(dialog.querySelector('.nd-recent button.on')).toBeNull();
    expect((dialog.querySelector('input[name="folder"]') as HTMLInputElement).value).toBe('');
    r.unmount();
  });

  it('a typed path goes with the machine picked, and is remembered for that machine', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders: FOLDERS, runners: MACHINES });
    const { r, dialog } = await openDialog(svc);
    await choose(dialog, 'con_c');
    await setValue(dialog.querySelector('input[name="folder"]'), '/work/new');
    await startWith(r, dialog, 'x');
    // The folder and the machine go on the workspace; the turn names only the session.
    expect(workspaceBody(svc)).toEqual({ folder: '/work/new', machine: 'con_c', mode: 'copy' });
    expect(sentBody(svc)).toEqual({ session: 'new1', agent: 'claude', prompt: 'x', idempotency_key: expect.any(String) });
    expect(JSON.parse(localStorage.getItem('agentbus.folders.con_c') ?? '[]')).toEqual(['/work/new']);
    expect(localStorage.getItem('agentbus.folders')).toBeNull();
    expect(localStorage.getItem('agentbus.machine')).toBe('con_c');
    r.unmount();
  });

  it('offers the machine used last first, while it is online', async () => {
    localStorage.setItem('agentbus.machine', 'con_c');
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders: FOLDERS, runners: MACHINES });
    const { r, dialog } = await openDialog(svc);
    expect(selectIn(dialog, 'machine')!.value).toBe('con_c');
    r.unmount();
  });

  it('a runner.reported event reads the machines again, once', async () => {
    const machines = [...MACHINES];
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders: FOLDERS, runners: machines });
    const { r, dialog } = await openDialog(svc);
    expect((await optionsOf(dialog, 'machine')).find((o) => o[0] === 'con_b')).toEqual(['con_b', 'box', true]);
    const lists = () => svc.reqs.filter((q) => q.method === 'GET' && q.path === '/api/v0/runners').length;
    const before = lists();
    // box has come online since the list was read: a new report.
    machines[2] = machine('box', 'con_b', true);
    await svc.send({ id: 'evt_rr', kind: 'runner.reported', time: '2026-11-12T08:01:00Z', session: '', runner: 'con_b' } as CockpitEvent);
    await untilAdvanced(() => lists() > before, 'the machines read again', SETTLE_MS);
    // Time for a second read, had the event asked for one.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * SETTLE_MS);
    });
    await settle();
    expect(lists()).toBe(before + 1);
    expect((await optionsOf(dialog, 'machine')).find((o) => o[0] === 'con_b')).toEqual(['con_b', 'box', false]);
    r.unmount();
  });

  it('with no machine online, it says so and Start stays off', async () => {
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      runners: [machine('box', 'con_b', false)],
    });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/x');
    expect(dialog.textContent).toContain('No machine is online. Run agentbus runner on one.');
    expect((dialog.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    r.unmount();
  });

  it('a machine gone offline is said in plain words', async () => {
    const svc = fakeService({
      sessions: [row('s1')],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      runners: MACHINES,
      // The machine is checked when the workspace is created, the first call.
      workspaces: () => json({ error: 'machine con_a is offline; start agentbus runner there, or name another' }, 503),
    });
    const { r, dialog } = await openDialog(svc);
    await setValue(dialog.querySelector('input[name="folder"]'), '/x');
    await startWith(r, dialog, 'x');
    await settle();
    expect(dialog.querySelector('.form-error')?.textContent).toBe('That machine is offline. Run agentbus runner on it, or pick another machine.');
    r.unmount();
  });
});

describe('Several folders', () => {
  it('+ Add folder takes a second folder, sent as folders on one machine', async () => {
    const folders = [
      { ref: 'fld_00000000000000a1', name: 'framework', machine: 'con_1', runner: 'run_1' },
      { ref: 'fld_00000000000000b2', name: 'cockpit', machine: 'con_1', runner: 'run_1' },
    ];
    const svc = fakeService({ sessions: [row('s1', { folder: undefined })], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    const picks = () => Array.from(dialog.querySelectorAll('.nd-recent button')) as HTMLButtonElement[];
    await click(picks()[0]);
    await click(dialog.querySelector('button.nd-add-folder') as HTMLButtonElement);
    expect(dialog.querySelector('input[name="folder-2"]')).not.toBeNull();
    // An empty second row stops Start and says so.
    await click(dialog.querySelector('button[type="submit"]') as HTMLButtonElement);
    expect(dialog.querySelector('.nd-missing')?.textContent).toBe('Pick a folder for each row, or remove it.');
    // The new row has focus and the picks: a pick fills it.
    await click(picks()[1]);
    expect((dialog.querySelector('input[name="folder"]') as HTMLInputElement).value).toBe('framework');
    expect((dialog.querySelector('input[name="folder-2"]') as HTMLInputElement).value).toBe('cockpit');
    await startWith(r, dialog, 'go');
    expect(workspaceBody(svc)).toEqual({
      folders: [{ folder_ref: 'fld_00000000000000a1' }, { folder_ref: 'fld_00000000000000b2' }],
      machine: 'con_1',
      mode: 'copy',
    });
    r.unmount();
  });

  it('Remove takes a folder back out, and one folder is sent as before', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await setValue(dialog.querySelector('input[name="folder"]'), '/Users/ana/x');
    await click(dialog.querySelector('button.nd-add-folder') as HTMLButtonElement);
    await setValue(dialog.querySelector('input[name="folder-2"]'), '/Users/ana/y');
    await click(dialog.querySelector('button[aria-label="Remove folder 2"]') as HTMLButtonElement);
    expect(dialog.querySelector('input[name="folder-2"]')).toBeNull();
    await startWith(r, dialog, 'go');
    expect(workspaceBody(svc)).toEqual({ folder: '/Users/ana/x', mode: 'copy' });
    r.unmount();
  });

  it('the same folder in two rows, or folders of two machines, start nothing and say why', async () => {
    const folders = [
      { ref: 'fld_00000000000000a1', name: 'framework', machine: 'con_1', runner: 'run_1' },
      { ref: 'fld_00000000000000c3', name: 'other', machine: 'con_2', runner: 'run_2' },
    ];
    const svc = fakeService({ sessions: [row('s1', { folder: undefined })], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    const picks = () => Array.from(dialog.querySelectorAll('.nd-recent button')) as HTMLButtonElement[];
    const posts = () => svc.reqs.filter((q) => q.method === 'POST' && q.path === '/api/v0/workspaces').length;
    await click(picks()[0]);
    await click(dialog.querySelector('button.nd-add-folder') as HTMLButtonElement);
    await click(picks()[0]);
    // Refused in place, before Start: the second row says so and is marked.
    expect(dialog.querySelector('.nd-dup')?.textContent).toBe('This folder is already in the list.');
    expect((dialog.querySelector('input[name="folder-2"]') as HTMLInputElement).getAttribute('aria-invalid')).toBe('true');
    expect((dialog.querySelector('input[name="folder"]') as HTMLInputElement).getAttribute('aria-invalid')).toBeNull();
    await click(dialog.querySelector('button[type="submit"]') as HTMLButtonElement);
    expect(posts()).toBe(0);
    await click(picks()[1]);
    expect(dialog.querySelector('.nd-dup')).toBeNull();
    await click(dialog.querySelector('button[type="submit"]') as HTMLButtonElement);
    expect(dialog.querySelector('.nd-missing')?.textContent).toBe('All folders of a session are on one machine.');
    expect(posts()).toBe(0);
    expect(dialog.querySelector('button[aria-label="Remove folder 2"]')).not.toBeNull();
    r.unmount();
  });

  it('two typed paths that clean the same are one folder; a listed folder in a later row names the machine', async () => {
    const folders = [{ ref: 'fld_00000000000000c3', name: 'other', machine: 'con_2', runner: 'run_2' }];
    const svc = fakeService({ sessions: [row('s1', { folder: undefined })], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await setValue(dialog.querySelector('input[name="folder"]'), '/work/project');
    await click(dialog.querySelector('button.nd-add-folder') as HTMLButtonElement);
    await setValue(dialog.querySelector('input[name="folder-2"]'), '/work/./project/');
    expect(dialog.querySelector('.nd-dup')?.textContent).toBe('This folder is already in the list.');
    await act(async () => (dialog.querySelector('input[name="folder-2"]') as HTMLInputElement).focus());
    await click(dialog.querySelector('.nd-recent button') as HTMLButtonElement);
    await startWith(r, dialog, 'go');
    expect(workspaceBody(svc)).toEqual({
      folders: [{ folder: '/work/project' }, { folder_ref: 'fld_00000000000000c3' }],
      machine: 'con_2',
      mode: 'copy',
    });
    r.unmount();
  });

  it('one Folders label; the picks sit under the focused row only and fill it', async () => {
    const folders = ['one', 'two', 'three'].map((n, i) => ({ ref: `fld_000000000000000${i + 1}`, name: n, machine: 'con_1', runner: 'run_1' }));
    const svc = fakeService({ sessions: [row('s1', { folder: undefined })], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    const picks = () => Array.from(dialog.querySelectorAll('.nd-recent button')) as HTMLButtonElement[];
    const rows = () => Array.from(dialog.querySelectorAll('input[name^="folder"]')).map((e) => (e as HTMLInputElement).value);
    // The list follows the row with focus: it is the next sibling of that row.
    const listAfter = (name: string) => dialog.querySelector(`input[name="${name}"]`)!.closest('.nd-frow')!.nextElementSibling?.classList.contains('nd-recent');
    // One folder: the one label, and a listed folder shows by its name.
    expect(dialog.querySelector('#nd-folders-label')?.textContent).toBe('Folder');
    await click(picks()[0]);
    expect(rows()).toEqual(['one']);
    await click(dialog.querySelector('button.nd-add-folder') as HTMLButtonElement);
    await click(dialog.querySelector('button.nd-add-folder') as HTMLButtonElement);
    expect(dialog.querySelector('#nd-folders-label')?.textContent).toBe('Folders');
    expect(dialog.textContent).not.toMatch(/Folder \d/);
    // One list, under the row added last (it has focus).
    expect(dialog.querySelectorAll('.nd-recent').length).toBe(1);
    expect(listAfter('folder-3')).toBe(true);
    await click(picks()[2]);
    expect(rows()).toEqual(['one', '', 'three']);
    // Focus on row 2 moves the list there, and a pick fills row 2.
    await act(async () => (dialog.querySelector('input[name="folder-2"]') as HTMLInputElement).focus());
    expect(dialog.querySelectorAll('.nd-recent').length).toBe(1);
    expect(listAfter('folder-2')).toBe(true);
    expect(picks().filter((b) => b.classList.contains('on'))).toEqual([]);
    await click(picks()[1]);
    expect(rows()).toEqual(['one', 'two', 'three']);
    r.unmount();
  });

  it('a remove icon on every row only when there are two or more', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    const removes = () => Array.from(dialog.querySelectorAll('button.nd-remove')).map((b) => b.getAttribute('aria-label'));
    expect(removes()).toEqual([]);
    await click(dialog.querySelector('button.nd-add-folder') as HTMLButtonElement);
    expect(removes()).toEqual(['Remove folder 1', 'Remove folder 2']);
    await setValue(dialog.querySelector('input[name="folder-2"]'), '/Users/ana/y');
    // The first row can go too; the other row is left, with no icon.
    await click(dialog.querySelector('button[aria-label="Remove folder 1"]') as HTMLButtonElement);
    expect(removes()).toEqual([]);
    expect((dialog.querySelector('input[name="folder"]') as HTMLInputElement).value).toBe('/Users/ana/y');
    expect(document.activeElement).toBe(dialog.querySelector('input[name="folder"]'));
    r.unmount();
  });

  it('the picks show each folder once: one recent path in two spellings, and a recent path of a listed folder', async () => {
    const folders = [{ ref: 'fld_00000000000000a1', name: 'app' }];
    const at = (id: string, folder: string, m: number) => row(id, { folder, started: `2026-11-05T09:0${m}:00Z` });
    const sessions = [at('s1', '/Users/ana/Sites/app', 4), at('s2', '/Users/ana/x', 3), at('s3', '/Users/ana/x/', 2), at('s4', '/Users/ana/y', 1)];
    // The workspace list gives the listed folder its path: the exact path is what makes them one.
    const workspaceList = [{ workspace: 'ws_a', folder_ref: 'fld_00000000000000a1', folder: '/Users/ana/Sites/app', sandbox: true, mode: 'copy', created: '2026-11-05T09:00:00Z' }];
    const svc = fakeService({ sessions, events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders, workspaceList });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    expect(Array.from(dialog.querySelectorAll('.nd-recent button')).map((b) => b.textContent)).toEqual(['app', 'x', 'y']);
    r.unmount();
  });

  it('focus stays in the dialog when a row is added or removed', async () => {
    const svc = fakeService({ sessions: [row('s1')], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS });
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    const dialog = r.container.querySelector('.new-dialog')!;
    await click(dialog.querySelector('button.nd-add-folder') as HTMLButtonElement);
    expect(document.activeElement).toBe(dialog.querySelector('input[name="folder-2"]'));
    await click(dialog.querySelector('button[aria-label="Remove folder 2"]') as HTMLButtonElement);
    expect(document.activeElement).toBe(dialog.querySelector('input[name="folder"]'));
    r.unmount();
  });

});

describe('what the cockpit asks the service for (performance, 2026-11-28)', () => {
  // A 200-turn session opened after a restart (no text cached), then a running
  // turn whose stream makes the list be read again every 2 s for 60 s.
  it('a 200-turn session after a restart, then 60 s of a running turn', async () => {
    // The clock is the test's, not the machine's. The end poll (every
    // TURN_END_POLL_MS) reads the same URL as a turn's text, so with a real
    // clock a slow run added one read per 2 s it took and the count wandered
    // (31 to 38). Every timer is faked, so each poll and wait moves only when
    // the test advances the clock.
    vi.useFakeTimers();
    // The browser tells the chat which turns are near the screen; here the
    // test does, as a scroll would.
    const observed: { cb: IntersectionObserverCallback; els: Element[] }[] = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        els: Element[] = [];
        constructor(public cb: IntersectionObserverCallback) {
          observed.push(this);
        }
        observe(el: Element) {
          this.els.push(el);
        }
        disconnect() {}
      }
    );
    const events: CockpitEvent[] = [];
    for (let n = 1; n <= 200; n++) events.push(...oneTurn('s1', `message ${n}`, n));
    const svc = fakeService({ sessions: [row('s1', { turns: 200, resumable: true })], events: { s1: events } });
    const r = await mount(svc);
    await settle();
    const lists = () => svc.reqs.filter((q) => q.method === 'GET' && q.path === '/api/v0/turns' && (q.query ?? '').includes('session=s1')).length;
    const texts = () => svc.reqs.filter((q) => q.method === 'GET' && /^\/api\/v0\/turns\/[^/]+$/.test(q.path)).length;
    // Opened: both pages of the list once, and the text of the newest 20 turns.
    expect({ lists: lists(), texts: texts() }).toEqual(CALLS.open);
    const bubbles = () => [...r.container.querySelectorAll('#convo .tb')].map((t) => t.querySelector('.m-user .bubble')?.textContent ?? '');
    expect(bubbles().length).toBe(200);
    expect(bubbles().slice(-20)).toEqual(Array.from({ length: 20 }, (_, i) => `message ${181 + i}`));
    // Scrolled to the top: the first turns come near the screen, and their text is read.
    const io = observed[observed.length - 1];
    await act(async () => {
      io.cb(io.els.slice(0, 3).map((target) => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry), io as never);
      await vi.advanceTimersByTimeAsync(NEAR_BATCH_MS);
    });
    await settle();
    expect(bubbles().slice(0, 3)).toEqual(['message 1', 'message 2', 'message 3']);
    expect(texts()).toBe(CALLS.open.texts + 3);
    const before = lists();
    // The two kinds of read that share one URL, counted apart: a turn's text
    // (the chat reading the running turn's growing reply) and the end poll
    // (asking whether the running turn has ended).
    const textReads = vi.spyOn(LiveDataSource.prototype, 'getTurnText');
    const endPolls = vi.spyOn(LiveDataSource.prototype, 'queuedTurn');
    try {
      // 60 s of a running turn: one stream event every 2 s, each re-reading the
      // list, and the end poll ticking once in each 2 s.
      const tick = async () => {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(TURN_END_POLL_MS);
        });
        await settle();
      };
      await svc.push(ev({ session: 's1', kind: 'turn.started', turn: 'T201-s1', exchange: 'x201', text: 'message 201' }));
      await tick();
      for (let i = 0; i < 29; i++) {
        await svc.push(ev({ session: 's1', kind: i % 2 ? 'model.responded' : 'model.requested', turn: 'T201-s1', exchange: 'x201', status: 200, text: 'ok' }));
        await tick();
      }
      await settle();
      expect({ lists: lists() - before, texts: textReads.mock.calls.length, endPolls: endPolls.mock.calls.length }).toEqual(CALLS.poll);
      expect(r.container.querySelector('#convo')!.textContent).toContain('message 201');
    } finally {
      textReads.mockRestore();
      endPolls.mockRestore();
    }
    r.unmount();
  }, 30_000);
});

// What the counting test above measured. Before (0.6.7): opening read 2 list
// pages and 200 texts; 60 s of a running turn read 90 list pages and 32 texts.
// Now, for those 60 s: one list read and one text read of the running turn per
// stream event (30 events), and one end-poll read per 2 s tick (30 ticks). The
// 32 this once pinned was those 30 plus the end-poll ticks that a real clock
// happened to fit into a run of that length; it is not a count of text reads.
const CALLS = { open: { lists: 2, texts: 20 }, poll: { lists: 30, texts: 30, endPolls: 30 } };

describe('The folder picker: recent folders first, the rest on demand', () => {
  const R3A = 'fld_000000000000a3a3';
  const R3B = 'fld_000000000000b3b3';
  const COPY = 'fld_000000000000c0c0';
  // 22 ordinary listed folders, two called r3 (told apart only by their
  // paths, which the workspaces know), and one that is AgentBus's own copy.
  const listed = [
    ...Array.from({ length: 22 }, (_, i) => ({ ref: `fld_0000000000000${String(i).padStart(3, '0')}`, name: `proj${String(i + 1).padStart(2, '0')}` })),
    { ref: R3A, name: 'r3' },
    { ref: R3B, name: 'r3' },
    { ref: COPY, name: '149' },
  ];
  const workspaceList = [
    { workspace: 'ws_1', folder_ref: R3A, folder: '/Users/ana/career/r3', sandbox: true, mode: 'copy', created: '2026-11-05T09:00:00Z' },
    { workspace: 'ws_2', folder_ref: R3B, folder: '/Users/ana/Sites/r3', sandbox: true, mode: 'copy', created: '2026-11-05T09:00:00Z' },
    { workspace: 'ws_3', folder_ref: COPY, folder: '/Users/ana/agentbus-copies/ws_ab12cd/149', sandbox: true, mode: 'copy', created: '2026-11-05T09:00:00Z' },
  ];
  const sessions = [
    row('s1', { folder: '/Users/ana/notes', started: '2026-11-05T09:01:00Z' }),
    row('s2', { folder: '/Users/ana/Sites/r3', started: '2026-11-05T09:03:00Z' }),
    // A session that ran in one of AgentBus's own copies: never a recent folder.
    row('s3', { folder: '/Users/ana/.local/share/agentbus/sessions/ws_ff00aa11/app', started: '2026-11-05T09:04:00Z' }),
  ];
  async function openDialog(svc: ReturnType<typeof fakeService>) {
    const r = await mount(svc);
    await click(r.container.querySelector('#sessions button.new-session'));
    await settle();
    return { r, dialog: r.container.querySelector('.new-dialog')! };
  }
  const open = async () => {
    const svc = fakeService({ sessions, events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders: listed, workspaceList });
    const { r, dialog } = await openDialog(svc);
    await settle();
    return { svc, r, dialog };
  };
  const buttons = (d: Element) => Array.from(d.querySelectorAll('.nd-recent button')) as HTMLButtonElement[];

  it('shows the recent folders only, newest first, with no fold; the rest is found by typing', async () => {
    const { r, dialog } = await open();
    expect(buttons(dialog).map((b) => b.textContent)).toEqual(['Sites/r3', 'notes']);
    expect(buttons(dialog).map((b) => b.getAttribute('title'))).toEqual(['/Users/ana/Sites/r3', '/Users/ana/notes']);
    expect(dialog.querySelector('.nd-all')).toBeNull();
    expect(dialog.textContent).not.toContain('All folders (');
    // 25 folders are listed; only the 2 recent ones show, and typing finds another.
    await setValue(dialog.querySelector('input[name="folder"]'), 'proj17');
    expect(buttons(dialog).map((b) => b.textContent)).toEqual(['proj17']);
    r.unmount();
  });

  it('two folders with the same last part show enough of the path to differ, with the whole path on hover', async () => {
    const { svc, r, dialog } = await open();
    await setValue(dialog.querySelector('input[name="folder"]'), 'r3');
    const r3 = buttons(dialog).filter((b) => /r3$/.test(b.textContent ?? ''));
    expect(r3.map((b) => b.textContent).sort()).toEqual(['Sites/r3', 'career/r3']);
    expect(r3.map((b) => b.getAttribute('title')).sort()).toEqual(['/Users/ana/Sites/r3', '/Users/ana/career/r3']);
    // The label is the same with the fold shut: it does not change as it opens.
    // Each goes by its own reference.
    await click(r3.find((b) => b.textContent === 'career/r3'));
    await startWith(r, dialog, 'go');
    expect(workspaceBody(svc)).toEqual({ folder_ref: R3A, mode: 'copy' });
    r.unmount();
  });

  it('typing shows every listed folder that matches, recent or not; nothing matching leaves the recent ones', async () => {
    const { r, dialog } = await open();
    const input = dialog.querySelector('input[name="folder"]');
    await setValue(input, 'r3');
    expect(buttons(dialog).map((b) => b.textContent)).toEqual(['Sites/r3', 'career/r3']);
    // A folder that is not recent, found by a part of its name.
    await setValue(input, 'proj17');
    expect(buttons(dialog).map((b) => b.textContent)).toEqual(['proj17']);
    // The path matches too.
    await setValue(input, 'career');
    expect(buttons(dialog).map((b) => b.textContent)).toEqual(['career/r3']);
    // Nothing matches: the recent folders, as before.
    await setValue(input, '/somewhere/new');
    expect(buttons(dialog).map((b) => b.textContent)).toEqual(['Sites/r3', 'notes']);
    r.unmount();
  });

  it('never lists AgentBus’s own copies: not as a recent folder, or when typing', async () => {
    const { r, dialog } = await open();
    const everything = () => [dialog.textContent ?? '', ...buttons(dialog).map((b) => b.getAttribute('title') ?? '')].join(' ');
    expect(everything()).not.toMatch(/ws_/);
    expect(everything()).not.toMatch(/149|agentbus-copies|\/sessions\//);
    expect(buttons(dialog).some((b) => b.textContent === 'app')).toBe(false);
    const input = dialog.querySelector('input[name="folder"]');
    await setValue(input, '149');
    expect(everything()).not.toMatch(/ws_|agentbus-copies/);
    await setValue(input, 'ws_');
    expect(everything()).not.toMatch(/\/ws_|agentbus-copies|\/sessions\//);
    r.unmount();
  });

  it('with no recent folder, the newest 10 listed ones lead; typing finds the rest', async () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ ref: `fld_00000000000000${String(i).padStart(2, '0')}`, name: `p${i}` }));
    const svc = fakeService({ sessions: [row('s1', { folder: undefined })], events: { s1: oneTurn('s1', 'hi') }, agents: AGENTS, folders: many });
    const { r, dialog } = await openDialog(svc);
    expect(buttons(dialog).map((b) => b.textContent)).toEqual(many.slice(0, 10).map((f) => f.name));
    expect(dialog.querySelector('.nd-all')).toBeNull();
    await setValue(dialog.querySelector('input[name="folder"]'), 'p13');
    expect(buttons(dialog).map((b) => b.textContent)).toEqual(['p13']);
    r.unmount();
  });

  it('a recent path is never swapped for a listed folder of the same name: no path is known for it', async () => {
    // No workspace list: the listed /other/app has no known path. The recent
    // /work/app stays its own path; the listed one stays its own choice.
    const svc = fakeService({
      sessions: [row('s1', { folder: '/Users/ana/work/app', started: '2026-11-05T09:01:00Z' })],
      events: { s1: oneTurn('s1', 'hi') },
      agents: AGENTS,
      folders: [{ ref: 'fld_00000000000000a1', name: 'app' }],
    });
    const { r, dialog } = await openDialog(svc);
    const lead = buttons(dialog);
    expect(lead.map((b) => b.getAttribute('title'))).toEqual(['/Users/ana/work/app']);
    // The listed `app` is found by typing, as its own choice.
    await setValue(dialog.querySelector('input[name="folder"]'), 'app');
    expect(buttons(dialog).map((b) => b.getAttribute('title'))).toEqual(['/Users/ana/work/app', 'fld_00000000000000a1']);
    await click(lead[0]);
    await startWith(r, dialog, 'go');
    // Started in the path picked, not in the folder the name shares.
    expect(workspaceBody(svc)).toEqual({ folder: '/Users/ana/work/app', mode: 'copy' });
    r.unmount();
  });

  it('picking a folder found by typing, under the fold, leaves the focus in the field', async () => {
    const { r, dialog } = await open();
    const input = dialog.querySelector('input[name="folder"]') as HTMLInputElement;
    await act(async () => input.focus());
    await setValue(input, 'proj17');
    const found = buttons(dialog);
    expect(found.map((b) => b.textContent)).toEqual(['proj17']);
    // The button has the focus, as after a Tab, and goes when the pick is made.
    await act(async () => found[0].focus());
    await click(found[0]);
    expect(dialog.contains(found[0])).toBe(false);
    expect(document.activeElement).toBe(input);
    r.unmount();
  });

  it('a path that is one of AgentBus’s own copies is told from an ordinary one', () => {
    expect(isAgentBusCopy('/Users/ana/.local/share/agentbus/sessions/ws_ab12/app')).toBe(true);
    expect(isAgentBusCopy('/Users/ana/agentbus-copies/ws_ab12')).toBe(true);
    expect(isAgentBusCopy('/home/ana/.agentbus/sessions/ws_ab12/149')).toBe(true);
    expect(isAgentBusCopy('/Users/ana/Library/Application Support/agentbus/sessions/ws_ab12')).toBe(true);
    expect(isAgentBusCopy('/Users/ana/Sites/agentbus-framework')).toBe(false);
    // An ordinary project that happens to hold agentbus or ws_ in its path.
    expect(isAgentBusCopy('/Users/ana/Sites/agentbus-framework/ws_notes')).toBe(false);
    expect(isAgentBusCopy('/Users/ana/agentbus/ws_notes')).toBe(false);
    expect(isAgentBusCopy('/Users/ana/agentbus/sessions/notes/ws_x')).toBe(false);
    expect(isAgentBusCopy('/Users/ana/Sites/ws_notes')).toBe(false);
    // A data folder moved with AGENTBUS_HOME and named anything: its copies are
    // still told, by the workspace id the folder is named by.
    expect(isAgentBusCopy('/Users/ana/demo-data/runs/ws_62cdf54fda6298fa')).toBe(true);
    expect(isAgentBusCopy('/srv/abus-home/sessions/ws_0123456789abcdef/app')).toBe(true);
    expect(isAgentBusCopy('/Users/ana/Sites/ws_0123456789abcdeX')).toBe(false);
    expect(isAgentBusCopy('/Users/ana/agentbus/sessions/ws')).toBe(false);
  });
});
