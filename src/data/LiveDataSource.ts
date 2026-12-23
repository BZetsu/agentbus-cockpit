import { readOutcome, WorkspaceOutcome } from './outcome';
import { messageOf, MessageState, sentOf, STEER_API, takesSteer } from './steer';
import { tellsLists } from './listEvents';
import { sessionAgentBody, takesSessionAgent } from './sessionAgent';
import { AgentCreate, AgentPackage, packageOf, packagesOf, PackageSummary } from './packages';
import { opensOwnWorkspace, sessionStartBody } from './sessionStart';
import {
  QueuedTurn,
  ConnectView,
  SecretStatus,
  SubscriptionList,
  SubscriptionState,
  CallContext,
  CockpitEvent,
  DataSource,
  SessionEventsOptions,
  AgentFields,
  Harness,
  ModelList,
  ModelOption,
  SavedAgent,
  RunRequest,
  SessionSetup,
  RunnerInfo,
  RunnersRead,
  VersionInfo,
  HeldApproval,
  ApprovalGone,
  ApprovalDecision,
  SessionList,
  SessionSummary,
  ShellRun,
  Started,
  ApplyPreview,
  ApplyState,
  DiscardState,
  UpdateState,
  WorkspaceInfo,
  WorkspaceRow,
  CloseState,
  Turn,
  TurnDiff,
  TurnChangesPage,
  TurnContext,
  SessionContext,
  TurnDetail,
  TurnList,
  AppSummary,
  AppDef,
  TurnText,
} from '../types';
import { FolderInfo } from './folders';
import { BrowseHttp, FolderListing, listFolder, makeFolder } from './folderBrowse';
import { Compaction, Policy, SettingsInfo, Versioned } from './settings';
import { COMMAND_KINDS, shellRun } from './shell';
import { ApiTurn } from './jobs';
import { extractCleanPrompt, turnDetail, turnOrigin } from './turns';
import { stateWordOf, turnOver, turnState, withTurnState } from './turnState';
import { statusError } from './turnNotReady';

export interface LiveDataSourceConfig {
  baseUrl?: string; // defaults to http://127.0.0.1:8787
  token?: string;
  retryBaseMs?: number; // first reconnect wait, doubled each failure; default 1000
  retryMaxMs?: number; // longest reconnect wait; default 30000
  // How long to wait for stream headers or for the next bytes of an open
  // stream. The service sends a ping every 15 seconds; default 45000.
  idleMs?: number;
  // A typed folder's check (POST /api/v0/workspaces or /sessions answered
  // 202 with a machine action), and Browse: how often the action is read
  // again, and how long before the cockpit gives up. Defaults 500 and 30000.
  folderCheckPollMs?: number;
  folderCheckTimeoutMs?: number;
}

// A folder.check machine action, as a typed folder's 202 and GET
// /api/v0/machine-actions/{id} give it. result.workspace names the workspace
// a POST /api/v0/workspaces check makes, from the start.
interface CheckAction {
  id: string;
  state?: string;
  refused?: string;
  result?: { workspace?: string; folder_ref?: string; folder_refs?: string[] };
}

interface Snapshot {
  store: string;
  seq: number;
  sessions: SessionSummary[];
}

// The service's words for why a turn failed: a string, or an object with a
// message. Anything else, or only spaces, is no words.
export function turnError(v: unknown): string | undefined {
  const msg = typeof v === 'string' ? v : (v as { message?: unknown } | null)?.message;
  return typeof msg === 'string' && msg.trim() !== '' ? msg.trim() : undefined;
}

// A session's closed field: true, or the time it was closed.
export function isClosed(v: unknown): boolean {
  return v === true || (typeof v === 'string' && v !== '');
}

// A listed turn as the screens read it. n is its place, oldest first; the
// turn's own number is used when the service gives it.
// How many turns one read of a session's turns asks for: opening a session
// reads this many, and each scroll to the top of what is shown, this many more.
export const TURN_PAGE = 50;

// One page of GET /api/v0/turns.
interface TurnPage {
  store: string;
  seq: number;
  turns?: ApiTurn[];
  next_before?: number | null;
}

// The rows of a session's turns read so far, newest first, with the newest
// page's cursor, and the before of the next older page (null: none is left).
interface KeptTurns {
  store: string;
  seq: number;
  rows: ApiTurn[];
  next: number | null;
}

// A page's rows without the turns still submitted, each state under its A2A
// name.
function started(rows: ApiTurn[] | undefined): ApiTurn[] {
  return (rows ?? []).map(withTurnState).filter((t) => t.state !== 'submitted');
}

function turnRow(t: ApiTurn, n: number): Turn {
  const startMs = new Date(t.started ?? '').getTime();
  const endMs = t.ended ? new Date(t.ended).getTime() : NaN;
  return {
    id: t.id,
    turnNumber: typeof t.number === 'number' && t.number > 0 ? t.number : n,
    sessionId: t.session,
    startedAt: t.started ?? '',
    endedAt: t.ended,
    durationMs: isNaN(endMs - startMs) ? undefined : Math.max(0, endMs - startMs),
    // The list carries facts only. The whole prompt and reply come from the
    // single turn (getTurnText), loaded for each turn the cockpit shows.
    prompt: '',
    reply: undefined,
    model: t.model || undefined,
    modelCalls: typeof t.model_calls === 'number' ? t.model_calls : undefined,
    agent: t.agent || undefined,
    agentId: t.agent_id || undefined,
    key: t.idempotency_key || undefined,
    folder: t.folder || undefined,
    folderRef: t.folder_ref || undefined,
    origin: turnOrigin(t.origin),
    retry: t.origin?.kind === 'retry' || undefined,
    state: t.state,
    error: turnError((t as { error?: unknown }).error),
    exitCode: typeof t.exit_code === 'number' ? t.exit_code : undefined,
    outputBytes: typeof t.output_bytes === 'number' ? t.output_bytes : undefined,
    stopped: t.stopped === true || t.state === 'canceled' || undefined,
    discarded: t.discarded === true || undefined,
    outcome: t.outcome,
    usage: t.usage ?? null,
    costUsd: typeof t.cost_usd === 'number' ? t.cost_usd : null,
    costComplete: t.cost_complete !== false,
    startedSeq: t.started_seq,
  };
}

// A connect as the API answers it, its output always a list.
export function connectView(data: Partial<ConnectView>): ConnectView {
  return {
    harness: data.harness ?? '',
    state: data.state ?? 'failed',
    output: Array.isArray(data.output) ? data.output : [],
    code: data.code,
    paste: data.paste === true,
    rejected: data.rejected === true,
    cancelled: data.cancelled === true,
    error: data.error,
  };
}

// How often a folder the machine is still checking is asked about again.
export const FOLDER_CHECK_POLL_MS = 500;

// Uses the client API, as its OpenAPI description (/api/v0/openapi.json) says.
export class LiveDataSource implements DataSource {
  private baseUrl: string;
  private token?: string;
  private retryBaseMs: number;
  private retryMaxMs: number;
  private idleMs: number;
  private folderCheckPollMs: number;
  private folderCheckTimeoutMs: number;
  // The session-list read in flight, and the one read queued after it.
  private listRunning: Promise<Snapshot> | null = null;
  private listNext: Promise<Snapshot> | null = null;

  constructor(config: LiveDataSourceConfig = {}) {
    this.baseUrl = config.baseUrl || 'http://127.0.0.1:8787';
    this.token = config.token;
    this.retryBaseMs = config.retryBaseMs ?? 1000;
    this.retryMaxMs = config.retryMaxMs ?? 30000;
    this.idleMs = config.idleMs ?? 45000;
    this.folderCheckPollMs = config.folderCheckPollMs ?? FOLDER_CHECK_POLL_MS;
    this.folderCheckTimeoutMs = config.folderCheckTimeoutMs ?? 30000;
  }

  private headers(accept = 'application/json'): Record<string, string> {
    const headers: Record<string, string> = { Accept: accept };
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
    return headers;
  }

  // GET /api/v0/sessions: the sessions and the store and seq they were taken at.
  // GET /api/v0/sessions: every session, newest activity first, a page at a
  // time, as GET /turns does. Later pages pass the first page's store and seq
  // (after) to pin the snapshot and before = the previous page's next_before,
  // so a session that gains activity meanwhile keeps its place and none is
  // skipped. A page from another store means the store changed mid-read: read
  // the list again once.
  private async snapshot(): Promise<Snapshot> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const sessions: SessionSummary[] = [];
      let first: { store: string; seq: number } | null = null;
      let before: number | null = null;
      let restart = false;
      for (;;) {
        const params = new URLSearchParams();
        // Fetch archived sessions too; the screen hides them by default and a
        // "Show archived" toggle reveals them, filtering by the archived flag.
        params.set('archived', 'true');
        if (first !== null) {
          params.set('store', first.store);
          params.set('after', String(first.seq));
        }
        if (before !== null) params.set('before', String(before));
        const q = params.toString();
        const res = await fetch(`${this.baseUrl}/api/v0/sessions${q ? `?${q}` : ''}`, { headers: this.headers() });
        // The pinned store changed: the service answers 409, so read again from
        // the new store's first page rather than failing the whole read.
        if (res.status === 409 && first !== null) {
          restart = true;
          break;
        }
        if (!res.ok) throw new Error(`Failed to fetch sessions: ${res.status} ${res.statusText}`);
        const data = await res.json();
        if (first === null) first = { store: data.store, seq: data.seq };
        else if (data.store !== first.store) {
          restart = true;
          break;
        }
        for (const s of (data.sessions || []) as SessionSummary[]) {
          sessions.push({
            ...s,
            title: s.title || s.id,
            archived: isClosed((s as { archived?: unknown }).archived) || undefined,
            // The latest turn's state, for display only, under its A2A name.
            state: turnState(s.state),
          });
        }
        if (data.next_before === null || data.next_before === undefined) break;
        before = data.next_before;
      }
      if (restart) continue;
      return { store: first!.store, seq: first!.seq, sessions };
    }
    throw new Error('Store changed while reading the sessions; try again');
  }

  // readList is every session-list read: a list begun at or after the call.
  // One read is in flight at a time. A call while one runs waits for the
  // read queued after it, and every later call joins that same queued read.
  // So triggers never pile up faster than reads finish: a busy stream costs
  // at most one read running and one waiting. The queued read starts once
  // the running one ends, whether it worked or failed.
  private readList(): Promise<Snapshot> {
    if (!this.listRunning) {
      const run = this.snapshot();
      this.listRunning = run;
      const clear = () => {
        if (this.listRunning === run) this.listRunning = null;
      };
      run.then(clear, clear);
      return run;
    }
    if (!this.listNext) {
      const next = this.listRunning
        .catch(() => undefined)
        .then(() => {
          this.listNext = null;
          return this.readList();
        });
      this.listNext = next;
    }
    return this.listNext;
  }

  // The list with the store and seq it was computed at, so the screen can
  // order it against the stream.
  async getSessionList(): Promise<SessionList> {
    return this.readList();
  }

  async getSessions(): Promise<SessionSummary[]> {
    return (await this.readList()).sessions;
  }

  // GET /api/v0/turns?session=<id>: one session's turns, newest first, a page
  // at a time. The first page starts with the turns still queued: they are
  // left out here, since the conversation shows a queued message as its own
  // pending copy until its turn starts.
  //
  // Opening a session reads its newest page only (TURN_PAGE turns), so a long
  // session opens as fast as a short one. getOlderTurns reads one older page
  // at a time (before = the last page's next_before), as the person scrolls
  // up. Every row read is kept per session. A read after that asks for the
  // newest page only: every running or new turn is on it, and a turn that
  // left it had ended long before. The kept rows fill in the rest; a row on
  // the newest page replaces its kept copy. The list's cursor is the newest
  // page's.
  //
  // The kept rows are dropped, and the list starts over from the newest page,
  // when that page does not reach them (more than a page of turns started
  // since) or comes from another store. A service whose rows carry no number
  // is read whole, every page, as before paging: the cockpit could not
  // number a part of the list.
  private kept = new Map<string, KeptTurns>();

  private async turnPage(sessionId: string, before: number | null): Promise<TurnPage> {
    const params = new URLSearchParams({ session: sessionId, limit: String(TURN_PAGE) });
    if (before !== null) params.set('before', String(before));
    const res = await fetch(`${this.baseUrl}/api/v0/turns?${params}`, { headers: this.headers() });
    if (!res.ok) throw new Error(`Failed to fetch turns: ${await apiError(res)}`);
    return res.json() as Promise<TurnPage>;
  }

  private turnList(sessionId: string, k: KeptTurns): TurnList {
    this.kept.set(sessionId, k);
    const rows = [...k.rows].reverse().map((t, i) => turnRow(t, i + 1));
    return { store: k.store, seq: k.seq, turns: rows, older: k.next !== null };
  }

  async getTurns(sessionId: string): Promise<TurnList> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const first = await this.turnPage(sessionId, null);
      // Two reads can be in flight at once. One that answers after a newer
      // one of the same store is older than what is kept: what is kept stands.
      const held = this.kept.get(sessionId);
      if (held && held.store === first.store && held.seq > first.seq) return this.turnList(sessionId, held);
      const rows = started(first.turns);
      let next = first.next_before ?? null;
      const base = { store: first.store, seq: first.seq };
      // A newest page of queued turns only: read on until a turn that started,
      // so the running turn is in the list.
      let restart = false;
      while (rows.length === 0 && next !== null) {
        const data = await this.turnPage(sessionId, next);
        if (data.store !== first.store) {
          restart = true;
          break;
        }
        rows.push(...started(data.turns));
        next = data.next_before ?? null;
      }
      if (restart) {
        this.kept.delete(sessionId);
        continue;
      }
      if (next === null) return this.turnList(sessionId, { ...base, rows, next: null });
      const kept = this.kept.get(sessionId);
      const onFirst = new Set(rows.map((t) => t.id));
      if (kept && kept.store === first.store && kept.rows.some((t) => onFirst.has(t.id))) {
        return this.turnList(sessionId, { ...base, rows: [...rows, ...kept.rows.filter((t) => !onFirst.has(t.id))], next: kept.next });
      }
      if (rows.every((t) => typeof t.number === 'number' && t.number > 0)) return this.turnList(sessionId, { ...base, rows, next });
      // No numbers: read every page, so the turns can be counted.
      let before: number | null = next;
      while (before !== null) {
        const data = await this.turnPage(sessionId, before);
        if (data.store !== first.store) {
          restart = true;
          break;
        }
        rows.push(...started(data.turns));
        before = data.next_before ?? null;
      }
      if (restart) {
        this.kept.delete(sessionId);
        continue;
      }
      return this.turnList(sessionId, { ...base, rows, next: null });
    }
    throw new Error(`Store changed while reading the turns of ${sessionId}; try again`);
  }

  async getOlderTurns(sessionId: string): Promise<TurnList> {
    const kept = this.kept.get(sessionId);
    if (!kept) return this.getTurns(sessionId);
    if (kept.next === null) return this.turnList(sessionId, kept);
    const data = await this.turnPage(sessionId, kept.next);
    if (data.store !== kept.store) {
      // The store changed: what is kept belongs to the old one.
      this.kept.delete(sessionId);
      throw new Error(`Store changed while reading the turns of ${sessionId}; try again`);
    }
    // A read of the newest page may have changed what is kept meanwhile. The
    // page joins what is kept now only if that still ends where the page
    // starts; otherwise what is kept now is the answer.
    const now = this.kept.get(sessionId) ?? kept;
    if (now.store !== kept.store || now.next !== kept.next) return this.turnList(sessionId, now);
    const have = new Set(now.rows.map((t) => t.id));
    const rows = [...now.rows, ...started(data.turns).filter((t) => !have.has(t.id))];
    return this.turnList(sessionId, { ...now, rows, next: data.next_before ?? null });
  }

  // GET /api/v0/sessions/<id>/events?turn=<turn>: one turn's events, paged
  // by next_after until it is null. A 409 means the store changed: start
  // over once. A turn id is unique only within its session, so the session
  // is in the path.
  async getTurn(sessionId: string, turnId: string): Promise<TurnDetail | null> {
    const path = `${this.baseUrl}/api/v0/sessions/${encodeURIComponent(sessionId)}/events`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const events: CockpitEvent[] = [];
      let cursor: { store: string; after: number } | null = null;
      let restart = false;
      for (;;) {
        const params = new URLSearchParams({ turn: turnId, limit: '1000' });
        if (cursor) {
          params.set('store', cursor.store);
          params.set('after', String(cursor.after));
        }
        const res = await fetch(`${path}?${params}`, { headers: this.headers() });
        if (res.status === 404) return null;
        if (res.status === 409) {
          restart = true;
          break;
        }
        if (!res.ok) throw new Error(`Failed to fetch turn events: ${await apiError(res)}`);
        const data = await res.json();
        events.push(...((data.events || []) as CockpitEvent[]));
        if (data.next_after === null || data.next_after === undefined) {
          return events.length > 0 ? turnDetail(events) : null;
        }
        cursor = { store: data.store, after: data.next_after };
      }
      if (!restart) break;
    }
    throw new Error(`Store changed twice while reading turn ${turnId}`);
  }

  // GET /api/v0/turns/<turn>/calls/<exchange>?full=<bool>: one call's
  // request, piece by piece, and its reply. The call must belong to the
  // turn. A 404 means no body is stored for it.
  async getCallContext(turn: string, exchange: string, full: boolean): Promise<CallContext> {
    const url = `${this.baseUrl}/api/v0/turns/${encodeURIComponent(turn)}/calls/${encodeURIComponent(exchange)}?full=${full}`;
    const res = await fetch(url, { headers: this.headers() });
    if (!res.ok) throw new Error(`${res.status}: ${await apiError(res)}`);
    const data = await res.json();
    return { ...data, pieces: Array.isArray(data.pieces) ? data.pieces : [] } as CallContext;
  }

  // GET /api/v0/harnesses: the harnesses the service can run an agent on,
  // whether it finds each, and the access and models each offers.
  async getHarnesses(): Promise<Harness[]> {
    const res = await fetch(`${this.baseUrl}/api/v0/harnesses`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    const data = await res.json();
    return Array.isArray(data.harnesses) ? data.harnesses : [];
  }

  // GET /api/v0/harnesses/<harness>/models?access=<access>: the models an
  // access can use now. Only ids and labels of the right shape are kept.
  async getModels(harness: string, access: string, refresh = false): Promise<ModelList> {
    const params = new URLSearchParams({ access });
    if (refresh) params.set('refresh', 'true');
    const res = await fetch(`${this.baseUrl}/api/v0/harnesses/${encodeURIComponent(harness)}/models?${params}`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    const data = await res.json();
    const models: ModelOption[] = Array.isArray(data.models)
      ? data.models
          .filter((m: unknown): m is { id: string; label?: unknown } => !!m && typeof (m as { id?: unknown }).id === 'string')
          .map((m: { id: string; label?: unknown }) => (typeof m.label === 'string' && m.label ? { id: m.id, label: m.label } : { id: m.id }))
      : [];
    return {
      harness,
      access,
      models,
      source: typeof data.source === 'string' ? data.source : '',
      ...(typeof data.fetched_at === 'string' ? { fetched_at: data.fetched_at } : {}),
      ...(typeof data.error === 'string' && data.error ? { error: data.error } : {}),
    };
  }

  // GET /api/v0/turns/<id>?session=<id>: a queued message's turn. A turn
  // that ended without ever starting (stopped while queued, or refused) did
  // not run the message, and says why when it can. A turn that started is
  // in the session's list, which shows it.
  async queuedTurn(session: string, turn: string): Promise<QueuedTurn> {
    const params = new URLSearchParams({ session });
    const res = await fetch(`${this.baseUrl}/api/v0/turns/${encodeURIComponent(turn)}?${params}`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    const raw = ((await res.json()) as { turn?: ApiTurn }).turn;
    if (!raw) return { ended: false, failed: false };
    const t = withTurnState(raw);
    const ended = turnOver(t.state);
    const started = !!t.started_seq;
    const failed = ended && !started && t.state !== 'completed';
    const why = t.error || (t.state === 'canceled' ? 'stopped before it started' : `the turn ${stateWordOf(t.state)}`);
    return { ended, failed, why: failed ? why : undefined };
  }

  // GET /api/v0/turns/<id>?session=<id>: the whole prompt and reply of one
  // turn, read from the record. The turn list carries neither, so the cockpit
  // loads each shown turn's text from here. The prompt has system reminders
  // taken out, as the former list preview did.
  async getTurnText(session: string, turn: string): Promise<TurnText> {
    const params = new URLSearchParams({ session });
    const res = await fetch(`${this.baseUrl}/api/v0/turns/${encodeURIComponent(turn)}?${params}`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    const t = ((await res.json()) as { turn?: ApiTurn }).turn;
    const replies = Array.isArray(t?.replies) ? t.replies.filter((r) => typeof r?.text === 'string' && r.text !== '') : [];
    return {
      prompt: extractCleanPrompt(t?.prompt ?? ''),
      reply: t?.reply || undefined,
      replies: replies.length ? replies : undefined,
      output: typeof t?.output === 'string' && t.output !== '' ? t.output : undefined,
    };
  }

  // GET /api/v0/agents: the saved agents, in the order they were made.
  async listAgents(): Promise<SavedAgent[]> {
    const res = await fetch(`${this.baseUrl}/api/v0/agents`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    const data = await res.json();
    return Array.isArray(data.agents) ? data.agents : [];
  }

  // POST /api/v0/agents: 201 with the new agent; 400 with why a field is refused.
  // With `from`, the agent starts from a package and the body's own fields
  // lie over the package's (DESIGN_packages 5.2).
  async createAgent(f: AgentCreate): Promise<SavedAgent> {
    return this.send('POST', '/api/v0/agents', f);
  }

  // GET /api/v0/packages?kind=agent: the agent packages. A service without
  // packages answers 404: no packages, and the New agent form shows no picker.
  async listAgentPackages(): Promise<PackageSummary[]> {
    const res = await fetch(`${this.baseUrl}/api/v0/packages?kind=agent`, { headers: this.headers() });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(await apiError(res));
    return packagesOf(await res.json());
  }

  // GET /api/v0/packages/agent/{name}: one agent package, whole.
  async getAgentPackage(name: string): Promise<AgentPackage> {
    const res = await fetch(`${this.baseUrl}/api/v0/packages/agent/${encodeURIComponent(name)}`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    return packageOf(await res.json());
  }

  // PUT /api/v0/agents/<id>: the agent's fields replaced, its id kept.
  async updateAgent(id: string, f: AgentFields): Promise<SavedAgent> {
    return this.send('PUT', `/api/v0/agents/${encodeURIComponent(id)}`, f);
  }

  // DELETE /api/v0/agents/<id>: 204. Its sessions stay.
  async removeAgent(id: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v0/agents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(await apiError(res));
  }

  // The apps control serves: the list as facts only, then one app's full
  // definition from the single tool route.
  async listApps(): Promise<AppSummary[]> {
    const res = await fetch(`${this.baseUrl}/api/v0/tools`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    const body = (await res.json()) as { tools?: AppSummary[] };
    return body.tools ?? [];
  }

  async getApp(name: string): Promise<AppDef> {
    const res = await fetch(`${this.baseUrl}/api/v0/tools/${encodeURIComponent(name)}`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    return (await res.json()) as AppDef;
  }

  async addApp(def: AppDef): Promise<AppDef> {
    const res = await fetch(`${this.baseUrl}/api/v0/tools`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(def),
    });
    if (!res.ok) throw new Error(await apiError(res));
    return (await res.json()) as AppDef;
  }

  async removeApp(name: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v0/tools/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(await apiError(res));
  }

  // GET /api/v0/subscriptions: null when the service connects none (404).
  async listSubscriptions(): Promise<SubscriptionList | null> {
    const res = await fetch(`${this.baseUrl}/api/v0/subscriptions`, { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await apiError(res));
    const data = await res.json();
    const subs: SubscriptionState[] = Array.isArray(data.subscriptions) ? data.subscriptions : [];
    const out: SubscriptionList = { subscriptions: subs.map((s) => (s.connect ? { ...s, connect: connectView(s.connect) } : s)) };
    return out;
  }

  // GET /api/v0/secrets: what is set, never a value. null when the service
  // keeps no secrets (404).
  async listSecrets(): Promise<SecretStatus[] | null> {
    const res = await fetch(`${this.baseUrl}/api/v0/secrets`, { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw Object.assign(new Error(await apiError(res)), { status: res.status });
    const data = await res.json();
    const list: unknown[] = Array.isArray(data?.secrets) ? data.secrets : [];
    return list.filter((x): x is SecretStatus => !!x && typeof (x as SecretStatus).name === 'string' && typeof (x as SecretStatus).set === 'boolean');
  }

  // PUT /api/v0/secrets/<kind>/<name>: the value in the body only, never in
  // a URL. A new secret sends If-None-Match: *; a replace sends its version,
  // quoted, in If-Match. 200 with the status and its new version.
  async putSecret(name: string, value: string, version?: string): Promise<SecretStatus> {
    const headers: Record<string, string> = { ...this.headers(), 'Content-Type': 'application/json' };
    if (version === undefined) headers['If-None-Match'] = '*';
    else headers['If-Match'] = quoted(version);
    const res = await fetch(`${this.baseUrl}/api/v0/secrets/${secretPath(name)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ value }),
    });
    if (!res.ok) throw Object.assign(new Error(await apiError(res)), { status: res.status });
    const st = (await res.json().catch(() => ({}))) as Partial<SecretStatus>;
    const tag = res.headers.get('ETag');
    return { ...st, name, set: true, ...(st.version ? {} : tag ? { version: tag.replace(/^W\//, '').replace(/^"|"$/g, '') } : {}) };
  }

  // DELETE /api/v0/secrets/<kind>/<name> with its version in If-Match: 204.
  async removeSecret(name: string, version: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v0/secrets/${secretPath(name)}`, {
      method: 'DELETE',
      headers: { ...this.headers(), 'If-Match': quoted(version) },
    });
    if (!res.ok) throw Object.assign(new Error(await apiError(res)), { status: res.status });
  }

  // POST /api/v0/subscriptions/<harness>/connect: 202 with the login started
  // on control, or the one already running.
  async connectSubscription(harness: string): Promise<ConnectView> {
    const res = await fetch(`${this.baseUrl}/api/v0/subscriptions/${encodeURIComponent(harness)}/connect`, {
      method: 'POST',
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(await apiError(res));
    return connectView(await res.json());
  }

  // GET /api/v0/subscriptions/<harness>/connect: the login as it is now.
  async getConnect(harness: string): Promise<ConnectView> {
    const res = await fetch(`${this.baseUrl}/api/v0/subscriptions/${encodeURIComponent(harness)}/connect`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(await apiError(res));
    return connectView(await res.json());
  }

  // POST /api/v0/subscriptions/<harness>/connect/input: one line for the
  // login, such as the code the browser showed. 204.
  async connectInput(harness: string, line: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v0/subscriptions/${encodeURIComponent(harness)}/connect/input`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ line }),
    });
    if (!res.ok) throw new Error(await apiError(res));
  }

  // DELETE /api/v0/subscriptions/<harness>/connect: stop the running login.
  // 204; 409 when none runs.
  async cancelConnect(harness: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v0/subscriptions/${encodeURIComponent(harness)}/connect`, {
      method: 'DELETE',
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(await apiError(res));
  }

  // The settings routes, each with the ETag its answer carried. A write
  // sends it back in If-Match: a change made elsewhere since is a 412.
  private async versioned<T>(method: string, path: string, etag?: string, body?: unknown): Promise<Versioned<T>> {
    const headers: Record<string, string> = { ...this.headers() };
    if (etag !== undefined) headers['If-Match'] = etag;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw Object.assign(new Error(await apiError(res)), { status: res.status });
    // Never '*' in its place: that would overwrite a change made elsewhere.
    const tag = res.headers.get('ETag');
    if (!tag) throw new Error('agentbus sent no ETag (an older AgentBus, or a proxy that drops it)');
    const v = Number(res.headers.get('Settings-Version') ?? '');
    const version = res.headers.has('Settings-Version') && Number.isSafeInteger(v) ? v : undefined;
    return { value: await res.json(), etag: tag, ...(version === undefined ? {} : { version }) };
  }

  async getSettings(): Promise<Versioned<SettingsInfo>> {
    return this.versioned('GET', '/api/v0/settings');
  }

  async getPolicy(): Promise<Versioned<Policy>> {
    return this.versioned('GET', '/api/v0/settings/permissions');
  }

  async putPolicy(p: Policy, etag: string): Promise<Versioned<Policy>> {
    return this.versioned('PUT', '/api/v0/settings/permissions', etag, p);
  }

  async patchPolicy(change: Policy, etag: string): Promise<Versioned<Policy>> {
    return this.versioned('PATCH', '/api/v0/settings/permissions', etag, change);
  }

  async getInstructions(): Promise<Versioned<string>> {
    const r = await this.versioned<{ text: string }>('GET', '/api/v0/settings/instructions');
    return { ...r, value: r.value.text ?? '' };
  }

  // GET and PUT /api/v0/settings/compaction: the compaction points and the
  // history budget. A PUT sends every field as read with the one changed: a
  // field left out goes back to its default.
  async getCompaction(): Promise<Versioned<Compaction>> {
    return this.versioned<Compaction>('GET', '/api/v0/settings/compaction');
  }

  async putCompaction(c: Compaction, etag: string): Promise<Versioned<Compaction>> {
    return this.versioned<Compaction>('PUT', '/api/v0/settings/compaction', etag, c);
  }

  async putInstructions(text: string, etag: string): Promise<Versioned<string>> {
    const r = await this.versioned<{ text: string }>('PUT', '/api/v0/settings/instructions', etag, { text });
    return { ...r, value: r.value.text ?? text };
  }


  // PATCH /api/v0/sessions/<id>: a new name for the session. It answers with
  // the session.renamed it stored; the list names the session by it.
  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.send('PATCH', `/api/v0/sessions/${encodeURIComponent(sessionId)}`, { title });
  }

  // PATCH /api/v0/sessions/<id> archived: true|false. Only a view: it hides or
  // un-hides the session and removes nothing. 'running' when the session has
  // not finished a turn on this service yet (409), so there is no record to
  // carry the flag. Any other refusal rejects with the API's words.
  async archiveSession(sessionId: string, archived: boolean): Promise<'ok' | 'running'> {
    try {
      await this.send('PATCH', `/api/v0/sessions/${encodeURIComponent(sessionId)}`, { archived });
      return 'ok';
    } catch (err) {
      if ((err as { status?: number }).status === 409) return 'running';
      throw err;
    }
  }

  // GET /api/v0/sessions/<id>/events: every event of the session, oldest
  // first, 1000 a page, paged by next_after until it is null. A 409 means
  // the store changed: start over once, and the count starts over with it.
  // After each page onProgress hears how many events are read so far. An
  // aborted signal cancels the request in flight and rejects with an
  // AbortError; no later page is asked for.
  async getSessionEvents(sessionId: string, opts: SessionEventsOptions = {}): Promise<unknown[]> {
    const { signal, onProgress } = opts;
    const path = `${this.baseUrl}/api/v0/sessions/${encodeURIComponent(sessionId)}/events`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const events: unknown[] = [];
      let cursor: { store: string; after: number } | null = null;
      for (;;) {
        signal?.throwIfAborted();
        const params = new URLSearchParams({ limit: '1000' });
        if (cursor) {
          params.set('store', cursor.store);
          params.set('after', String(cursor.after));
        }
        const res = await fetch(`${path}?${params}`, { headers: this.headers(), signal });
        if (res.status === 409) break;
        if (!res.ok) throw new Error(await apiError(res));
        const data = await res.json();
        events.push(...((data.events || []) as unknown[]));
        onProgress?.(events.length);
        // A Cancel heard in onProgress stops even the last page from counting.
        signal?.throwIfAborted();
        if (data.next_after === null || data.next_after === undefined) return events;
        cursor = { store: data.store, after: data.next_after };
      }
    }
    throw new Error(`Store changed twice while reading session ${sessionId}; try again`);
  }

  // GET /api/v0/sessions/<id>/events?kind=<the command kinds>: the session's
  // "!" command events from before AgentBus 0.5, read-only, oldest first,
  // paged by next_after until it is null.
  async getCommands(sessionId: string): Promise<ShellRun[]> {
    const out: ShellRun[] = [];
    let cursor: { store: string; after: number } | null = null;
    for (;;) {
      const params = new URLSearchParams({ kind: COMMAND_KINDS.join(','), limit: '1000' });
      if (cursor) {
        params.set('store', cursor.store);
        params.set('after', String(cursor.after));
      }
      const res = await fetch(`${this.baseUrl}/api/v0/sessions/${encodeURIComponent(sessionId)}/events?${params}`, {
        headers: this.headers(),
      });
      if (!res.ok) throw new Error(await apiError(res));
      const data = await res.json();
      for (const e of (data.events || []) as CockpitEvent[]) {
        const r = shellRun(e);
        if (r) out.push(r);
      }
      if (data.next_after === null || data.next_after === undefined) return out;
      cursor = { store: data.store, after: data.next_after };
    }
  }

  // POST /api/v0/workspaces: the folder (or folder_ref) and the mode. Returns
  // the workspace's id, once it exists.
  //
  // A typed path is checked by its machine's runner first. The service then
  // answers 202 with a folder.check machine action (postChecked), whose
  // result.workspace names the workspace it makes. A typed path therefore
  // always carries a key; one is made here when the request has none.
  // req.onChecking is called once, on the first 202. A folder_ref alone
  // answers 201 at once, as before.
  async createWorkspace(req: SessionSetup): Promise<string> {
    const wsBody: Record<string, unknown> = {};
    if (req.folders && req.folders.length > 1) wsBody.folders = req.folders;
    else if (req.folder_ref) wsBody.folder_ref = req.folder_ref;
    else if (req.folder) wsBody.folder = req.folder;
    if (req.machine) wsBody.machine = req.machine;
    // The mode is sent explicitly, so the record carries the person's choice:
    // direct, copy or sandbox (the older sandbox true/false is not sent).
    wsBody.mode = req.mode ?? 'copy';
    const typed = 'folder' in wsBody || 'folders' in wsBody;
    const key = req.idempotency_key || (typed ? newKey() : undefined);
    if (key) wsBody.idempotency_key = key;
    const ws = await this.postChecked<{ workspace?: string }>('/api/v0/workspaces', wsBody, req.onChecking);
    if (ws.body.workspace) return ws.body.workspace;
    if (ws.action?.result?.workspace) return ws.action.result.workspace;
    throw new Error('the service named no workspace');
  }

  // A POST that names a folder its machine may check first. While it checks,
  // the service answers 202 with a folder.check machine action: its id in
  // id, and for a workspace, the workspace it makes in result.workspace. The
  // action is read at GET /api/v0/machine-actions/{id} every
  // folderCheckPollMs while it is queued. Refused throws its reason, in the
  // service's words. Done sends the same POST, with the same
  // idempotency_key, once more, and its answer is returned (2xx) or thrown
  // in the service's words; a second 202 is waited on the same way.
  // onChecking is called once, on the first 202.
  private async postChecked<T>(
    path: string,
    body: Record<string, unknown>,
    onChecking?: () => void
  ): Promise<{ body: T; action?: CheckAction }> {
    const deadline = Date.now() + this.folderCheckTimeoutMs;
    let told = false;
    let action: CheckAction | undefined;
    for (;;) {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { ...this.headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.status !== 202) {
        if (!res.ok) throw Object.assign(new Error(await apiError(res)), { status: res.status });
        return { body: (await res.json()) as T, action };
      }
      // 202: the machine is checking the folder, as a machine action.
      const got = (await res.json().catch(() => ({}))) as CheckAction;
      if (!got.id) throw new Error('the service named no machine action');
      action = got;
      if (!told) {
        told = true;
        onChecking?.();
      }
      action = await this.checkDone(action, deadline);
    }
  }

  // checkDone reads machine action a until it is no longer queued, and
  // returns it done. A refused action throws its reason.
  private async checkDone(a: CheckAction, deadline: number): Promise<CheckAction> {
    let cur = a;
    for (;;) {
      if (cur.state === 'refused' || cur.refused) throw new Error(cur.refused || 'the machine refused the folder; send it again');
      if (cur.state === 'done') return { ...a, ...cur, result: { ...a.result, ...cur.result } };
      if (Date.now() + this.folderCheckPollMs > deadline)
        throw new Error('the machine did not check the folder in time; send it again');
      await new Promise((r) => setTimeout(r, this.folderCheckPollMs));
      const r = await fetch(`${this.baseUrl}/api/v0/machine-actions/${encodeURIComponent(a.id)}`, { headers: this.headers() });
      if (!r.ok) throw new Error(await apiError(r));
      cur = (await r.json()) as CheckAction;
    }
  }

  // A new session is three calls in order, each noun created by its own POST
  // (his API rules, 2026-11-21): workspace (createWorkspace, when the dialog
  // starts) -> session -> turn (these two, when the first message is sent).
  // The turn carries no folder or mode; its workspace owns them. One
  // idempotency_key covers the session and the turn, so a retry reuses them.
  // The name goes on the session, the first message on its turn. The folder is
  // not re-checked -- createWorkspace did that.
  async startInWorkspace(workspace: string, req: RunRequest): Promise<Started> {
    const key = req.idempotency_key;
    const sBody: Record<string, unknown> = { workspace };
    Object.assign(sBody, sessionAgentBody(req.sessionAgent));
    if (req.title) sBody.title = req.title;
    if (key) sBody.idempotency_key = key;
    const session = await this.send<{ session: string }>('POST', '/api/v0/sessions', sBody);

    const tBody: Record<string, unknown> = { session: session.session, agent: req.agent, prompt: req.prompt };
    if (req.model) tBody.model = req.model;
    if (key) tBody.idempotency_key = key;
    return this.post('/api/v0/turns', tBody);
  }

  // A new session on a service that picks its workspace from the agent's
  // mode (data/sessionStart.ts): POST /api/v0/sessions with the agent and the
  // folder, no workspace, then its first turn. A typed folder is checked by
  // its machine there (202 until done), so it always carries a key. One
  // idempotency_key covers the session and the turn, so a retry reuses them.
  async startSession(req: RunRequest): Promise<Started> {
    const sBody = sessionStartBody(req);
    if (req.title) sBody.title = req.title;
    const key = req.idempotency_key || (req.folder ? newKey() : undefined);
    if (key) sBody.idempotency_key = key;
    const { body: session } = await this.postChecked<{ session: string }>('/api/v0/sessions', sBody, req.onChecking);
    const tBody: Record<string, unknown> = { session: session.session, agent: req.agent, prompt: req.prompt };
    if (req.model) tBody.model = req.model;
    if (key) tBody.idempotency_key = key;
    return this.post('/api/v0/turns', tBody);
  }

  // Whether POST /api/v0/sessions picks the workspace (data/sessionStart.ts).
  async opensOwnWorkspace(): Promise<boolean> {
    return opensOwnWorkspace((await this.describe()).openapi);
  }

  // POST /api/v0/turns with session: the next turn of a session, in its own
  // folder, on the saved agent req.agent names (the service requires one). 202
  // {session, turn, state}, with state queued and ahead when it waits behind
  // the session's running turn; 404 for an unknown session; 409 when the
  // session cannot be continued from here.
  async sendMessage(
    sessionId: string,
    req: { prompt: string; model?: string; agent?: string; idempotency_key?: string }
  ): Promise<Started> {
    const body: Record<string, unknown> = { session: sessionId, prompt: req.prompt };
    if (req.model) body.model = req.model;
    if (req.agent) body.agent = req.agent;
    if (req.idempotency_key) body.idempotency_key = req.idempotency_key;
    const started = await this.post('/api/v0/turns', body);
    return { ...started, sent: sentOf(started) };
  }

  // GET /api/v0/sessions/{id}/messages/{message}: where a message stands.
  async getMessage(session: string, message: string): Promise<MessageState | null> {
    const res = await fetch(`${this.baseUrl}${STEER_API.messagePath(session, message)}`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    return messageOf(await res.json());
  }

  // POST /api/v0/turns/<id>/stop: 202 when the service stops the turn (a
  // queued one at once), or is stopping it already; 409 when the turn has
  // ended.
  async stopTurn(turnId: string): Promise<'stopping' | 'not-running'> {
    const res = await fetch(`${this.baseUrl}/api/v0/turns/${encodeURIComponent(turnId)}/stop`, {
      method: 'POST',
      headers: this.headers(),
    });
    if (res.status === 409) return 'not-running';
    if (!res.ok) throw new Error(await apiError(res));
    return 'stopping';
  }

  // GET /api/v0/turns/<id>/diff: the turn's summary (counts, cost, apply).
  async getTurnDiff(sessionId: string, turnId: string): Promise<TurnDiff> {
    const res = await fetch(
      `${this.baseUrl}/api/v0/turns/${encodeURIComponent(turnId)}/diff?session=${encodeURIComponent(sessionId)}`,
      { headers: this.headers() }
    );
    if (!res.ok) throw new Error(await apiError(res));
    return res.json();
  }

  // GET /api/v0/turns/<id>/changes: a page of the turn's changed files. before
  // is the previous page's next_before; absent for the newest page.
  async getTurnChanges(sessionId: string, turnId: string, before?: number): Promise<TurnChangesPage> {
    const q = new URLSearchParams({ session: sessionId });
    if (before != null) q.set('before', String(before));
    const res = await fetch(
      `${this.baseUrl}/api/v0/turns/${encodeURIComponent(turnId)}/changes?${q.toString()}`,
      { headers: this.headers() }
    );
    if (!res.ok) throw new Error(await apiError(res));
    return res.json();
  }

  // GET /api/v0/turns/<id>/context: the turn's context size, cache split and
  // what its largest prompt was made of. Read from the record, nothing stored.
  async getTurnContext(sessionId: string, turnId: string): Promise<TurnContext> {
    const res = await fetch(
      `${this.baseUrl}/api/v0/turns/${encodeURIComponent(turnId)}/context?session=${encodeURIComponent(sessionId)}`,
      { headers: this.headers() }
    );
    if (!res.ok) throw new Error(await apiError(res));
    return res.json();
  }

  // GET /api/v0/sessions/<id>/context: the session's token totals and a page of
  // its turns, newest first, so the context's growth is visible. before is the
  // previous page's next_before; absent for the newest page.
  async getSessionContext(sessionId: string, before?: number): Promise<SessionContext> {
    const q = new URLSearchParams();
    if (before != null) q.set('before', String(before));
    const qs = q.toString();
    const res = await fetch(
      `${this.baseUrl}/api/v0/sessions/${encodeURIComponent(sessionId)}/context${qs ? `?${qs}` : ''}`,
      { headers: this.headers() }
    );
    if (!res.ok) throw new Error(await apiError(res));
    return res.json();
  }

  // GET /api/v0/workspaces/<id>: the workspace's record, its folders.
  async getWorkspace(workspace: string): Promise<WorkspaceInfo> {
    const res = await fetch(`${this.baseUrl}/api/v0/workspaces/${encodeURIComponent(workspace)}`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    return res.json();
  }

  // GET /api/v0/workspaces: every workspace, newest first. null on a service
  // without the route (404).
  async listWorkspaces(): Promise<WorkspaceRow[] | null> {
    const res = await fetch(`${this.baseUrl}/api/v0/workspaces`, { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await apiError(res));
    const body = await res.json();
    return Array.isArray(body?.workspaces) ? body.workspaces : [];
  }

  // POST /api/v0/workspaces/<id>/close: removes the workspace's copy. 202
  // queued with the event to follow (workspace.closed says it ran); 200 closed
  // with already. A 409 (another apply, discard, update or close in flight)
  // and every other refusal reject with the API's words.
  async closeWorkspace(workspace: string): Promise<CloseState> {
    const res = await fetch(`${this.baseUrl}/api/v0/workspaces/${encodeURIComponent(workspace)}/close`, {
      method: 'POST',
      headers: this.headers(),
    });
    if (res.ok) return res.json().catch(() => ({}));
    throw new Error(await apiError(res));
  }

  // GET /api/v0/workspaces/<id>/changes: the apply preview, on the session's
  // workspace. The runner answers within 30 s. A machine that is offline or
  // does not answer is said plainly; other refusals are in the API's words.
  // 409 while the workspace's turn job has not ended (the turn is not ready).
  async getWorkspaceChanges(workspace: string, fresh?: boolean): Promise<ApplyPreview> {
    const path = `${this.baseUrl}/api/v0/workspaces/${encodeURIComponent(workspace)}/changes`;
    const q = new URLSearchParams({ limit: '1000' });
    if (fresh) q.set('fresh', 'true');
    const res = await fetch(`${path}?${q.toString()}`, { headers: this.headers() });
    if (!res.ok) {
      if (res.status === 503) throw new Error('The machine with this folder is offline.');
      if (res.status === 504) throw new Error('The machine with this folder did not answer in 30 seconds.');
      // A 409 keeps its status: the turn may not have ended yet (turnNotReady).
      throw statusError(await apiError(res), res.status);
    }
    const preview: ApplyPreview = await res.json();
    // Page the rest of the stored preview's files, pinned to its event so every
    // page is of the same snapshot, until next_before is null. Without this the
    // files after the first page -- which the record kept -- never reach the
    // panel. A page that fails leaves what was read; the panel's "more not
    // listed" line still names the remainder.
    const files = [...(preview.files || [])];
    let before = preview.next_before;
    // A later page can report the preview stale (the session changed since it
    // was taken, runner offline) even when the first did not: carry that status
    // out, so the panel still shows the out-of-date warning.
    let stale = preview.stale;
    let why = preview.why;
    while (before !== null && before !== undefined && preview.event) {
      const pq = new URLSearchParams({ limit: '1000', event: preview.event, before: String(before) });
      const pr = await fetch(`${path}?${pq.toString()}`, { headers: this.headers() });
      if (!pr.ok) break;
      const page: ApplyPreview = await pr.json();
      files.push(...(page.files || []));
      if (page.stale) {
        stale = true;
        why = page.why ?? why;
      }
      before = page.next_before;
    }
    return { ...preview, files, next_before: null, stale, why };
  }

  // POST /api/v0/workspaces/<id>/apply: writes the workspace's unapplied
  // changes to the person's folder, up to `turn` when given. 202 queued with
  // the event to follow on the outcome route, which says applied, refused (each
  // file and why) or failed. Any other status is an error in the API's words;
  // 409 while the workspace's turn job has not ended (the turn is not ready).
  async applyWorkspace(workspace: string, turn?: string): Promise<ApplyState> {
    const res = await fetch(`${this.baseUrl}/api/v0/workspaces/${encodeURIComponent(workspace)}/apply`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(turn ? { turn } : {}),
    });
    if (res.ok) return res.json();
    // A 409 keeps its status: the turn may not have ended yet (turnNotReady).
    throw statusError(await apiError(res), res.status);
  }

  // GET /api/v0/workspaces/<id>/outcome?event=<id>: how one action stands,
  // the action whose 202 named the event. Waiting reads queued or running.
  async getWorkspaceOutcome(workspace: string, event: string): Promise<WorkspaceOutcome> {
    const q = new URLSearchParams({ event });
    const res = await fetch(`${this.baseUrl}/api/v0/workspaces/${encodeURIComponent(workspace)}/outcome?${q}`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    return readOutcome(await res.json());
  }

  // POST /api/v0/workspaces/<id>/discard: drops the workspace's unapplied
  // changes. 202 queued with the event to follow; the outcome names the turns
  // whose file changes went (dropped_turns). 409 when another action is in
  // flight. The conversation stays.
  async discardWorkspace(workspace: string): Promise<DiscardState> {
    const res = await fetch(`${this.baseUrl}/api/v0/workspaces/${encodeURIComponent(workspace)}/discard`, {
      method: 'POST',
      headers: this.headers(),
    });
    if (res.ok) return res.json().catch(() => ({}));
    throw new Error(await apiError(res));
  }

  // POST /api/v0/workspaces/<id>/update: merges the person's folder as it is
  // now into the copy. 202 queued with the event to follow; the outcome says
  // updated, conflict (the files changed on both sides; nothing changed),
  // merged, or failed. 409 when another action is in flight.
  // mode merge leaves both sides in conflicting files for the agent (merged).
  async updateWorkspace(workspace: string, mode?: 'merge'): Promise<UpdateState> {
    const res = await fetch(`${this.baseUrl}/api/v0/workspaces/${encodeURIComponent(workspace)}/update`, {
      method: 'POST',
      ...(mode
        ? { headers: { ...this.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) }
        : { headers: this.headers() }),
    });
    if (res.ok) return res.json().catch(() => ({}));
    throw new Error(await apiError(res));
  }

  // GET /api/v0/folders: the folders the runners own, by reference.
  async listFolders(): Promise<FolderInfo[]> {
    const res = await fetch(`${this.baseUrl}/api/v0/folders`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    const body = await res.json();
    return Array.isArray(body?.folders) ? body.folders : [];
  }

  // Browse and New folder (data/folderBrowse.ts holds the routes).
  private browseHttp(): BrowseHttp {
    return { baseUrl: this.baseUrl, headers: this.headers(), pollMs: this.folderCheckPollMs, timeoutMs: this.folderCheckTimeoutMs };
  }

  async browseFolder(req: { machine?: string; path?: string }): Promise<FolderListing> {
    return listFolder(this.browseHttp(), req);
  }

  async makeFolder(req: { machine?: string; path: string; name: string }): Promise<string> {
    return makeFolder(this.browseHttp(), req);
  }

  // GET /api/v0/runners: the machines control knows, one runner each. null
  // on a service that has no such route (404).
  async listRunners(): Promise<RunnerInfo[] | null> {
    const res = await fetch(`${this.baseUrl}/api/v0/runners`, { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await apiError(res));
    const body = await res.json();
    return Array.isArray(body?.runners) ? body.runners : [];
  }

  // GET /api/v0/runners whole: the runners and the machines waiting for
  // approval. null on a service that has no such route (404).
  async readRunners(): Promise<RunnersRead | null> {
    const res = await fetch(`${this.baseUrl}/api/v0/runners`, { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await apiError(res));
    const body = await res.json();
    return {
      runners: Array.isArray(body?.runners) ? body.runners : [],
      pending: Array.isArray(body?.pending) ? body.pending : [],
      ...(body && 'record' in body ? { record: body.record ?? null } : {}),
    };
  }

  // GET /api/v0/runners/{id}: one runner, as a row of GET /api/v0/runners.
  // null when the service does not know it (404).
  async getRunner(id: string): Promise<RunnerInfo | null> {
    const res = await fetch(`${this.baseUrl}/api/v0/runners/${encodeURIComponent(id)}`, { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await apiError(res));
    return (await res.json()) as RunnerInfo;
  }

  // POST /api/v0/runners/pending/{id}/approve, with the code the machine shows.
  async approveMachine(id: string, code: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v0/runners/pending/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!res.ok) throw new Error(await apiError(res));
  }

  // POST /api/v0/runners/pending/{id}/refuse
  async refuseMachine(id: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v0/runners/pending/${encodeURIComponent(id)}/refuse`, {
      method: 'POST',
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(await apiError(res));
  }

  // POST /api/v0/runners/{id}/remove: an offline runner leaves the list, and
  // its token works no more.
  async removeRunner(id: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v0/runners/${encodeURIComponent(id)}/remove`, {
      method: 'POST',
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(await apiError(res));
  }

  // PUT /api/v0/runners/{id}/turns-at-once: how many delegated turns the
  // machine runs at once, 1 to 64, or null for its own default. 200 with the
  // runner; 400 with the API's words for a number out of range.
  async setTurnsAtOnce(id: string, n: number | null): Promise<RunnerInfo> {
    return this.send<RunnerInfo>('PUT', `/api/v0/runners/${encodeURIComponent(id)}/turns-at-once`, { turns_at_once: n });
  }

  // GET /api/v0/approvals: the commands waiting for a person.
  async listApprovals(): Promise<HeldApproval[] | null> {
    const res = await fetch(`${this.baseUrl}/api/v0/approvals`, { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await apiError(res));
    const data = await res.json();
    return Array.isArray(data.approvals) ? (data.approvals as HeldApproval[]) : [];
  }

  // POST /api/v0/approvals/{id}: once, always or refuse. 409 or 404 means
  // another answer already took it.
  async decideApproval(id: string, decision: ApprovalDecision): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v0/approvals/${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    });
    if (res.status === 409 || res.status === 404) throw new Error(ApprovalGone);
    if (!res.ok) throw new Error(await apiError(res));
  }

  // GET /api/v0/openapi.json, read once for every question asked of it, with
  // the build it was read under: undefined when the version could not be read.
  private described?: Promise<{ build?: string; openapi: unknown }>;
  private describe(known?: string): Promise<{ build?: string; openapi: unknown }> {
    if (!this.described) {
      const read = (async () => {
        const build = known ?? (await this.build().catch(() => undefined));
        const res = await fetch(`${this.baseUrl}/api/v0/openapi.json`, { headers: this.headers() });
        if (!res.ok) throw new Error(await apiError(res));
        return { build, openapi: (await res.json()) as unknown };
      })();
      this.described = read;
      // A failed read is tried again next time.
      read.catch(() => {
        if (this.described === read) this.described = undefined;
      });
    }
    return this.described;
  }

  // Which build answers now, as one string to compare.
  private async build(): Promise<string> {
    return JSON.stringify(await this.getVersion());
  }

  // Whether the service steers (data/steer.ts).
  async steers(): Promise<boolean> {
    return takesSteer((await this.describe()).openapi);
  }

  // Whether POST /api/v0/sessions takes the session's agent (data/sessionAgent.ts).
  async takesSessionAgent(): Promise<boolean> {
    return takesSessionAgent((await this.describe()).openapi);
  }

  // Whether the stream says every change of the turn list and the ons
  // (data/listEvents.ts). The service may have been replaced by another build
  // since its description was read: one not read under the build that answers
  // now is dropped and read again.
  async tellsLists(): Promise<boolean> {
    const build = await this.build();
    const held = this.described;
    const was = await held?.catch(() => undefined);
    if (held && this.described === held && was?.build !== build) this.described = undefined;
    return tellsLists((await this.describe(build)).openapi);
  }

  async getVersion(): Promise<VersionInfo> {
    const res = await fetch(`${this.baseUrl}/api/v0/version`, { headers: this.headers() });
    if (!res.ok) throw new Error(await apiError(res));
    return res.json();
  }

  private async post(path: string, body: unknown): Promise<Started> {
    return withTurnState(await this.send<Started>('POST', path, body));
  }

  private async send<T>(method: string, path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Object.assign(new Error(await apiError(res)), { status: res.status });
    return res.json();
  }

  // Startup per the spec: take a snapshot, then stream everything after its
  // store and seq, handing the snapshot's sessions to onSnapshot. On 409 the
  // store changed: take a new snapshot, hand it over, and stream from there. Any other failure (a
  // rejected fetch, a broken or closed stream) waits and reconnects from the
  // last store and seq seen; the wait doubles from retryBaseMs to retryMaxMs and
  // goes back to the start once a connection delivers. Unsubscribing stops it.
  subscribe(
    onEvent: (event: CockpitEvent) => void,
    onSnapshot?: (sessions: SessionSummary[], cursor?: { store: string; seq: number }) => void,
    onState?: (up: boolean) => void
  ): () => void {
    const controller = new AbortController();
    const signal = controller.signal;

    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const finish = () => {
          clearTimeout(t);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const t = setTimeout(finish, ms);
        signal.addEventListener('abort', finish);
      });

    const run = async () => {
      let cursor: { store: string; after: number } | null = null;
      let delay = this.retryBaseMs;
      let resets = 0;
      while (!signal.aborted) {
        try {
          if (!cursor) {
            // One snapshot gives both the list the screen shows and the cursor.
            const snap = await this.readList();
            if (signal.aborted) return;
            cursor = { store: snap.store, after: snap.seq };
            onSnapshot?.(snap.sessions, { store: snap.store, seq: snap.seq });
          }
          const params = new URLSearchParams({ store: cursor.store, after: String(cursor.after) });
          // Each connection has its own abort, so a silent one is closed and
          // opened again without ending the subscription.
          const conn = new AbortController();
          const stopConn = () => conn.abort();
          signal.addEventListener('abort', stopConn);
          let idle: ReturnType<typeof setTimeout> | null = null;
          let silent = false;
          const heard = () => {
            if (idle) clearTimeout(idle);
            idle = setTimeout(() => {
              silent = true;
              conn.abort();
            }, this.idleMs);
          };
          // A proxy can stall before fetch returns headers. Give the body
          // a fresh idle interval once the headers arrive.
          heard();
          try {
            const res = await fetch(`${this.baseUrl}/api/v0/events?${params}`, {
              headers: this.headers('text/event-stream'),
              signal: conn.signal,
            });
            if (res.status === 409) {
              cursor = null; // the next snapshot is handed over with onSnapshot
              // Start over at once; a second 409 in a row waits like a failure.
              resets++;
              if (resets === 1) continue;
              throw new Error('store changed again');
            }
            if (!res.ok || !res.body) throw new Error(`Event stream failed: ${res.status}`);
            heard();
            onState?.(true);
            const c: { store: string; after: number } = cursor;
            await readStream(
              res.body,
              (e) => {
                if (typeof e.seq === 'number') c.after = e.seq;
                delay = this.retryBaseMs;
                resets = 0;
                onEvent(e);
              },
              heard,
              conn.signal
            );
          } finally {
            if (idle) clearTimeout(idle);
            signal.removeEventListener('abort', stopConn);
          }
          if (silent) throw new Error(`no data for ${this.idleMs} ms`);
        } catch (err) {
          if (signal.aborted) return;
          console.warn('Event stream interrupted, reconnecting:', err);
        }
        if (signal.aborted) return;
        onState?.(false);
        await wait(delay);
        delay = Math.min(delay * 2, this.retryMaxMs);
      }
    };

    run();
    return () => controller.abort();
  }
}

// The API's own words for a refusal: the body's error (or message) field,
// else its text, else the status.
// A fresh idempotency key: a random UUID where the browser offers one.
function newKey(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return c.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

// A secret's name, kind/name, as a path: each part escaped, the slash kept.
function secretPath(name: string): string {
  return name.split('/').map(encodeURIComponent).join('/');
}

// A version as If-Match takes it: in double quotes, once.
function quoted(v: string): string {
  return v.startsWith('"') || v.startsWith('W/') ? v : `"${v}"`;
}

async function apiError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const body = JSON.parse(text);
    const msg = body?.error ?? body?.message;
    if (typeof msg === 'string' && msg) return msg;
  } catch {
    // Not JSON: use the text.
  }
  return text.trim() || `agentbus answered ${res.status}`;
}

// Reads a text/event-stream body and calls onEvent for each `data:` message.
// onData, when given, is called for every chunk read, a ping included. An
// abort of `stop` cancels the read, whatever the fetch does with its body.
async function readStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (e: CockpitEvent) => void,
  onData?: () => void,
  stop?: AbortSignal
) {
  const reader = body.getReader();
  stop?.addEventListener('abort', () => reader.cancel().catch(() => {}));
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    onData?.();
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line === '') {
        // A blank line ends one message.
        if (data.length > 0) {
          try {
            onEvent(JSON.parse(data.join('\n')));
          } catch {
            console.error('Malformed event in stream');
          }
        }
        data = [];
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
      // id:, event: and ": ping" comments need nothing here.
    }
  }
}
