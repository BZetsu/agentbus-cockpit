import { CommandsTable } from './CommandLine';
import { commandEnded } from '../data/commands';
import { ApiCommand, ApiTurn } from '../data/jobs';
import { turnAtWork } from '../data/turnState';
import { waitOf, waitWord } from '../data/waitWord';
import { useNow } from '../utils/useNow';
import type { WorkspaceOutcome } from '../data/outcome';
import React, { useEffect, useState } from 'react';
import { CloseState, PendingMachine, RunnerInfo, WorkspaceRow } from '../types';
import { formatAgo } from '../utils/format';
import { ColHead } from './PageFrame';
import { RunnersState } from './RunnersList';
import { Button, SaveReset } from './Controls';
import { ConfirmDialog } from './Dialog';
import { Notice } from './Notice';
import { cantCheck, ineligibleWords, loginOf } from './SignInDot';
import { useWorkspaces, WorkspacesApi, WorkspacesTable } from './Workspaces';
import { FolderInfo } from '../data/folders';
import { harnessName, LOADING, STATE } from '../words';

// The parts of the Machines page (/machines), which was the Runners page and
// then a Settings tab: every machine, one runner each, with the machines
// waiting for approval on top; each machine's turns at once, set on its row;
// the picked machine, with what it reported; and the queue.

// What the person decides here: approve a waiting machine with the code it
// shows, refuse it, or remove an offline runner. Each rejects with the API's
// own words.
export interface RunnerActions {
  approve: (id: string, code: string) => Promise<void>;
  refuse: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

export interface MachinesProps extends RunnersState {
  // The turn list, when the service keeps a queue: its queued and running
  // turns. Undefined when it keeps none.
  queue?: { turns: ApiTurn[]; error: string | null; titleOf?: (session: string) => string | undefined };
  // Undefined: a source that cannot decide, and no buttons show.
  actions?: RunnerActions;
  // PUT /api/v0/runners/{id}/turns-at-once. Undefined: the number is shown,
  // not edited.
  setTurnsAtOnce?: (id: string, n: number | null) => Promise<unknown>;
  // The workspaces, under the machine that holds each, with Close.
  workspaces?: WorkspacesApi;
  // The folders the service lists: a workspace's folder by its ref, and each
  // folder's copy method on its machine.
  folders?: FolderInfo[];
  // The title of the session whose turns run in a workspace: its task.
  taskOf?: (workspace: string) => string | undefined;
  // The commands agents handed to AgentBus; each machine lists its queued and
  // running ones. onStopCommand: absent, no Stop.
  commands?: ApiCommand[];
  onStopCommand?: (id: string) => Promise<'stopping' | 'not-running'>;
}

const Sep = () => <span className="sep">·</span>;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The words for why a login, or a folder's report, is unknown.
const REASON: Record<string, string> = {
  not_reported: 'not reported yet',
  stale: 'stale',
  older_agentbus: 'older AgentBus',
  not_installed: 'not installed',
  no_status_command: 'no status command',
  no_answer: 'no clear answer',
};
const reasonWords = (r?: string) => (r ? (REASON[r] ?? r.replace(/_/g, ' ')) : '');

// useMachines is the Machines page's parts: list is the machines (waiting
// machines, then the machines with their turns at once), detail the picked
// machine, queue the turns waiting and running. Called on every render of the
// page, so the pick lives while the queue is shown.
export function useMachines(m: MachinesProps | undefined): { list: React.ReactNode; detail: React.ReactNode; queue: React.ReactNode } {
  const [picked, setPicked] = useState<string | null>(null);
  const ws = useWorkspaces(m?.workspaces);
  if (!m) return { list: null, detail: null, queue: null };
  const { runners, error, pending, reload, actions, workspaces, folders, taskOf, commands, onStopCommand, queue, setTurnsAtOnce } = m;
  const waiting = pending ?? [];
  // The picked one while it is listed; else the first runner, or with no
  // runner the first machine waiting. A pick that left the list on a later
  // read (approved, refused, expired, removed) falls back the same way.
  const pickedPending = waiting.find((p) => p.id === picked);
  const pickedRunner = pickedPending ? undefined : runners?.find((r) => r.id === picked);
  const shownPending = pickedPending ?? (!pickedRunner && !runners?.length ? waiting[0] : undefined);
  const shown = shownPending ? undefined : (pickedRunner ?? runners?.[0]);
  // A workspace with no machine id is on the service's own machine. The API
  // does not say which runner that is, so the first runner listed takes them:
  // the only one, in agentbus up.
  const home = runners?.find((r) => r.role !== 'connector' && r.machine);
  const onMachine = (r: RunnerInfo) => (w: WorkspaceRow) => (w.machine ? w.machine === r.machine : r.id === home?.id);
  const wsOf = (r: RunnerInfo): WorkspaceRow[] => (ws.rows ?? []).filter(onMachine(r));
  const cmdsOf = (r: RunnerInfo): ApiCommand[] => {
    const here = new Set((ws.rows ?? []).filter(onMachine(r)).map((w) => w.workspace));
    return (commands ?? []).filter((c) => !commandEnded(c) && here.has(c.workspace));
  };
  const foldersOf = (r: RunnerInfo): FolderInfo[] =>
    (folders ?? []).filter((f) => (f.machine && r.machine ? f.machine === r.machine : f.runner === r.id));
  const after = () => {
    setPicked(null);
    reload?.();
  };
  const list = (
    <>
      {waiting.length > 0 && <PendingList pending={waiting} runners={runners ?? []} selected={shownPending?.id} onSelect={setPicked} />}
      {/* A heading only beside another group. */}
      {waiting.length > 0 && <div className="pg-ctl-h">Machines</div>}
      {runners === undefined && !error && <p className="empty runners-none">{LOADING}</p>}
      {runners === null && <p className="empty runners-none">This service keeps no machines.</p>}
      {error && <Notice kind="error">{error}</Notice>}
      {runners && (
        <MachinesTable runners={runners} selected={shown?.id} onSelect={setPicked} setTurnsAtOnce={setTurnsAtOnce} onSet={reload} />
      )}
    </>
  );
  const detail = shownPending ? (
    <PendingDetail key={shownPending.id} p={shownPending} moves={movedBy(shownPending, runners ?? [])} actions={actions} onDone={after} />
  ) : shown ? (
    <RunnerDetail
      key={shown.id}
      r={shown}
      actions={actions}
      onDone={after}
      folders={foldersOf(shown)}
      commands={commands && { list: cmdsOf(shown), taskOf, stop: onStopCommand }}
      workspaces={
        workspaces && { rows: wsOf(shown), taskOf, error: ws.error, folders, close: workspaces.close, closing: ws.closing, stalled: ws.stalled, onClosing: ws.onClosing, outcome: workspaces.outcome, onClosed: ws.onClosed }
      }
    />
  ) : null;
  return { list, detail, queue: <Queue queue={queue} /> };
}

// The machines, one row each: online, its CLIs logged in, its turns at once
// (set here), and its delegated turns busy and waiting. A click picks one.
const MachinesTable: React.FC<{
  runners: RunnerInfo[];
  selected?: string;
  onSelect: (id: string) => void;
  setTurnsAtOnce?: (id: string, n: number | null) => Promise<unknown>;
  onSet?: () => void;
}> = ({ runners, selected, onSelect, setTurnsAtOnce, onSet }) => {
  if (runners.length === 0) return <p className="empty runners-none">No machines yet. Run <code>agentbus join</code> on one.</p>;
  return (
    <table className="grid rn-machines" aria-label="Machines">
      <thead>
        <tr>
          <th>Machine</th>
          <th>Seen</th>
          <th>Logged in</th>
          <th title="Turns agents started that it runs at once">Turns at once</th>
          <th>Busy</th>
          <th>Waiting</th>
        </tr>
      </thead>
      <tbody>
        {runners.map((r) => {
          const on = selected === r.id;
          const inCLIs = r.harnesses.filter((h) => h.found && loginOf(h) === 'yes').map((h) => harnessName(h.name));
          const connector = r.role === 'connector';
          return (
            <tr key={r.id} data-runner={r.id} className={`ev${on ? ' sel' : ''}${r.online ? '' : ' off'}`} aria-current={on} onClick={() => onSelect(r.id)}>
              <td>
                <i className={`rn-dot ${r.online ? 'online' : 'offline'}`} aria-label={r.online ? 'online' : 'offline'} />
                <Button kind="link" className="rn-name" onClick={() => onSelect(r.id)} title={r.id}>
                  {r.name}
                </Button>
                {r.older_protocol ? <div className="note bad">runs an older AgentBus</div> : null}
              </td>
              <td className="t">{r.online ? STATE.online : `${STATE.offline} · ${formatAgo(r.last_seen) || 'never'}`}</td>
              <td className="dim">{connector ? 'connector' : inCLIs.length > 0 ? inCLIs.join(', ') : 'none'}</td>
              <td onClick={(e) => e.stopPropagation()}>
                {connector ? <span className="dim">—</span> : <TurnsAtOnce r={r} set={setTurnsAtOnce} onSet={onSet} />}
              </td>
              <td className="t">{r.delegated?.busy ?? '—'}</td>
              <td className="t">{r.delegated?.waiting ?? '—'}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
};

// TurnsAtOnce is one machine's turns at once: the number, which the person
// may change (1 to 64), and Default, which returns it to the machine's own
// default (half its CPUs, 2 to 8). Each save is one PUT; a refusal shows the
// API's words.
export const TurnsAtOnce: React.FC<{ r: RunnerInfo; set?: (id: string, n: number | null) => Promise<unknown>; onSet?: () => void }> = ({ r, set, onSet }) => {
  const cap = r.capacity;
  const [text, setText] = useState(cap === undefined ? '' : String(cap));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // A newer read moves the number while nothing is typed; an unsaved edit is
  // kept and notes that the stored value changed.
  const [base, setBase] = useState(cap);
  const [storedChanged, setStoredChanged] = useState(false);
  useEffect(() => {
    if (cap !== base) {
      const clean = text.trim() === String(base ?? '');
      setBase(cap);
      if (clean) {
        setText(cap === undefined ? '' : String(cap));
        setStoredChanged(false);
      } else {
        setStoredChanged(true);
      }
    }
  }, [cap, base, text]);
  if (cap === undefined) return <span className="dim">—</span>;
  if (!set) {
    return <span className="t">{cap}</span>;
  }
  const n = Number(text.trim());
  const bad = !/^\d+$/.test(text.trim()) || n < 1 || n > 64;
  const changed = text.trim() !== String(cap);
  const send = (v: number | null) => {
    setBusy(true);
    setErr(null);
    set(r.id, v).then(
      () => {
        setBusy(false);
        setStoredChanged(false);
        onSet?.();
      },
      (e: unknown) => {
        setBusy(false);
        setErr(e instanceof Error ? e.message : String(e));
      }
    );
  };
  const reset = () => {
    setText(String(cap));
    setErr(null);
    setStoredChanged(false);
  };
  return (
    <span className="rn-atonce">
      <input
        type="text"
        inputMode="numeric"
        className="pg-num"
        aria-label={`Turns at once on ${r.name}`}
        placeholder={String(cap)}
        value={text}
        disabled={busy}
        onChange={(e) => {
          setText(e.target.value);
          setErr(null);
          if (e.target.value.trim() === String(cap)) setStoredChanged(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && changed && !bad) send(n);
        }}
      />
      <SaveReset
        dirty={changed}
        saving={busy}
        canSave={!bad}
        onSave={() => send(n)}
        onReset={reset}
        small
        hideCleanSave
        saveClassName="rn-atonce-save"
        resetClassName="rn-atonce-reset"
      />
      {!changed && r.capacity_set && (
        <Button kind="link" className="rn-atonce-default" disabled={busy} onClick={() => send(null)} title="Half its CPUs, 2 to 8">
          Default
        </Button>
      )}
      {changed && storedChanged && !err && (
        <Notice kind="warn" inline>
          Stored value changed ({cap}).
        </Notice>
      )}
      {changed && bad && (
        <Notice kind="error" inline>
          1 to 64.
        </Notice>
      )}
      {err && (
        <Notice kind="error" inline>
          {err}
        </Notice>
      )}
    </span>
  );
};

// The listed machine a waiting sign-in names, if any: approving it moves
// that machine to the new sign-in.
export function movedBy(p: PendingMachine, runners: RunnerInfo[]): RunnerInfo | undefined {
  return p.machine ? runners.find((r) => r.id === p.machine || r.machine === p.machine) : undefined;
}

// The machines waiting for approval, as rows above the runners.
const PendingList: React.FC<{ pending: PendingMachine[]; runners: RunnerInfo[]; selected?: string; onSelect: (id: string) => void }> = ({
  pending,
  runners,
  selected,
  onSelect,
}) => (
  <div className="runners rn-pending" aria-label="Waiting for approval">
    <div className="pg-ctl-h">Waiting for approval</div>
    {pending.map((p) => {
      const on = selected === p.id;
      const moves = movedBy(p, runners);
      return (
        <button
          type="button"
          key={p.id}
          className={`prow pick runner pending${on ? ' on' : ''}`}
          data-pending={p.id}
          aria-current={on}
          title={p.machine ?? p.id}
          onClick={() => onSelect(p.id)}
        >
          <span className="pr-n">
            <span>
              <i className="rn-dot pending" aria-label={STATE.waiting} />
              {p.name}
            </span>
          </span>
          <span className="pr-m2">
            {STATE.waiting}
            <Sep />
            asked {formatAgo(p.asked) || 'now'}
            {moves && (
              <>
                <Sep />
                moves {moves.name}
              </>
            )}
          </span>
        </button>
      );
    })}
  </div>
);

// One waiting machine: what it reported, and Approve with its code, or Refuse.
const PendingDetail: React.FC<{ p: PendingMachine; moves?: RunnerInfo; actions?: RunnerActions; onDone: () => void }> = ({ p, moves, actions, onDone }) => {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const act = (f: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    f().then(
      () => onDone(),
      (e: unknown) => {
        setBusy(false);
        setErr(e instanceof Error ? e.message : String(e));
      }
    );
  };
  return (
    <>
      <ColHead
        title={
          <>
            <i className="rn-dot pending" />
            {p.name}
          </>
        }
        sub="waiting for approval"
      />
      <div className="colbody pg-body">
        <p className="pg-note">
          This machine ran <code>agentbus join</code>. It takes no work until you approve it. Type the code it shows.
        </p>
        <table className="grid pg-kv">
          <tbody>
            {p.machine && (
              <tr>
                <td>Machine</td>
                <td>
                  <code>{p.machine}</code>
                  {moves && (
                    <>
                      {' '}
                      <Sep /> listed as {moves.name}: approving moves it to this sign-in
                    </>
                  )}
                </td>
              </tr>
            )}
            <tr>
              <td>OS</td>
              <td>{p.os ? <span className="rn-chip">{[p.os, p.arch].filter(Boolean).join(' ')}</span> : <span className="dim">not reported</span>}</td>
            </tr>
            <tr>
              <td>Labels</td>
              <td>{p.labels.length ? p.labels.map((l) => <span key={l} className="rn-chip">{l}</span>) : <span className="dim">none</span>}</td>
            </tr>
            <tr>
              <td>Asked</td>
              <td>
                {new Date(p.asked).toLocaleString()} <Sep /> waits until {new Date(p.expires).toLocaleTimeString()}
              </td>
            </tr>
          </tbody>
        </table>
        {actions && (
          <form
            className="rn-approve"
            onSubmit={(e) => {
              e.preventDefault();
              if (code.trim()) act(() => actions.approve(p.id, code.trim()));
            }}
          >
            <label>
              Code shown on the machine{' '}
              <input
                aria-label="Code shown on the machine"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="XXXX-XXXX"
                autoComplete="off"
                spellCheck={false}
                maxLength={16}
              />
            </label>{' '}
            <Button kind="secondary" className="rn-refuse" disabled={busy} onClick={() => act(() => actions.refuse(p.id))}>
              Refuse
            </Button>{' '}
            <Button kind="primary" type="submit" className="rn-approve-go" disabled={busy || !code.trim()}>
              {busy ? 'Approving…' : 'Approve'}
            </Button>
          </form>
        )}
        {err && <Notice kind="error">{err}</Notice>}
      </div>
    </>
  );
};

// What RunnerDetail shows of the runner's workspaces, from the tab's one read.
interface RunnerWorkspaces {
  rows: WorkspaceRow[];
  error: string | null;
  folders?: FolderInfo[];
  close: (workspace: string) => Promise<CloseState>;
  closing: ReadonlySet<string>;
  taskOf?: (workspace: string) => string | undefined;
  stalled?: ReadonlyMap<string, number>;
  onClosing: (workspace: string) => void;
  outcome?: (workspace: string, event: string) => Promise<WorkspaceOutcome>;
  onClosed?: (workspace: string, ok: boolean) => void;
}

// overlayWords is the machine's answer on overlay copies, read only.
function overlayWords(o: boolean | string | undefined): string | undefined {
  if (o === true) return 'yes';
  if (o === false) return 'no';
  return o || undefined;
}

const RunnerDetail: React.FC<{
  r: RunnerInfo;
  actions?: RunnerActions;
  onDone: () => void;
  folders: FolderInfo[];
  workspaces?: RunnerWorkspaces;
  commands?: { list: ApiCommand[]; taskOf?: (workspace: string) => string | undefined; stop?: (id: string) => Promise<'stopping' | 'not-running'> };
}> = ({ r, actions, onDone, folders, workspaces, commands }) => {
  const connector = r.role === 'connector';
  // Remove asks first: its sessions take no more turns after it.
  const [asking, setAsking] = useState(false);
  useEffect(() => setAsking(false), [r.id]);
  const remove = async () => {
    if (!actions) return;
    await actions.remove(r.id);
    onDone();
  };
  const chips = (xs: string[], none: string) =>
    xs.length ? xs.map((x) => <span key={x} className="rn-chip">{x}</span>) : <span className="dim">{none}</span>;
  const overlay = overlayWords(r.copies?.overlay);
  return (
    <>
    <ColHead
      title={
        <>
          <i className={`rn-dot ${r.online ? 'online' : 'offline'}`} />
          {r.name}
        </>
      }
      sub={connector ? 'connector' : 'machine'}
    />
    <div className="colbody pg-body rn-detail" data-runner={r.id}>
      <div className="tab-sum">
        <b className={r.online ? 'ok' : 'dim'}>{r.online ? STATE.online : STATE.offline}</b>
        {/* Online says it was seen in the last minute. */}
        {!r.online && (
          <>
            <Sep />
            last seen {formatAgo(r.last_seen) || 'never'}
          </>
        )}
        {r.reported_at && (
          <>
            <Sep />
            reported {formatAgo(r.reported_at) || 'now'}
          </>
        )}
      </div>
      {r.older_protocol ? (
        <Notice kind="error">This machine runs an older AgentBus. It takes no work until it is updated there.</Notice>
      ) : null}
      {connector && (
        <p className="pg-note">
          A connector from before 0.5. It takes no work. Run <code>agentbus runner</code> on this machine instead.
        </p>
      )}
      {!connector && r.harnesses.length > 0 && (
        <table className="grid rn-harnesses" aria-label="CLIs">
          <thead>
            <tr>
              <th>CLI</th>
              <th>Version</th>
              <th title="The CLI's own login on this machine, which a plan turn uses">Login</th>
              <th>Since</th>
            </tr>
          </thead>
          <tbody>
            {r.harnesses.map((h) => {
              const login = loginOf(h);
              return (
                <tr key={h.name} className={h.found ? '' : 'off'} data-harness={h.name}>
                  <td>{harnessName(h.name)}</td>
                  <td className="t">{h.found ? h.version || '—' : <span className="dim">not installed</span>}</td>
                  <td className={login === 'yes' ? 'ok' : login === 'no' || login === 'ineligible' ? 'bad' : 'dim'}>
                    {!(h.found || h.login) ? '—' : login === 'ineligible' ? ineligibleWords(h.name) : cantCheck(h) ? "can't check" : login}
                    {login === 'unknown' && !cantCheck(h) && h.reason && h.reason !== 'not_installed' && <span className="dim"> · {reasonWords(h.reason)}</span>}
                  </td>
                  <td className="t">{h.since ? formatAgo(h.since) || 'now' : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <table className="grid pg-kv">
        <tbody>
          {!connector && (overlay || r.copies?.overlay_why) && (
            <tr data-key="copies.overlay">
              <td>Overlay copies</td>
              <td>
                {overlay ?? <span className="dim">not reported</span>}
                {r.copies?.overlay_why && <span className="dim"> · {r.copies.overlay_why}</span>}
              </td>
            </tr>
          )}
          <tr>
            <td>OS</td>
            <td>{r.os ? chips([[r.os, r.arch].filter(Boolean).join(' ')], '') : <span className="dim">not reported yet</span>}</td>
          </tr>
          {r.inventory?.cpus ? (
            <tr>
              <td>CPUs</td>
              <td className="t">{r.inventory.cpus}</td>
            </tr>
          ) : null}
          <tr>
            <td>Labels</td>
            <td>{chips(r.labels, 'none')}</td>
          </tr>
          {r.enrolled && (
            <tr>
              <td>Enrolled</td>
              <td>{new Date(r.enrolled).toLocaleString()}</td>
            </tr>
          )}
          {r.machine && (
            <tr>
              <td>Machine</td>
              <td>
                <code>{r.machine}</code>
              </td>
            </tr>
          )}
          {r.id !== r.machine && (
            <tr>
              <td>Id</td>
              <td>
                <code>{r.id}</code>
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {!connector && folders.length > 0 && (
        <>
          <div className="sub-h">How each folder is copied</div>
          <table className="grid rn-folders" aria-label="Folders">
            <thead>
              <tr>
                <th>Folder</th>
                <th>Method</th>
                <th>Last used</th>
              </tr>
            </thead>
            <tbody>
              {folders.map((f) => (
                <tr key={f.ref} data-folder={f.ref}>
                  <td title={f.ref}>{f.name}</td>
                  <td>
                    {f.missing ? (
                      <span className="dim">folder missing</span>
                    ) : (
                      <>
                        {f.method || <span className="dim">not reported</span>}
                        {f.fallback && <span className="dim"> · else {f.fallback}</span>}
                        {f.reason && <span className="dim"> · {reasonWords(f.reason)}</span>}
                      </>
                    )}
                  </td>
                  <td className="t">{f.used ? formatAgo(f.used) || 'now' : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {workspaces && (
        <>
          {workspaces.error && <Notice kind="error">{workspaces.error}</Notice>}
          {commands && <CommandsTable commands={commands.list} taskOf={commands.taskOf} onStop={commands.stop} />}
          <WorkspacesTable rows={workspaces.rows} taskOf={workspaces.taskOf} folders={workspaces.folders} close={workspaces.close} closing={workspaces.closing} stalled={workspaces.stalled} onClosing={workspaces.onClosing} outcome={workspaces.outcome} onClosed={workspaces.onClosed} />
        </>
      )}
      {actions && !r.online && (
        <p className="rn-remove">
          <Button kind="secondary" className="rn-remove-go" onClick={() => setAsking(true)}>
            Remove
          </Button>{' '}
          <span className="dim">Offline. Remove takes it off this list.</span>
        </p>
      )}
      {asking && (
        <ConfirmDialog
          className="rn-remove-ask"
          title={`Remove ${r.name}?`}
          line="It gets no more work, and its sessions take no more turns. Its record stays."
          action="Remove"
          busyAction="Removing…"
          onConfirm={remove}
          onClose={() => setAsking(false)}
        />
      )}
    </div>
    </>
  );
};

// Queue is the turns still waiting for a runner, and those running now: two
// groups, each under its heading.
const Queue: React.FC<{ queue?: { turns: ApiTurn[]; error: string | null; titleOf?: (session: string) => string | undefined } }> = ({ queue }) => {
  const now = useNow(!!queue?.turns.some((t) => t.state === 'submitted' && t.not_before));
  if (!queue) return <p className="empty rn-queue-all">This service keeps no queue.</p>;
  const waiting = queue.turns.filter((t) => t.state === 'submitted');
  const running = queue.turns.filter((t) => turnAtWork(t.state));
  // A queue view is built from GET /turns, which carries facts only. It names
  // a turn by its session (its title from GET /sessions where the cockpit has
  // it, else the id) and its agent, never the turn's prompt or reply.
  const what = (t: ApiTurn) => (
    <>
      <span className="rn-prompt">{queue.titleOf?.(t.session) || t.session}</span>
      <div className="note">
        {t.agent ? harnessName(t.agent) : 'agent'}
        {t.number ? ` · turn ${t.number}` : ''}
        {' · '}
        <code>{t.session}</code>
      </div>
    </>
  );
  return (
    <div className="rn-queue-all">
      {queue.error && <Notice kind="error">{queue.error}</Notice>}
      <div className="pg-ctl-h">Waiting</div>
      {waiting.length > 0 ? (
        <table className="grid rn-queue" aria-label="Waiting">
          <thead>
            <tr>
              <th>Turn</th>
              <th>Why it waits</th>
              <th>Asked</th>
            </tr>
          </thead>
          <tbody>
            {waiting.map((t) => (
              <tr key={t.id} data-turn={t.id}>
                <td>{what(t)}</td>
                <td className="dim">
                  {waitWord(waitOf(t), now) ?? (t.ahead ? `${plural(t.ahead, 'earlier turn')} of its session` : 'for a free runner')}
                </td>
                <td className="t">{formatAgo(t.asked) || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="empty">No turns waiting.</p>
      )}
      <div className="pg-ctl-h">Running now</div>
      {running.length > 0 ? (
        <table className="grid rn-queue" aria-label="Running">
          <thead>
            <tr>
              <th>Turn</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            {running.map((t) => (
              <tr key={t.id} data-turn={t.id}>
                <td>{what(t)}</td>
                <td className="t">{formatAgo(t.started) || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="empty">No turns running.</p>
      )}
    </div>
  );
};
