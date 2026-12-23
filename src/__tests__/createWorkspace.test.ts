// POST /api/v0/workspaces (and POST /api/v0/sessions) with a typed folder:
// the service answers 202 with a folder.check machine action, its id in id
// and the workspace it makes in result.workspace. The cockpit reads GET
// /api/v0/machine-actions/{id} while it is queued. Refused throws its
// reason; done sends the same POST, with the same idempotency_key, once more.
// The workspace does not exist before the check is done, so no session is
// ever asked for before it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveDataSource } from '../data/LiveDataSource';
import { flush, testSignal, waitFor } from './helpers';

const BASE = 'http://cockpit.test';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const CHECKING = { id: 'job_00000000000000a1', kind: 'folder.check', machine: 'con_1', state: 'queued', result: { workspace: 'ws_1' } };
const action = (state: string, extra: Record<string, unknown> = {}) => ({ ...CHECKING, state, ...extra });
const DONE = action('done', { result: { folder_refs: ['fld_1'], workspace: 'ws_1' } });

// A fake service: workspace POSTs and action reads answer from their lists in
// turn (the last one repeats); sessions and turns answer as made.
function service(answers: Array<() => Response>, reads: Array<() => Response> = [() => json(DONE)], sessions?: Array<() => Response>) {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  let i = 0;
  let j = 0;
  let k = 0;
  const fn = vi.fn(async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ method, path, body });
    if (path === '/api/v0/workspaces') return answers[Math.min(i++, answers.length - 1)]();
    if (path.startsWith('/api/v0/machine-actions/') && method === 'GET') return reads[Math.min(j++, reads.length - 1)]();
    if (path === '/api/v0/sessions') {
      if (sessions) return sessions[Math.min(k++, sessions.length - 1)]();
      return json({ session: 's_new', workspace: body.workspace }, 201);
    }
    if (path === '/api/v0/turns') return json({ session: 's_new', turn: 'T1', state: 'queued' }, 202);
    return json({ error: 'not here' }, 404);
  });
  vi.stubGlobal('fetch', fn);
  return calls;
}

const POLL = 5;
const LIMIT = 200;
const source = () => new LiveDataSource({ baseUrl: BASE, token: 't', folderCheckPollMs: POLL, folderCheckTimeoutMs: LIMIT });
const posts = (calls: ReturnType<typeof service>, path: string) => calls.filter((c) => c.method === 'POST' && c.path === path);
const reads = (calls: ReturnType<typeof service>) => calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/v0/machine-actions/'));

// The clock is the test's, so the check's time limit passes only when the
// test moves it, however slow the machine is.
beforeEach(() => vi.useFakeTimers({ now: 0 }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// The call's own result, with the clock moved to its next poll each time it
// waits on one. While it waits on an answer the clock stands still.
async function polled<T>(call: Promise<T>): Promise<T> {
  let ended = false;
  const end = () => {
    ended = true;
  };
  call.then(end, end);
  await waitFor(() => ended, 'the call to end', testSignal(), async (signal) => {
    await flush();
    if (!signal?.aborted && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
  });
  return call;
}

describe('createWorkspace and the folder check', () => {
  it('202 reads the machine action until done, then the same POST once more gives the workspace', async () => {
    const calls = service(
      [() => json(CHECKING, 202), () => json({ workspace: 'ws_1', mode: 'copy' }, 201)],
      [() => json(CHECKING), () => json(DONE)]
    );
    let checking = 0;
    const src = source();
    const ws = await polled(src.createWorkspace({ agent: 'a', folder: '/Users/ana/x', onChecking: () => checking++ }));
    expect(ws).toBe('ws_1');
    expect(checking).toBe(1);
    // The action is read by its id, while queued and once done; the POST is
    // not sent again while it is queued.
    expect(reads(calls).map((c) => c.path)).toEqual([
      '/api/v0/machine-actions/job_00000000000000a1',
      '/api/v0/machine-actions/job_00000000000000a1',
    ]);
    const wsPosts = posts(calls, '/api/v0/workspaces');
    expect(wsPosts).toHaveLength(2);
    // The session is made only from the workspace, when the first message is sent.
    const started = await src.startInWorkspace(ws, { agent: 'a', prompt: 'go' });
    expect(started.turn).toBe('T1');
    const firstSession = calls.findIndex((c) => c.path === '/api/v0/sessions');
    expect(firstSession).toBeGreaterThan(calls.lastIndexOf(wsPosts[1]));
    expect(posts(calls, '/api/v0/sessions')[0].body.workspace).toBe('ws_1');
  });

  it("a 201 with no workspace field falls back to the action's result.workspace", async () => {
    service([() => json(CHECKING, 202), () => json({ id: 'ws_1', mode: 'copy' }, 201)]);
    expect(await polled(source().createWorkspace({ agent: 'a', folder: '/a' }))).toBe('ws_1');
  });

  it('a refused action throws its reason; the POST is not sent again, and no session is made', async () => {
    const calls = service(
      [() => json(CHECKING, 202), () => json({ error: 'should not be sent' }, 500)],
      [() => json(action('refused', { refused: 'the folder does not exist on that machine', result: undefined }))]
    );
    await expect(polled(source().createWorkspace({ agent: 'a', folder: '/nope' }))).rejects.toThrow('the folder does not exist on that machine');
    expect(posts(calls, '/api/v0/workspaces')).toHaveLength(1);
    expect(posts(calls, '/api/v0/sessions')).toHaveLength(0);
  });

  it('a 202 that names no machine action (the old job shape) is an error, not a wait', async () => {
    const calls = service([() => json({ job: 'fj_1', machine: 'con_1', state: 'checking', workspace: 'ws_1' }, 202)]);
    await expect(polled(source().createWorkspace({ agent: 'a', folder: '/a' }))).rejects.toThrow('the service named no machine action');
    expect(posts(calls, '/api/v0/workspaces')).toHaveLength(1);
    expect(reads(calls)).toHaveLength(0);
  });

  it('the action read failing throws the service words', async () => {
    service([() => json(CHECKING, 202)], [() => json({ error: 'no machine action by that id' }, 404)]);
    await expect(polled(source().createWorkspace({ agent: 'a', folder: '/a' }))).rejects.toThrow('no machine action by that id');
  });

  it('every POST of one call carries the same idempotency_key and body, made when the request has none', async () => {
    const calls = service([() => json(CHECKING, 202), () => json({ workspace: 'ws_1' }, 201)]);
    await polled(source().createWorkspace({ agent: 'a', folders: [{ folder: '/a' }, { folder_ref: 'fld_1' }], machine: 'con_1' }));
    const keys = posts(calls, '/api/v0/workspaces').map((c) => c.body.idempotency_key);
    expect(keys).toHaveLength(2);
    expect(typeof keys[0]).toBe('string');
    expect((keys[0] as string).length).toBeGreaterThan(8);
    expect(new Set(keys).size).toBe(1);
    const bodies = posts(calls, '/api/v0/workspaces').map((c) => JSON.stringify(c.body));
    expect(new Set(bodies).size).toBe(1);
  });

  it("uses the request's own key when it has one", async () => {
    const calls = service([() => json(CHECKING, 202), () => json({ workspace: 'ws_1' }, 201)]);
    await polled(source().createWorkspace({ agent: 'a', folder: '/a', idempotency_key: 'k1' }));
    expect(posts(calls, '/api/v0/workspaces').map((c) => c.body.idempotency_key)).toEqual(['k1', 'k1']);
  });

  it('a folder_ref body that gets 201 at once behaves as before, with one POST and no action read', async () => {
    const calls = service([() => json({ workspace: 'ws_9' }, 201)]);
    let checking = 0;
    const id = await polled(source().createWorkspace({ agent: 'a', folder_ref: 'fld_1', machine: 'con_1', onChecking: () => checking++ }));
    expect(id).toBe('ws_9');
    expect(checking).toBe(0);
    const ws = posts(calls, '/api/v0/workspaces');
    expect(ws).toHaveLength(1);
    expect(ws[0].body).toEqual({ folder_ref: 'fld_1', machine: 'con_1', mode: 'copy' });
    expect(reads(calls)).toHaveLength(0);
  });

  it('an action that stays queued stops with its own words after the time limit', async () => {
    const calls = service([() => json(CHECKING, 202)], [() => json(CHECKING)]);
    await expect(polled(source().createWorkspace({ agent: 'a', folder: '/slow' }))).rejects.toThrow(
      'the machine did not check the folder in time; send it again'
    );
    // Read at every poll up to the limit, and not past it.
    expect(Date.now()).toBe(LIMIT);
    expect(reads(calls)).toHaveLength(LIMIT / POLL);
    expect(posts(calls, '/api/v0/workspaces')).toHaveLength(1);
    expect(posts(calls, '/api/v0/sessions')).toHaveLength(0);
  });

  it('503 and other refusals throw the service words with the status, as before', async () => {
    service([() => json({ error: 'machine con_1 is offline' }, 503)]);
    await expect(polled(source().createWorkspace({ agent: 'a', folder: '/a', machine: 'con_1' }))).rejects.toMatchObject({
      message: 'machine con_1 is offline',
      status: 503,
    });
  });
});

describe('startSession and the folder check', () => {
  it('a typed folder on POST /sessions waits on the machine action, then the same POST gives the session', async () => {
    const SESSION_CHECK = { id: 'job_00000000000000b2', kind: 'folder.check', machine: 'con_1', state: 'queued' };
    const calls = service(
      [() => json({ error: 'not used' }, 500)],
      [() => json(SESSION_CHECK), () => json({ ...SESSION_CHECK, state: 'done', result: { folder_ref: 'fld_7' } })],
      [() => json(SESSION_CHECK, 202), () => json({ session: 's_new' }, 201)]
    );
    let checking = 0;
    const started = await polled(source().startSession({ agent: 'a', prompt: 'go', folder: '/Users/ana/x', onChecking: () => checking++ }));
    expect(started.turn).toBe('T1');
    expect(checking).toBe(1);
    expect(reads(calls).map((c) => c.path)).toEqual([
      '/api/v0/machine-actions/job_00000000000000b2',
      '/api/v0/machine-actions/job_00000000000000b2',
    ]);
    const sPosts = posts(calls, '/api/v0/sessions');
    expect(sPosts).toHaveLength(2);
    expect(sPosts[0].body.idempotency_key).toBe(sPosts[1].body.idempotency_key);
    expect(posts(calls, '/api/v0/turns')[0].body.session).toBe('s_new');
  });

  it('a refused session check throws its reason, and no turn is sent', async () => {
    const calls = service(
      [() => json({ error: 'not used' }, 500)],
      [() => json({ id: 'job_1', kind: 'folder.check', state: 'refused', refused: 'that folder is not on this machine' })],
      [() => json({ id: 'job_1', kind: 'folder.check', state: 'queued' }, 202)]
    );
    await expect(polled(source().startSession({ agent: 'a', prompt: 'go', folder: '/x' }))).rejects.toThrow('that folder is not on this machine');
    expect(posts(calls, '/api/v0/turns')).toHaveLength(0);
  });
});
