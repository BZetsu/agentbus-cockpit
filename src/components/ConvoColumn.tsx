import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatElapsed, liveStatus, LiveTurn, RUNNER_WAIT_MS, steadyNow } from '../data/liveStatus';
import { harnessName, neverStarted, turnNotes } from '../data/turns';
import { CockpitEvent, Level, modeOf, QueuedTurn, SavedAgent, SessionDetail, SessionEventsOptions, ShellRun, Started, Turn, TurnOrigin, WorkspaceMode } from '../types';
import { useNow } from '../utils/useNow';
import { Markdown } from './Markdown';
import { clip, formatCost, formatTokens, stateLabel, turnStateClass } from '../utils/format';
import { Cost } from './Cost';
import { folderLabel, sessionFolderRef, useFolders } from '../data/folders';
import { LiveLine } from './LiveLine';
import { doingLook, kindOf, nodeTitle, SHELL_HARNESS, toneOf, TreeNode, turnsBelow } from '../data/tree';
import { sessionAgent } from '../data/sessionAgent';
import { modeRefused } from '../data/agentMode';
import { bangLine, commandEnded, turnCommand } from '../data/commands';
import { TitleEdit } from './TitleEdit';
import { ArrowDownIcon, CopyButton, MODE_TIP, PencilIcon, SessionStatus } from './Icons';
import { CommandLine } from './CommandLine';
import { ApiCommand } from '../data/jobs';
import { ShellEntry } from './ShellEntry';
import { Button, KindPill } from './Controls';
import { waitWord } from '../data/waitWord';
import { stateTone, stateWord, turnAtWork, turnState, TurnState } from '../data/turnState';
import { deliveredResult, isReplyCard } from '../data/replies';
import { ArchiveRead } from '../data/lifecycle';
import { ArchivedNote } from './ArchivedNote';
import { ConfirmDialog } from './Dialog';
import { Notice } from './Notice';
import { PRODUCT, SESSION, STATE } from '../words';
import { formatDuration, formatWhen } from '../utils/format';
import { commandsAfter } from '../data/shell';
import { BackButton } from './BackButton';
import { TOO_BIG } from './Changes';
import { endTop, followsEnd, replyStartTop } from '../utils/autoscroll';
import { earlierTurns, turnTotal } from '../data/turnRows';
import { ListFeed, useListRead } from '../data/listEvents';
import { fromPerson, MessageState, notSteeredLine, senderName, steerNotes, steerOf } from '../data/steer';
import { breadcrumb, CrumbSession, shownAskers } from '../data/breadcrumb';

interface ConvoColumnProps {
  session: SessionDetail;
  selectedTurn: Turn | null;
  onSelectTurn: (turn: Turn) => void;
  // The selected level. While the panel is open on a turn or one of its
  // calls, that turn carries the mark; at the session level, and while the
  // panel is closed, nothing here does.
  level?: Level;
  panelOpen?: boolean;
  // The agent's name, for the message box.
  agentName?: string;
  // From the session's row: whether the service takes a next message, and
  // whether a run still holds the session open.
  resumable?: boolean;
  open?: boolean;
  // Given only when the source can continue sessions. Rejects with the API's
  // message. agent is the saved agent a new session's first message goes to
  // (defaultAgent); a session that has an agent keeps it, so its messages
  // name none and run on it. key is the
  // message's idempotency_key, which its turn carries. A message sent while
  // a turn runs is queued behind it: the answer says queued.
  onSend?: (prompt: string, agent: string | undefined, key: string) => Promise<Started | undefined | void>;
  // Opens a saved agent's dialog: the link on a send its mode refused.
  onOpenAgent?: (agent: SavedAgent) => void;
  // The service steers (data/steer.ts): a message to the agent of the running
  // turn goes to that turn as a note, so Send says Send, not Queue.
  steers?: boolean;
  // Reads where a message offered to the running turn stands (data/steer.ts).
  getMessage?: (session: string, message: string) => Promise<MessageState | null>;
  // Says when a sent message's turn changed; without it they are polled.
  feed?: ListFeed;
  // Finds a session by id in the list the cockpit holds, to show where this
  // one sits in the tree of asks (data/breadcrumb.ts). Absent: no breadcrumb.
  sessionOf?: (id: string) => CrumbSession | undefined;
  // Reads a queued message's turn by its id, so one that ends without
  // starting shows as failed rather than queued for good.
  queuedTurn?: (session: string, turn: string) => Promise<QueuedTurn>;
  // The source lists each turn's idempotency_key, so a sent message leaves
  // the list only when its own turn is listed. Without it, any newer turn
  // ends a message that is not failed.
  keyed?: boolean;
  // The session's pending messages, kept by the caller so they outlive a
  // switch to another session and back. Absent: kept here.
  pending?: Pending[];
  onPending?: (update: PendingUpdate) => void;
  // The session's turns the record lists as queued (GET /api/v0/turns lists
  // them first), whoever asked for them: another agent, a delivered result,
  // another browser. Shown with the browser's own just-sent messages, once each:
  // a message whose turn (or key) the record lists is the record's.
  queuedTurns?: QueuedRow[];
  // The saved agents, to name them. A session has one agent, fixed by its
  // first turn: the header names it. Each turn's header names the agent that
  // ran it.
  agents?: SavedAgent[];
  // The agent a new session (no turn yet) was started on: its first message
  // goes there.
  defaultAgent?: string;
  // The session's agent's sign-in dot, shown beside its name in the header.
  agentDot?: (agent: SavedAgent) => React.ReactNode;
  // The state of the session's latest turn (A2A names), from its row: shown
  // as an icon in the header. Absent from a service that does not send it.
  state?: TurnState;
  // A delivered answer's facts, for its reply card: the words of the ask it
  // answers when the cockpit has them. Absent: the card shows what the turn
  // itself carries.
  replyFacts?: (origin: TurnOrigin) => { ask?: string };
  // Given only when the source can stop a turn. Rejects with the API's message.
  onStop?: (turn: Turn) => Promise<void>;
  // Stops a queued message's turn before it starts (POST
  // /api/v0/turns/{id}/stop): its Cancel, and its Edit, which then puts the
  // text back in the box to send again. not-running: it started or ended
  // first. Absent: a queued message offers neither.
  onCancelQueued?: (turn: string) => Promise<'stopping' | 'not-running'>;
  // Told which turns are on screen or near it, as the chat scrolls, so their
  // text is read only then.
  onNearTurns?: (turns: string[]) => void;
  // The session has older turns than turnsList holds. onLoadOlder reads the
  // next older page; the chat asks for it as the person scrolls near the
  // top, and it settles when the read is done.
  older?: boolean;
  onLoadOlder?: () => Promise<void>;
  // The commands this session's turns handed to AgentBus (run_command): each
  // shows under the turn that asked, or at the foot when that turn is not on
  // screen. onStopCommand: absent, no Stop.
  // Stops a turn by its id (POST /api/v0/turns/{id}/stop): the Stop of a
  // row in Waiting on stops every turn under way in that session and below.
  onStopAsked?: (turn: string) => Promise<'stopping' | 'not-running'>;
  agentCommands?: ApiCommand[];
  // The message box takes the focus when this conversation opens: a new
  // session, whose first message is typed here.
  focusOnOpen?: boolean;
  onStopCommand?: (id: string) => Promise<'stopping' | 'not-running'>;
  // The turns the person asked to stop that have not ended yet.
  stopping?: ReadonlySet<string>;
  // Turns whose file changes a Discard dropped: each carries a small
  // "Discarded" mark. The record's own turn.discarded is folded in with this.
  discardedTurns?: ReadonlySet<string>;
  // Given only by a source that streams: the session's latest turn with its
  // events. A running turn then shows one live status line where its reply
  // will be. Recorded data has none, and its turns show as they are.
  live?: LiveTurn;
  // A prompt to put in the message box. It replaces the draft once, and is
  // then handed back with onPrefillTaken. The person edits it and presses
  // Send; nothing is sent by itself. Its agent is not used here: a session
  // keeps its one agent.
  prefill?: { session: string; text: string; agent?: string } | null;
  onPrefillTaken?: () => void;
  // What the person had typed in this session's box when they last left it,
  // kept by the caller so it outlives a switch to another session and back.
  // onDraftChange hands back each change. Absent: kept here only.
  savedDraft?: string;
  onDraftChange?: (sessionId: string, text: string) => void;
  // The sessions this session asked (ask_agent, review_turn, run_command)
  // that are still under way (data/tree.ts runningAsks): one level only. Each
  // is one line in Waiting on, above the message box, gone when its work
  // ends. Its link opens it, and it shows its own asks the same way.
  waits?: TreeNode[];
  // Opens another session: the one asked work runs in, from its running line
  // and from the turn that delivered its result. Without it, no link shows.
  onOpenSession?: (sessionId: string) => void;
  // Given when the source can name sessions: a new title for this one.
  // Rejects with the API's words.
  onRename?: (sessionId: string, title: string) => Promise<void>;
  // While the conversation has work not yet in the person's folder: how many
  // files, and Review, which opens the apply preview in the right panel.
  // tooBig: the copy has too many files to track, so no count and no Review.
  applyBar?: { count: number; onReview: () => void; tooBig?: boolean } | null;
  // approvals, when set, is the commands of this session waiting for a person,
  // shown at the top of the conversation (the ask approvals card).
  approvals?: React.ReactNode;
  // The session's "!" commands from before AgentBus 0.5, oldest first, shown
  // read-only between its turns. A "!" message now runs its line as a turn
  // of the shell agent in this session, shown as a command.
  commands?: ShellRun[];
  // Back to the Sessions column, on a narrow screen (src/columns.ts).
  onBack?: () => void;
  // True when the session is archived (hidden from the default list). The
  // convo still works and still takes a turn.
  archived?: boolean;
  // Given when the source can archive a session: Archive hides it from the
  // list, Unarchive shows it again. 'running' when the session has not
  // finished a turn on an older service yet. Rejects with the API's words.
  onArchiveSession?: (sessionId: string, archived: boolean) => Promise<'ok' | 'running'>;
  // What an archive does on this service (data/lifecycle.ts). Absent on one
  // where it only hides the session.
  archive?: ArchiveRead;
  // Asked at the click, so a service replaced since is not taken for the one
  // before it: true when an archive removes files, and Archive asks first.
  archiveRemoves?: () => Promise<boolean>;
  // A machine's name, by its con_ id.
  machineName?: (id: string) => string;
  // Given when the source keeps a record: Export saves the session's events
  // as one .jsonl file, reporting progress and stopping when the signal is
  // aborted. Rejects with the API's words.
  onExport?: (sessionId: string, opts: SessionEventsOptions) => Promise<void>;
  // On a narrow screen, whether another column (Sessions or a turn) is shown
  // in place of this one. A running export stops when the conversation is
  // hidden this way, as it does on unmount: its Cancel would be out of reach.
  hidden?: boolean;
}

// Why an archive could not be done: the session has no record yet.
export const ARCHIVE_RUNNING = 'This session has not finished a turn yet, so it cannot be archived. Try once a turn has ended.';

// What an archive does, in the one sentence its confirm says. Only the service
// knows, when it archives, whether another open session shares the copy, so the
// sentence is true either way. A Direct
// session runs in the person's folder, so it has no copy; it has a home of its
// own only in some cases (on a key, on a machine that is not Personal).
export const archiveLine = (direct: boolean) =>
  direct
    ? `This removes the ${SESSION}'s own home, if it has one, from every machine; its history stays.`
    : `This removes the ${SESSION}'s own home, and its copy unless another open ${SESSION} shares it, from every machine; its history stays.`;

// What Archive or Unarchive does, on hover. An archive from before 0.7.2
// (facts null) removed nothing, so its session comes back as it was; so does
// one whose copy stayed.
function archiveTip(archived: boolean, direct: boolean, archive?: ArchiveRead): string {
  if (!archived) return archive ? archiveLine(direct) : `Hide this ${SESSION} from the list (nothing is removed)`;
  const same = !archive || direct || archive.facts === null || archive.facts?.machines.some((m) => m.kept || m.error);
  return same ? `Show this ${SESSION} in the list again` : `Bring this ${SESSION} back with a fresh copy`;
}

// The name of the agent that ran a turn: its saved agent's, else its
// harness's. Empty when the turn names none.
export function turnAgentName(turn: Turn, agents?: SavedAgent[]): string {
  const id = turn.agentId ?? turn.agent;
  const saved = id ? agents?.find((a) => a.id === id) : undefined;
  if (saved) return saved.name;
  return turn.agent ? harnessName(turn.agent) : '';
}

// A turn header's agent and model, each said once. An agent's default name is
// its harness and model ("Codex · deepseek/deepseek-v4.1-flash"), so when the
// name's last part, or the whole name, is the turn's recorded model, the model
// shows once, as its own fact. The name comes back split at " · ", so the
// header can break between its parts.
export function turnHeadFacts(ranBy: string, model?: string): { agent: string[]; model?: string } {
  const agent = ranBy ? ranBy.split(' · ').filter((p) => p !== '') : [];
  if (model && agent.length > 0 && agent[agent.length - 1] === model) agent.pop();
  return { agent, model: model || undefined };
}

// A refusal of a message, for the screen: the agent named by its name, never
// its id, and without the API's pointer to its own routes.
export function refusalText(msg: string, agentId?: string, agentName?: string): string {
  let out = msg;
  if (agentId && agentName) out = out.split(agentId).join(agentName);
  return out.replace(/\s*\((?:GET|POST|PUT|PATCH|DELETE) \/api\/[^)]*\)/g, '').trim();
}

// Where a session runs, for the label in its header: a Direct session's
// folder (its last part, the whole on hover), or Copy or Sandbox. None when
// a Direct session names no folder.
export function sessionWhere(mode: WorkspaceMode, folder: string | undefined): { text: string; tip: string } | null {
  if (mode !== 'direct') return { text: mode === 'sandbox' ? 'Sandbox' : 'Copy', tip: MODE_TIP[mode] };
  if (!folder) return null;
  return { text: folder.replace(/\/+$/, '').split('/').pop() || folder, tip: `Works in ${folder} as it is` };
}

// The name of an agent an origin names: a saved agent's id, else a harness.
export function agentNameOf(id: string | undefined, agents?: SavedAgent[]): string {
  if (!id) return 'an agent';
  return agents?.find((a) => a.id === id)?.name ?? harnessName(id);
}

// A link to another session: the one asked work ran in, or the one that
// asked. Its text is the line it stands in for. Its click opens that session
// only, not the turn it sits in.
const OpenSessionLink: React.FC<{ session: string; onOpen: (id: string) => void; children: React.ReactNode }> = ({
  session,
  onOpen,
  children,
}) => (
  <Button
    kind="link"
    className="origin-link"
    data-session-link={session}
    onClick={(e) => {
      e.stopPropagation();
      onOpen(session);
    }}
  >
    {children}
  </Button>
);

// The line above a turn's message when the person did not type it: a
// delivered result names the agent that did the work, and is a link to the
// session it ran in, which is off the sessions list; an asked turn says so,
// and is a link back to the session that asked.
const OriginLine: React.FC<{ turn: Turn; agents?: SavedAgent[]; onOpenSession?: (id: string) => void }> = ({
  turn,
  agents,
  onOpenSession,
}) => {
  const o = turn.origin;
  if (!o) return null;
  const label =
    o.kind === 'result' ? (
      <>
        {'Result from '}
        <b>{agentNameOf(o.agent, agents)}</b>, sent by {PRODUCT}
      </>
    ) : (
      'Asked by another agent'
    );
  return (
    <div className="m-origin">
      {o.session && onOpenSession ? (
        <OpenSessionLink session={o.session} onOpen={onOpenSession}>
          {label}
        </OpenSessionLink>
      ) : (
        label
      )}
    </div>
  );
};

// A delivered answer as a reply card, never as the person's message: from
// which agent, which ask it answers, the asked turn's state, the result, and a link to
// the thread that answered. The card leaves out the prose AgentBus wraps the
// result in; the turn's own prompt still holds it all (the turn panel).
const ReplyCard: React.FC<{
  turn: Turn;
  agents?: SavedAgent[];
  files: { session: string; workspace?: string; folder?: string };
  ask?: string;
  onOpenSession?: (id: string) => void;
}> = ({ turn, agents, files, ask, onOpenSession }) => {
  const o = turn.origin!;
  const r = deliveredResult(turn.prompt);
  // The result names the asked turn's state ("finished", "failed (refused)"):
  // its first word reads in A2A's names, whichever the service wrote.
  const first = r.state?.split(/[\s(]/)[0] ?? '';
  const asked = turnState(first);
  const word = asked && r.state ? stateWord(asked) + r.state.slice(first.length) : r.state;
  const tone = asked ? stateTone(asked) : '';
  return (
    <div className="tcard reply-card" data-reply-to={o.replyTo} data-session-from={o.session}>
      <div className="reply-h">
        <span className="k">Reply</span>
        <span className="t">
          from <b>{agentNameOf(o.agent, agents)}</b>
          <span className="sep"> · </span>
          answers <span className="reply-ask">{ask ?? o.replyTo}</span>
        </span>
        {word && (
          <span className={`d ${tone}`} data-state={asked}>
            {word}
          </span>
        )}
      </div>
      {r.error && <div className="why">{r.error}</div>}
      {/* Its own class, not m-agent: the scroll to a turn's reply looks for
          m-agent, and the delivered result is the turn's message. */}
      {r.reply && (
        <div className="reply-body md-reply">
          <Markdown text={r.reply} files={files} />
        </div>
      )}
      {/* Only a preview of the result is loaded yet: say so, as a cut
          prompt does, until the whole one arrives. */}
      {turn.promptTruncated && <div className="reply-more">…</div>}
      {o.session && onOpenSession && (
        <div className="reply-foot">
          <OpenSessionLink session={o.session} onOpen={onOpenSession}>
            Open its {SESSION}
          </OpenSessionLink>
        </div>
      )}
    </div>
  );
};

// True when the page has text selected inside el: the click that ended a drag
// across a reply, say.
export function selectsText(el: Element): boolean {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel || sel.isCollapsed || sel.toString().trim() === '') return false;
  return (!!sel.anchorNode && el.contains(sel.anchorNode)) || (!!sel.focusNode && el.contains(sel.focusNode));
}

// The harnesses of the agents that wrote the changes being applied, for the
// Review note that warns when the reviewer shares one. applying is the
// preview's turns (every turn whose changes Apply would carry), not the
// latest turn: Review asks in the same session, so the latest turn may be a
// reviewer's. A turn not loaded adds nothing. Each turn's recorded harness,
// so a saved agent deleted since still counts; an older record without it is
// resolved through the saved agent that ran it.
export function authorHarnesses(
  turns: Turn[],
  applying: readonly string[],
  saved?: Pick<SavedAgent, 'id' | 'harness'>[]
): string[] {
  const out = new Set<string>();
  for (const t of turns) {
    if (!applying.includes(t.id) || t.agent === SHELL_HARNESS) continue;
    const h = t.agent || (t.agentId ? saved?.find((a) => a.id === t.agentId)?.harness ?? t.agentId : '');
    if (h) out.add(h);
  }
  return [...out];
}

// The text Edit puts back in the box for a queued message. A command goes
// back with its "!": one sent from this page kept it, and one read from the
// record holds only its line, so it gets it back whatever the line starts
// with ("!! false" was sent as the line "! false").
export function editText(p: Pick<Pending, 'prompt' | 'agent' | 'fromRecord'>): string {
  return p.agent === SHELL_HARNESS && p.fromRecord ? `!${p.prompt}` : p.prompt;
}

// The person's message from the moment it is sent until its turn arrives.
// A message sent and not yet a turn on screen: sending, queued behind the
// session's earlier turns, or accepted and waiting for its turn to show.
export interface Pending {
  key: string;
  prompt: string;
  turnsAtSend: number;
  // pending and delivered are steer's (data/steer.ts): offered to the running
  // turn as a note and not taken yet, or taken by deliveredTo. A message
  // the service had to run becomes submitted, then its turn.
  state: 'sending' | 'submitted' | 'accepted' | 'failed' | 'pending' | 'delivered';
  // The message's id (POST /api/v0/turns answers it), and its steer answer.
  message?: string;
  steer?: string;
  deliveredTo?: string;
  ahead?: number;
  // From the record: when it may start, and whether AgentBus queued it to go
  // on with a turn whose vendor could not be reached (data/waitWord.ts).
  notBefore?: string;
  retry?: boolean;
  // When the service answered queued, on the steady local clock (steadyNow).
  queuedAt?: number;
  // The turn's id, once the service answered.
  turn?: string;
  // Why it failed, in the API's words.
  error?: string;
  // Refused because the session gives more room than its agent's mode
  // (data/agentMode.ts): the agent, whose dialog the card links to.
  modeAgent?: string;
  // What it was sent with: the agent it named, if any.
  agent?: string;
  // A turn only the record lists (another agent's, a delivered result, another
  // browser's): not this browser's message.
  fromRecord?: boolean;
  // A turn only the record lists, whose prompt has not been read yet: Cancel
  // works, Edit waits for the text.
  promptLoading?: boolean;
  // Queued by AgentBus or another agent: shown in the queue, not editable.
  byOthers?: boolean;
  // A Cancel or Edit of it while queued is on its way.
  cancelling?: 'cancel' | 'edit';
  // Why a Cancel or Edit did not take, in plain words or the API's.
  cancelError?: string;
}

// An asked session's title is cut to this many characters on its line; the
// whole title is on hover.
const ASKED_TITLE_MAX = 48;
// A title cut to ASKED_TITLE_MAX at a word's end, with an ellipsis.
export function shortTitle(t: string): string {
  if (t.length <= ASKED_TITLE_MAX) return t;
  const cut = clip(t, ASKED_TITLE_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > ASKED_TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// How far off screen a turn's text is read ahead of it, in px.
const NEAR_PX = 800;
// Turns that come near the screen within this long are read in one batch.
export const NEAR_BATCH_MS = 50;
// How near the top of the turns held the view must come for the next older
// page to be read, in px: about a screen ahead, so it is there before the
// person reaches it.
const OLDER_PX = 1200;

// A queued message whose Cancel came after its turn started.
export const TOO_LATE = 'It had already started, so it was not cancelled.';

// A message that reached a running turn as a steer note: it stays a message,
// with no turn of its own, and reads "delivered to turn X", a link to that
// turn. A turn not held on screen is named by its id.
const DeliveredFoot: React.FC<{ into: string; turns: Turn[]; onOpen: (t: Turn) => void }> = ({ into, turns, onOpen }) => {
  const target = turns.find((t) => t.id === into);
  return (
    <div className="tb-foot">
      <span className="tb-state ok">
        {STATE.delivered} to{' '}
        {target ? (
          <Button kind="link" className="delivered-to" onClick={() => onOpen(target)}>
            turn {target.turnNumber}
          </Button>
        ) : (
          <code className="delivered-to">{into}</code>
        )}
      </span>
    </div>
  );
};

// One queued turn as the record lists it. prompt is read from the turn when
// the list has none (it carries facts only).
export interface QueuedRow {
  id: string;
  key?: string;
  agent?: string;
  ahead?: number;
  notBefore?: string;
  retry?: boolean;
  prompt?: string;
  // Asked by AgentBus (a delivered result) or another agent, not the person:
  // it shows in the queue, and the person may not edit or cancel it.
  byOthers?: boolean;
}

// An update of a session's pending messages.
export type PendingUpdate = (list: Pending[]) => Pending[];

// How often a queued message's turn is read, from a service whose stream does
// not say when it changes (data/listEvents.ts).
export const QUEUED_POLL_MS = 3000;

// Reads each id in turn. One that fails stops none of the others; the read as
// a whole then failed, so it is tried again.
async function eachOf(ids: string[], read: (id: string) => Promise<void>): Promise<void> {
  let failed: unknown;
  for (const id of ids) await read(id).catch((err) => (failed = err ?? new Error('failed')));
  if (failed !== undefined) throw failed;
}

// How long a message queued behind nothing waits before it says it waits for
// a runner (see liveStatus).
export { RUNNER_WAIT_MS };

// A key for one message: its turn carries it, so the message is matched to
// the turn that runs it.
export function messageKey(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `cockpit-msg-${rand}`;
}

// Why a session that is not running takes no next message. Only a session
// no run started (no turn names an agent) came from a terminal. One whose
// only turn failed never started, and says why.
export function cannotContinue(turns: Turn[]): string {
  if (turns.length > 0 && turns.every((t) => !t.agent)) return 'Started in a terminal. Continue it there.';
  if (turns.length === 1 && turns[0].state === 'failed') {
    const err = turns[0].error?.trim().replace(/\.$/, '');
    return `The first turn did not start${err ? `: ${err}` : ''}. Start a new ${SESSION}.`;
  }
  return `This ${SESSION} cannot take another message. Start a new one.`;
}

// The props of one turn in the conversation. Each is a plain value or one
// that keeps its identity while the person types, so TurnBlock renders a
// turn again only when something about that turn changed.
interface TurnBlockProps {
  turn: Turn;
  // The first turn shown: every other turn has a separator above.
  first: boolean;
  // The selection mark's classes, or ''.
  mark: string;
  agents?: SavedAgent[];
  // Where a reply's file links point: the session and its folder.
  files: { session: string; workspace?: string; folder?: string };
  // The turn's folder, given only when it is not the session's.
  folder?: string;
  // Whether the source streams (ConvoColumn's live is set).
  live: boolean;
  // The events a running turn's status is read from, and the clock for it.
  liveEvents?: CockpitEvent[];
  now: number;
  // The person asked to stop it, and a Discard dropped its changes.
  stopping: boolean;
  discarded: boolean;
  onSelect: (turn: Turn) => void;
  onOpenSession?: (sessionId: string) => void;
  onStopAsked?: (turn: string) => Promise<'stopping' | 'not-running'>;
  // Given only to the running turn the person can stop: its Stop, at the
  // right end of its status line.
  onStopTurn?: () => Promise<void>;
  // For a delivered answer: the ask it answers, when the cockpit has it.
  replyAsk?: string;
  // Tells the column which element shows the turn, for the scroll.
  register: (turn: string, el: HTMLDivElement | null) => void;
}

// One turn as the chat shows it: its header, prompt, replies and foot. What
// follows a turn (commands, refused messages) is the column's.
const TurnBlock = React.memo(function TurnBlock({
  turn,
  first,
  mark,
  agents,
  files,
  folder,
  live,
  liveEvents,
  now,
  stopping,
  discarded,
  onSelect,
  onOpenSession,
  onStopAsked,
  onStopTurn,
  replyAsk,
  register,
}: TurnBlockProps) {
  const detail = turn.detail;
  const calls = detail ? detail.modelCalls.length : turn.modelCalls;
  const lastCall = detail?.modelCalls[detail.modelCalls.length - 1];
  const model = detail ? lastCall?.requested.model : turn.model;
  // turn.reply is the one source of the turn's text: App fills it
  // from the single turn (its whole reply) first, then the events,
  // then the list. Opening the turn must not fall back to the events'
  // partial text over the single turn's whole reply.
  const answer = turn.reply;
  const answerCut = !detail && turn.replyTruncated;
  const notes = turnNotes(detail);
  // While the turn runs, one line stands where its reply will be:
  // it never grows. The reply replaces it once the last reply is in.
  const status = liveEvents && liveEvents.length > 0 ? liveStatus(liveEvents, now, turn.agent) : undefined;
  const showLive =
    live && turnAtWork(turn.state) && !(status && !status.running && answer) && !(status?.state === 'finishing' && answer);
  const replyIn = live && turnAtWork(turn.state) && !showLive;
  // The stream can have the next reply before the single-turn read catches
  // up. Keep the last recorded answer above the live step until that answer
  // is itself shown below. Event text can be shorter than the full reply.
  const answers = turn.answers ?? detail?.answers ?? [];
  const lastAnswer = answers.at(-1)?.text;
  const replyRecorded = lastAnswer === answer || (answers === detail?.answers && lastAnswer === detail.agentResponse);
  const showingLastAnswer = !showLive && answer && (!turnAtWork(turn.state) || replyRecorded);
  const earlierAnswers = showingLastAnswer ? answers.slice(0, -1) : answers;
  // The turn header's facts: the agent that ran the turn, the model
  // that made it (once, see turnHeadFacts), then its calls. A line
  // breaks between facts and between the parts of the agent's name,
  // never inside one.
  const head = turnHeadFacts(turnAgentName(turn, agents), model);
  // The running turn's Stop, the same control as a Waiting on row's. It is
  // never beside Send: a second click after a steer lands on Send's spot,
  // which can never stop the turn. A click on it does not open the turn.
  const stopSlot = onStopTurn ? (
    <span className="wait-stop-slot" onClick={(e) => e.stopPropagation()}>
      <WaitStop onStop={onStopTurn} stopping={stopping} />
    </span>
  ) : null;
  const facts = [
    head.agent.length > 0 ? (
      <i className="tb-agent">
        {head.agent.map((part, i) => (
          <React.Fragment key={i}>
            {i > 0 && <><span className="sep"> ·</span>{' '}</>}
            <span className="tb-fact">{part}</span>
          </React.Fragment>
        ))}
      </i>
    ) : null,
    head.model ? <i className="tb-model">{head.model}</i> : null,
    calls !== undefined ? <i className="tb-calls">{calls} {calls === 1 ? 'model call' : 'model calls'}</i> : null,
  ].filter((x): x is React.ReactElement => x !== null);

  // A turn of the shell agent (a "!" line) reads as a command: its
  // line, its state, and once it ended how, with its output.
  if (turn.agent === SHELL_HARNESS) {
    return (
      <>
        {!first && <div className="tsep" />}
        <div
          className="cmd-turn"
          data-turn={turn.id}
          ref={(el) => register(turn.id, el)}
        >
          <CommandLine c={turnCommand(turn)} onStop={onStopAsked} />
        </div>
      </>
    );
  }

  return (
    <>
      {!first && <div className="tsep" />}
      <div
        className={`tb pick ${mark}`}
        ref={(el) => register(turn.id, el)}
        onClick={(e) => {
          // A click that ends a text selection in this turn is the
          // person copying, not opening the turn. So is the second
          // or third click of a double or triple click.
          if (e.detail > 1 || selectsText(e.currentTarget)) return;
          onSelect(turn);
        }}
      >
        <div className="tb-h">
          <b>Turn {turn.turnNumber}</b>
          {facts.length > 0 && (
            <>
              {' '}
              <span>
                {facts.map((x, i) => (
                  <React.Fragment key={i}>
                    {i > 0 && <><span className="sep"> ·</span>{' '}</>}
                    {x}
                  </React.Fragment>
                ))}
              </span>
            </>
          )}
        </div>
        {isReplyCard(turn) ? (
          <ReplyCard turn={turn} agents={agents} files={files} ask={replyAsk} onOpenSession={onOpenSession} />
        ) : (
          <>
            <OriginLine turn={turn} agents={agents} onOpenSession={onOpenSession} />
            <div className={`m-user${turn.origin ? ' from-agent' : ''}`}>
              <div dir="auto" className={`bubble${turn.origin?.kind === 'result' ? ' delivered' : ''}`}>
                {turn.prompt}
                {turn.promptTruncated ? '…' : ''}
              </div>
            </div>
          </>
        )}

        {/* Messages that reached this turn as steer notes, each with its
            sender and message id, as the record holds them. */}
        {steerNotes(detail?.events ?? liveEvents).map((n) => (
          <div key={n.message} className="m-steer" data-message={n.message}>
            <div className="m-origin">
              Steer from <b>{senderName(n.from, agents)}</b>
              <span className="sep"> · </span>message <code>{n.message}</code>
            </div>
            <div className={`m-user${fromPerson(n.from) ? '' : ' from-agent'}`}>
              <div dir="auto" className="bubble">{n.text}</div>
            </div>
          </div>
        ))}

        {earlierAnswers.map((a, i) => (
          <React.Fragment key={i}>
            <div className="m-agent md-reply earlier">
              <Markdown text={a.text} files={files} />
              {/* An earlier reply is markdown too; copy its own source. */}
              {!turn.replyTruncated && (
                <div className="m-copy-row">
                  <CopyButton text={a.text} copiedLabel="Copied" />
                </div>
              )}
            </div>
            <div className="tb-foot">
              <span className="tb-stat">
                <time dateTime={a.time} title={new Date(a.time).toLocaleString()}>
                  {formatWhen(a.time)}
                </time>
              </span>
            </div>
          </React.Fragment>
        ))}

        {showLive && (
          <div className="m-live">
            {status ? (
              <LiveLine status={status} />
            ) : (
              <span className="live-line run">
                <i className="spin run-spin" aria-hidden />
                <span className="live-text">{STATE.working}</span>
              </span>
            )}
            {/* Stop sits at the right end of the status line. */}
            {stopSlot}
          </div>
        )}

        {answer && !showLive && (
          <div className={`m-agent md-reply${detail ? '' : ' preview'}`}>
            {/* The agent's reply is markdown, shown formatted. The turn panel keeps it raw. */}
            <Markdown text={answer} cut={answerCut} files={files} />
            {/* Copy the reply's markdown source, not the rendered HTML. Below
                the reply, so it never covers a fenced block's copy button;
                hidden while the reply is only the recorded preview. */}
            {!turn.replyTruncated && (
              <div className="m-copy-row">
                <CopyButton text={answer} copiedLabel="Copied" />
              </div>
            )}
          </div>
        )}

        {notes.replayErrors.map((msg, i) => (
          <Notice key={i} kind="error" className="turn-error">
            The earlier turns could not be replayed: {msg}
          </Notice>
        ))}

        <div className="tb-foot">
          {replyIn && !stopping && status?.running && status.state === 'finishing' ? (
            // The reply is in and the turn waits on something (a
            // background command, the agent's exit): the same line
            // the session card shows, in full, with its time.
            <LiveLine status={status} className="tb-live" />
          ) : (turn.state !== 'completed' || turn.stopped) && !(showLive && !stopping) && (
            <span
              className={`tb-state ${turnStateClass(turn)}`}
              title={turn.state === 'failed' && turn.error ? turn.error : undefined}
            >
              {turnAtWork(turn.state) && stopping ? STATE.stopping : replyIn ? STATE.finishing : stateLabel(turn)}
              {turn.state === 'failed' && !turn.stopped && turn.error ? ` · ${turn.error}` : ''}
            </span>
          )}
          {/* No live line yet (its events have not come): Stop sits by the
              foot's state instead. */}
          {!showLive && stopSlot}
          {(turn.discarded || discarded) && (
            <span className="tb-discarded" title="A Discard dropped this turn's changes">
              Discarded
            </span>
          )}
          <span className="tb-stat">
            {folder ? (
              <>
                <code className="tb-folder">{folder}</code> ·{' '}
              </>
            ) : null}
            {formatWhen(turn.endedAt) ? (
              <>
                <time dateTime={turn.endedAt} title={new Date(turn.endedAt!).toLocaleString()}>
                  {formatWhen(turn.endedAt)}
                </time>{' '}
                ·{' '}
              </>
            ) : null}
            {turn.durationMs !== undefined ? `${formatDuration(turn.durationMs)} · ` : ''}
            {formatTokens(turn.usage)} tokens
            {formatCost(turn.costUsd) ? (
              <>
                {' '}· <Cost usd={turn.costUsd} complete={turn.costComplete} />
              </>
            ) : null}
          </span>
        </div>
      </div>
    </>
  );
});

export const ConvoColumn: React.FC<ConvoColumnProps> = ({
  session,
  selectedTurn,
  onSelectTurn,
  level = 'turn',
  panelOpen = true,
  agentName,
  resumable,
  open,
  onSend,
  onOpenAgent,
  steers,
  getMessage,
  feed,
  sessionOf,
  onStop,
  onCancelQueued,
  onNearTurns,
  older,
  onLoadOlder,
  agentCommands,
  focusOnOpen,
  onStopCommand,
  onStopAsked,
  stopping,
  discardedTurns,
  live,
  prefill,
  onPrefillTaken,
  savedDraft,
  onDraftChange,
  agents,
  agentDot,
  defaultAgent,
  state,
  replyFacts,
  waits,
  onOpenSession,
  queuedTurn,
  keyed,
  pending: keptPending,
  onPending,
  queuedTurns,
  onRename,
  applyBar,
  approvals,
  commands,
  onBack,
  archived,
  onArchiveSession,
  archive,
  archiveRemoves,
  machineName = (id) => id,
  onExport,
  hidden = false,
}) => {
  // A turn's folder is shown when it is not the session's: by name when the
  // service lists its reference.
  const folders = useFolders();
  const sessionFolder = folderLabel(session.folder, sessionFolderRef(session), folders);
  const where = sessionWhere(modeOf(session), sessionFolder);
  const turnFolder = (t: Turn) => folderLabel(t.folder, t.folderRef, folders);
  const [draft, setDraft] = useState(savedDraft ?? '');
  useEffect(() => {
    onDraftChange?.(session.id, draft);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, session.id]);
  // The header's name is being edited.
  const [renaming, setRenaming] = useState(false);
  const [exporting, setExporting] = useState(false);
  // Events read so far while an export pages through the record.
  const [exported, setExported] = useState(0);
  const [exportError, setExportError] = useState<string | null>(null);
  // The running export's controller: Cancel aborts it, and so does leaving
  // the session or, on a narrow screen, its column, so a long read never keeps
  // going for a session not shown.
  const exportAbort = useRef<AbortController | null>(null);
  useEffect(() => () => exportAbort.current?.abort(), [session.id]);
  useEffect(() => {
    if (hidden) exportAbort.current?.abort();
  }, [hidden]);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [askArchive, setAskArchive] = useState(false);
  const direct = modeOf(session) === 'direct';
  // Where an archive removes files it asks once first. Unarchive, and an
  // archive that only hides the session, are direct toggles. 'running' means
  // the session has no record to carry the flag yet, shown inline.
  const doArchive = async () => {
    if (!onArchiveSession || archiving) return;
    setArchiving(true);
    setArchiveError(null);
    try {
      if (!archived && (await archiveRemoves?.())) {
        setAskArchive(true);
        return;
      }
      const r = await onArchiveSession(session.id, !archived);
      if (r === 'running') setArchiveError(ARCHIVE_RUNNING);
    } catch (err) {
      setArchiveError((err as Error).message);
    } finally {
      setArchiving(false);
    }
  };
  const doExport = async () => {
    if (!onExport || exporting) return;
    const ctl = new AbortController();
    exportAbort.current = ctl;
    setExporting(true);
    setExported(0);
    setExportError(null);
    try {
      await onExport(session.id, { signal: ctl.signal, onProgress: setExported });
    } catch (err) {
      // A cancel is the person's choice, not a failure: nothing to report.
      if (!ctl.signal.aborted) setExportError(`Export failed: ${(err as Error).message}`);
    } finally {
      if (exportAbort.current === ctl) exportAbort.current = null;
      setExporting(false);
    }
  };
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // The scroll container of the chat (#c-msgs) and the content inside it
  // (.c-in). The view follows the end of a streaming turn and repositions when
  // it ends; the rules are in utils/autoscroll.
  const msgsRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // Whether the view still follows the end. A scroll up by the person turns it
  // off; a scroll back to the end turns it on. The code's own scrolls to the
  // end land at the end, so they keep it on.
  const followRef = useRef(true);
  // Whether the newest message is out of view, so the jump-to-end button shows.
  const [awayFromEnd, setAwayFromEnd] = useState(false);
  const readEnd = () => {
    const el = msgsRef.current;
    if (el) setAwayFromEnd(!followsEnd(el));
  };
  // Each turn's block, by turn id, so a turn that just ended can be brought to
  // the top of the view.
  const turnEls = useRef(new Map<string, HTMLDivElement>());
  const registerTurn = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) turnEls.current.set(id, el);
    else turnEls.current.delete(id);
  }, []);
  // Where a reply's file links point, one object while the session is the same.
  const files = useMemo(
    () => ({ session: session.id, workspace: session.workspace, folder: session.folder }),
    [session.id, session.workspace, session.folder]
  );
  // The turns' callbacks, each one function for the column's life. The
  // caller may pass new ones on each of its renders; these call the latest,
  // so a caller's render that leaves the turns as they were renders none of
  // them again. One the caller does not give stays absent.
  const latest = useRef({ onSelectTurn, onOpenSession, onStopAsked });
  latest.current = { onSelectTurn, onOpenSession, onStopAsked };
  const selectTurn = useCallback((t: Turn) => latest.current.onSelectTurn(t), []);
  const openSessionOf = useCallback((id: string) => latest.current.onOpenSession?.(id), []);
  const stopAsked = useCallback(
    (id: string) => (latest.current.onStopAsked ? latest.current.onStopAsked(id) : Promise.resolve('not-running' as const)),
    []
  );
  // The running turn's Stop: one function for the column's life, calling the
  // latest stop (set below, once it is defined).
  const stopRef = useRef<() => Promise<void>>(async () => {});
  const stopLast = useCallback(() => stopRef.current(), []);
  const scrollToEnd = () => {
    const el = msgsRef.current;
    if (!el) return;
    el.scrollTop = endTop(el);
    setAwayFromEnd(false);
  };
  // Bring a turn's reply to the top of the view, its start first. Falls back to
  // the whole turn block when the reply is not on screen (an error, no reply).
  // The move is instant on purpose: an animation up from the end would, for its
  // first stretch, still read as being at the end, and a content growth caught
  // mid-animation would pin the view back to the bottom.
  const scrollReplyToTop = (turnId: string) => {
    const el = msgsRef.current;
    const turnEl = turnEls.current.get(turnId);
    if (!el || !turnEl) return;
    // The newest answer: a turn that answered more than once has earlier ones above it.
    const replies = turnEl.querySelectorAll<HTMLElement>('.m-agent');
    const reply = replies[replies.length - 1] ?? turnEl;
    const replyTop = el.scrollTop + (reply.getBoundingClientRect().top - el.getBoundingClientRect().top);
    el.scrollTop = replyStartTop(replyTop, el);
  };

  // The session's older turns, read a page at a time as the person scrolls up.
  // While a page is read, the first turn held is the anchor: where it sits in
  // the view is noted (again on every scroll meanwhile), and once the older
  // turns go in above it the view is moved by as much as they pushed it down,
  // so what the person reads stays still. A browser that anchors the scroll
  // itself has already done so, and the move is then nothing.
  const turnsHeld = session.turnsList;
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  const anchorRef = useRef<{ id: string; top: number } | null>(null);
  const topInView = (id: string): number | null => {
    const el = msgsRef.current;
    const turnEl = turnEls.current.get(id);
    return el && turnEl ? turnEl.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
  };
  const noteAnchor = () => {
    const id = turnsHeld[0]?.id;
    const top = id ? topInView(id) : null;
    anchorRef.current = id && top !== null ? { id, top } : null;
  };
  const loadOlder = () => {
    if (!older || !onLoadOlder || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    noteAnchor();
    onLoadOlder().finally(() => {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    });
  };
  const firstHeld = turnsHeld[0]?.id;
  useLayoutEffect(() => {
    const a = anchorRef.current;
    const el = msgsRef.current;
    if (!a || !el || a.id === firstHeld) return;
    anchorRef.current = null;
    const top = topInView(a.id);
    if (top !== null && top !== a.top) el.scrollTop += top - a.top;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstHeld]);
  // Turns too short to scroll give the person nothing to scroll up with:
  // read the next page at once. (A view with no height, as in a test, never
  // reads one by itself.)
  useEffect(() => {
    const el = msgsRef.current;
    if (!el || !older || el.clientHeight === 0) return;
    if (el.scrollHeight <= el.clientHeight) loadOlder();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [older, firstHeld]);

  // The person scrolled: follow the end again only once they are back at it.
  const onMsgsScroll = () => {
    const el = msgsRef.current;
    if (!el) return;
    // Near the top of the turns held: read the next older page.
    if (loadingOlderRef.current) noteAnchor();
    else if (older && el.clientHeight > 0 && el.scrollTop < OLDER_PX) loadOlder();
    followRef.current = followsEnd(el);
    setAwayFromEnd(!followRef.current);
    // The conversation never scrolls sideways: wide things scroll in their own
    // box. A browser can still shift it (a scrollIntoView, a text selection
    // dragged past the edge), so a sideways offset is put back at once.
    if (el.scrollLeft !== 0) el.scrollLeft = 0;
  };
  // The person asked for the newest message: go there and follow it again.
  const jumpToEnd = () => {
    followRef.current = true;
    scrollToEnd();
  };

  // While a turn runs, the content grows (a live line arrives, a queued message
  // is added, the reply lands); keep the end in view each time, unless the
  // person has scrolled up. It sticks only while a turn runs, so a height change
  // after the turn ended — a reply preview expanding to the full reply when the
  // turn is opened, an image loading — does not pull the view to the bottom.
  useEffect(() => {
    const el = msgsRef.current;
    const content = contentRef.current;
    if (!el || !content || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (followRef.current && runningNowRef.current !== null) el.scrollTop = endTop(el);
      readEnd();
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, []);

  // Sending scrolls the session to its newest message, the one just sent, and
  // starts following the end again.
  const [sentTick, setSentTick] = useState(0);
  useLayoutEffect(() => {
    if (!sentTick) return;
    followRef.current = true;
    scrollToEnd();
  }, [sentTick]);
  // The follow and reposition transitions, keyed on the newest turn's running
  // state, are further down: that state is read with the turns.

  // The message box grows with its text, wrapped lines too, up to its CSS
  // max-height (about ten lines), and then scrolls inside.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const fit = () => {
      el.style.height = 'auto';
      if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    // A width change rewraps the text.
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [draft]);
  // A passive effect, so it runs after a closing dialog gives the focus back.
  useEffect(() => {
    if (focusOnOpen) inputRef.current?.focus();
  }, [focusOnOpen]);
  useEffect(() => {
    if (!prefill || prefill.session !== session.id) return;
    setDraft(prefill.text);
    onPrefillTaken?.();
    inputRef.current?.focus();
  }, [prefill, session.id]);
  // Messages sent that are not yet turns on screen, oldest first.
  const [localPending, setLocalPending] = useState<Pending[]>([]);
  const pending = keptPending ?? localPending;
  const setPending = onPending ?? setLocalPending;
  const setPendingRef = useRef(setPending);
  setPendingRef.current = setPending;
  const [sendError, setSendError] = useState<string | null>(null);
  // The record's queued turns, as pending rows. The browser's own message for
  // a turn shows at once and is the same row as the record's turn: it keeps
  // its place and takes the record's place in line. Cancel and Edit state of
  // a row that is only the record's is kept here, by turn.
  const [recordUi, setRecordUi] = useState<Record<string, { cancelling?: 'cancel' | 'edit'; cancelError?: string; gone?: boolean }>>({});
  // How many turns the session has: the newest one's number. turnsList may
  // hold only the newest pages, so its length is not the count. A message
  // keeps the count it was sent at (turnsAtSend).
  const turnCount = turnTotal(session.turnsList);
  const recordRows: Pending[] = [];
  const ownTurn = new Set(pending.flatMap((p) => (p.turn ? [p.turn] : [])));
  const ownKey = new Set(pending.map((p) => p.key));
  for (const q of queuedTurns ?? []) {
    if (ownTurn.has(q.id) || (q.key && ownKey.has(q.key)) || session.turnsList.some((t) => t.id === q.id) || recordUi[q.id]?.gone) continue;
    recordRows.push({
      key: `turn:${q.id}`,
      prompt: q.prompt ?? '',
      promptLoading: q.prompt === undefined,
      turnsAtSend: turnCount,
      state: 'submitted',
      ahead: q.ahead,
      notBefore: q.notBefore,
      retry: q.retry,
      turn: q.id,
      agent: q.agent,
      fromRecord: true,
      byOthers: q.byOthers,
      cancelling: recordUi[q.id]?.cancelling,
      cancelError: recordUi[q.id]?.cancelError,
    });
  }
  const queuedById = new Map((queuedTurns ?? []).map((q) => [q.id, q]));
  // A message the browser marked failed (the service took it but its answer
  // did not come back) that the record lists as queued by its key is that
  // queued turn: it shows as queued, with the turn's id and place in line,
  // and keeps its own prompt. Cancel works on it; sending it again would not.
  const queuedByKey = new Map((queuedTurns ?? []).flatMap((q) => (q.key ? [[q.key, q] as const] : [])));
  // One queue, in the record's order (asked time, as the turn list gives it):
  // each queued turn once, whoever asked for it. The person's own message for a
  // turn is the same row, kept as the browser holds it. A message the record
  // does not list yet (just sent, or failed) goes at the end.
  const asOwn = (p: Pending): Pending => {
    const q = p.state === 'failed' && !p.turn ? queuedByKey.get(p.key) : undefined;
    if (q && !session.turnsList.some((t) => t.id === q.id)) return { ...p, state: 'submitted', turn: q.id, ahead: q.ahead, notBefore: q.notBefore, retry: q.retry, error: undefined, queuedAt: undefined };
    const listed = p.state === 'submitted' && p.turn ? queuedById.get(p.turn) : undefined;
    return listed ? { ...p, ahead: listed.ahead, notBefore: listed.notBefore, retry: listed.retry } : p;
  };
  const ownByTurn = new Map<string, Pending>();
  for (const p of pending) {
    const m = asOwn(p);
    if (m.turn && queuedById.has(m.turn)) ownByTurn.set(m.turn, m);
    else if (p.state !== 'failed' || !p.turn) {
      const q = (queuedTurns ?? []).find((x) => x.key && x.key === p.key);
      if (q) ownByTurn.set(q.id, m);
    }
  }
  const recordById = new Map(recordRows.map((r) => [r.turn!, r]));
  const inQueue = new Set<Pending>();
  const queueOrder: Pending[] = [];
  for (const q of queuedTurns ?? []) {
    const row = ownByTurn.get(q.id) ?? recordById.get(q.id);
    if (row && !inQueue.has(row)) {
      inQueue.add(row);
      queueOrder.push(row);
    }
  }
  const shownPending = [...queueOrder, ...pending.map(asOwn).filter((p) => ![...ownByTurn.values()].some((o) => o.key === p.key))];

  // A pending copy goes once its turn is listed: the turn that carries its
  // key, or, from a source that keeps no keys, any turn newer than the send.
  // A failed one stays, with Retry and Edit, until the person acts on it.
  const keys = session.turnsList.map((t) => t.key).filter(Boolean).join('\n');
  const turnIds = session.turnsList.map((t) => t.id).join('\n');
  useEffect(() => {
    const listed = new Set(session.turnsList.map((t) => t.key).filter(Boolean));
    const ids = new Set(session.turnsList.map((t) => t.id));
    setPending((list) => {
      // A message whose own turn is listed goes in any state: a failed copy
      // whose request did get through is not left beside its turn. Its turn is
      // known by its key, or by the id the service answered with.
      const next = list.filter((p) =>
        // A delivered message is final and has no turn of its own: no listed
        // turn is ever it, not even the id it would have taken.
        p.state === 'delivered'
          ? true
          : p.turn && ids.has(p.turn)
            ? false
            : keyed
              ? !listed.has(p.key)
              : // One still offered to the working turn waits for its poll to say
                // whether it was delivered or runs; a newer turn is not it.
                p.state === 'failed' || p.state === 'pending' || turnCount <= p.turnsAtSend
      );
      return next.length === list.length ? list : next;
    });
  }, [turnCount, keys, keyed, turnIds]);

  // The events a running turn's status is read from: its loaded events, or
  // the stream's copy of the session's latest turn.
  const liveEventsOf = (turn: Turn) =>
    live === undefined || !turnAtWork(turn.state) ? undefined : turn.detail?.events ?? (live?.turn === turn.id ? live.events : undefined);
  const anyRunning = live !== undefined && session.turnsList.some((t) => turnAtWork(t.state));
  const now = useNow(
    anyRunning ||
      (waits ?? []).length > 0 ||
      (agentCommands ?? []).some((c) => c.state === 'working') ||
      shownPending.some((p) => p.state === 'submitted' && (!p.ahead || p.notBefore))
  );

  const lastTurn = session.turnsList[session.turnsList.length - 1];
  const lastState = lastTurn?.state;
  // The scroll is driven by one signal only: the id of the turn that is running,
  // or null. The turn list is authoritative and a turn never returns to running
  // once it ends, so a start and an end are read cleanly from it. Turns run one
  // at a time, so there is at most one; it is found by state, not taken as the
  // last turn, since a queued turn can sit after the running one. The reply
  // text, the live status and whether `live` is set are all deliberately left
  // out — each flickers within a turn (an intermediate call returns text, a tool
  // follows it, the stream resets and repopulates), and reading a scroll off any
  // of them moved the view mid-turn.
  const runningId = session.turnsList.find((t) => turnAtWork(t.state))?.id ?? null;
  const prevRunningRef = useRef<string | null>(runningId);
  // The observer reads this: it follows the end only while a turn runs, so a
  // reply that grows after its turn ended (a preview expanding to the full
  // reply when the turn is opened, an image loading) is never pinned down. The
  // layout effects below keep it in step before any observer callback fires.
  const runningNowRef = useRef<string | null>(runningId);

  // A switch to another session shows its latest message and follows its end.
  useLayoutEffect(() => {
    followRef.current = true;
    scrollToEnd();
    // Adopt the new session's running turn without treating it as a start or an
    // end: the transitions below are within one shown session.
    runningNowRef.current = runningId;
    prevRunningRef.current = runningId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);

  // A turn that starts (Send, a switch to a running session, Ask's Allow)
  // follows its end. A turn that ends brings its reply's start to the top —
  // but only if the person was still at the end; if they had scrolled up to
  // read, they are left where they are. A layout effect, so it runs before the
  // content observer's callback for the same frame.
  useLayoutEffect(() => {
    const prev = prevRunningRef.current;
    if (runningId && runningId !== prev) {
      followRef.current = true;
      scrollToEnd();
    } else if (!runningId && prev && followRef.current) {
      scrollReplyToTop(prev);
    }
    runningNowRef.current = runningId;
    prevRunningRef.current = runningId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningId]);

  // A message sent while a turn runs is queued behind it, so a running turn
  // never blocks Send. Only a session the service cannot continue does.
  const active = shownPending.filter((p) => p.state !== 'failed' && p.state !== 'delivered').length;
  const turnRunning = active > 0 || turnAtWork(lastState) || !!open;
  const why = !turnRunning && !resumable ? cannotContinue(session.turnsList) : null;
  const canSend = !!onSend && why === null;
  // Stop shows on the running turn whenever it can be stopped, whatever its
  // status line says (starting, working, waiting on a background command or
  // on its asks, holding for approval, no live events yet). One condition:
  // the turn is at work and a run started it (it names its agent: the
  // service refuses any other). It is the running turn, not the last one: a
  // queued message's turn can sit after it, and has its own Cancel.
  const stopTarget = session.turnsList.find((t) => turnAtWork(t.state));
  const lastStopping = !!stopTarget && !!stopping?.has(stopTarget.id);
  // While the last turn runs, Stop shows on its status line. Send reads
  // Queue when the message will wait behind the running turn, or Send where
  // it goes to that turn as a note (steer, below).
  const busy = active > 0 || turnAtWork(lastState);
  const canStop = !!onStop && !!stopTarget?.agent;

  const stop = async () => {
    if (!stopTarget || lastStopping) return;
    setSendError(null);
    try {
      await onStop!(stopTarget);
    } catch (err) {
      setSendError((err as Error).message);
    }
  };
  stopRef.current = stop;

  // The session's one agent (0.6.14): the saved agent its first turn named,
  // else its latest turn's, else the one a new session was started on. A
  // message names it only while the session has no turn yet; after that the
  // service runs every message on the session's agent.
  // The breadcrumb's parts (data/breadcrumb.ts), walked once per change of
  // the session or the list it is read from; never a request.
  const crumbs = useMemo(
    () => (sessionOf ? breadcrumb({ id: session.id, title: session.title, origin: session.origin }, sessionOf) : []),
    [session.id, session.title, session.origin, sessionOf]
  );
  // The session's own agent, from its row (data/sessionAgent.ts). A message
  // names the agent only while the session has none yet.
  const own = sessionAgent(session, session.turnsList).id;
  const ownAgent = own || defaultAgent || '';
  const firstMessageAgent = own === '' ? defaultAgent || undefined : undefined;
  const ownSaved = agents?.find((a) => a.id === ownAgent);
  const nextName = ownSaved?.name;

  // Steer (data/steer.ts): the service gives a message to the running turn
  // as a note when that turn runs on the session's agent, and the cockpit
  // sends as always. The button says which: Send when it steers, Queue when
  // it will wait. A "!" line, a running command, or agy queues; agy says why.
  const runningTurn = session.turnsList.find((t) => turnAtWork(t.state));
  // The harness a message to this session runs on, to name it in a why line.
  const ownHarness = ownSaved?.harness ?? runningTurn?.agent;
  const steer = steerOf({
    steers: !!steers,
    running: runningTurn,
    agent: ownAgent,
    command: bangLine(draft) !== null,
    text: draft,
  });
  const sendLabel = busy && !steer.steer ? 'Queue' : 'Send';
  const noSteer = draft.trim() !== '' ? steer.why : undefined;

  // Sends one message. A failed one stays on screen with the API's words
  // and Edit, which puts it back in the box to send anew, so no prompt is
  // lost. There is no automatic retry: a request whose answer was lost may
  // have run, and only the person can tell.
  //
  // A session has one agent (0.6.14): its messages run on it. A new
  // session's first message names the agent it was started on. The service
  // reads that agent as it is now; one removed since is refused in the
  // service's words, shown on the message.
  //
  // A message that starts with "!" is a command line: the rest runs as a turn
  // of the shell agent in this session, in its workspace, queued behind its
  // turns like any message. It needs no agent picked. The message keeps its
  // "!", so Edit puts it back as it was typed.
  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const prompt = draft;
    const line = bangLine(prompt);
    if (!canSend || prompt.trim() === '') return;
    const p: Pending = {
      key: messageKey(),
      prompt,
      turnsAtSend: turnCount,
      state: 'sending',
      agent: line !== null ? SHELL_HARNESS : firstMessageAgent,
    };
    setPending((list) => [...list, p]);
    setSendError(null);
    setDraft('');
    setSentTick((n) => n + 1);
    const set = (patch: Partial<Pending>) => setPending((list) => list.map((x) => (x.key === p.key ? { ...x, ...patch } : x)));
    try {
      const started = await onSend!(line ?? p.prompt, p.agent, p.key);
      const sent = started ? started.sent : undefined;
      if (started && sent?.pending) set({ state: 'pending', turn: started.turn, message: sent.message, steer: sent.steer });
      else if (started && started.state === 'submitted') set({ state: 'submitted', ahead: started.ahead, turn: started.turn, queuedAt: steadyNow(), message: sent?.message, steer: sent?.steer });
      else set({ state: 'accepted', turn: started ? started.turn : undefined });
    } catch (err) {
      set({
        state: 'failed',
        error: refusalText((err as Error).message, p.agent ?? ownAgent, nextName),
        ...(modeRefused(err, modeOf(session), ownSaved) ? { modeAgent: ownAgent } : {}),
      });
    }
  };
  // A refused message leaves the screen when it is dismissed.
  const dismiss = (p: Pending) => setPending((list) => list.filter((x) => x.key !== p.key));
  // Back to the box: the failed message leaves the list, its text goes
  // after whatever is typed there.
  const takeBack = (p: Pending) => {
    setPending((list) => list.filter((x) => x.key !== p.key));
    setDraft((d) => (d.trim() === '' ? p.prompt : `${d}\n${p.prompt}`));
    inputRef.current?.focus();
  };

  // Cancel or Edit a message still queued: its turn is stopped before it
  // starts. Cancel drops it; Edit then puts its text back in the box, to
  // send again as a new turn. A turn that started first is
  // not stopped: its message stays, and says so.
  const withdraw = async (p: Pending, how: 'cancel' | 'edit') => {
    if (!onCancelQueued || !p.turn || p.cancelling) return;
    if (how === 'edit' && p.promptLoading) return;
    const turn = p.turn;
    const set = (patch: Partial<Pending>) =>
      p.fromRecord
        ? setRecordUi((m) => ({ ...m, [turn]: { ...m[turn], cancelling: patch.cancelling, cancelError: patch.cancelError } }))
        : setPending((list) => list.map((x) => (x.key === p.key ? { ...x, ...patch } : x)));
    set({ cancelling: how, cancelError: undefined });
    try {
      const r = await onCancelQueued(p.turn);
      if (r === 'not-running') {
        set({ cancelling: undefined, cancelError: TOO_LATE });
        return;
      }
      if (p.fromRecord) setRecordUi((m) => ({ ...m, [turn]: { gone: true } }));
      else setPending((list) => list.filter((x) => x.key !== p.key));
      if (how === 'edit') {
        const text = editText(p);
        setDraft((d) => (d.trim() === '' ? text : `${d}\n${text}`));
        inputRef.current?.focus();
      }
    } catch (err) {
      set({ cancelling: undefined, cancelError: (err as Error).message });
    }
  };

  // A queued message whose turn ends without starting (refused, stopped)
  // shows as failed, with why.
  const sessionId = session.id;
  const waiting = pending.filter((p) => p.state === 'submitted' && p.turn).map((p) => p.turn!).join(',');
  const readWaiting = useMemo(
    () =>
      !queuedTurn || waiting === ''
        ? undefined
        : (wanted: () => boolean) =>
            eachOf(waiting.split(','), async (turn) => {
              const st = await queuedTurn(sessionId, turn);
              if (wanted() && st.ended && st.failed)
                setPendingRef.current((list) => list.map((x) => (x.turn === turn && x.state === 'submitted' ? { ...x, state: 'failed', error: st.why } : x)));
            }),
    [waiting, queuedTurn, sessionId]
  );
  useListRead(feed, 'sent', readWaiting, QUEUED_POLL_MS, false);

  // A message offered to the running turn as a note (steer): read where it
  // stands until it is delivered or has to run. Delivered: it stays a message
  // that names the turn that got it. Ran: it waits as any queued message,
  // and gives way to its turn once the list has it.
  const offered = pending.filter((p) => p.state === 'pending' && p.message).map((p) => p.message!).join(',');
  const readOffered = useMemo(
    () =>
      !getMessage || offered === ''
        ? undefined
        : (wanted: () => boolean) =>
            eachOf(offered.split(','), async (message) => {
              const m = await getMessage(sessionId, message);
              if (!wanted() || !m || m.state === 'pending') return;
              setPendingRef.current((list) =>
                list.map((x) =>
                  x.message !== message || x.state !== 'pending'
                    ? x
                    : m.state === 'delivered'
                      ? { ...x, state: 'delivered', deliveredTo: m.deliveredTo }
                      : { ...x, state: 'submitted', turn: m.turn ?? x.turn, queuedAt: steadyNow() }
                )
              );
            }),
    [offered, getMessage, sessionId]
  );
  useListRead(feed, 'sent', readOffered, QUEUED_POLL_MS, false);
  // The stream said which turn was given a message: that settles its row,
  // whatever a read says. It may come before the send's own answer.
  const given = feed?.given;
  useEffect(() => {
    if (!given) return;
    const taken = (p: Pending) => (p.state === 'pending' || p.state === 'submitted') && !!p.message && given.has(p.message);
    if (pending.some(taken))
      setPendingRef.current((list) => list.map((p) => (taken(p) ? { ...p, state: 'delivered', deliveredTo: given.get(p.message!) } : p)));
  }, [given, pending]);

  // The turns on screen or within NEAR_PX of it, told as the chat scrolls.
  // A browser without IntersectionObserver is told every turn.
  const nearRef = useRef(onNearTurns);
  nearRef.current = onNearTurns;
  const turnIdList = session.turnsList.map((t) => t.id).join('\n');
  useEffect(() => {
    if (!nearRef.current || turnIdList === '') return;
    const ids = turnIdList.split('\n');
    if (typeof IntersectionObserver === 'undefined') {
      nearRef.current(ids);
      return;
    }
    const idOf = new Map<Element, string>();
    for (const id of ids) {
      const el = turnEls.current.get(id);
      if (el) idOf.set(el, id);
    }
    const seen = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const id = idOf.get(e.target);
          if (e.isIntersecting && id) seen.add(id);
        }
        if (seen.size > 0 && !timer)
          timer = setTimeout(() => {
            timer = null;
            const batch = [...seen];
            seen.clear();
            nearRef.current?.(batch);
          }, NEAR_BATCH_MS);
      },
      { root: msgsRef.current, rootMargin: `${NEAR_PX}px 0px` }
    );
    for (const el of idOf.keys()) io.observe(el);
    return () => {
      io.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [turnIdList, session.id]);

  // A delivered message's link: opens the turn that took it, and brings it
  // into view.
  const openTurn = (t: Turn) => {
    selectTurn(t);
    turnEls.current.get(t.id)?.scrollIntoView?.({ block: 'start' });
  };

  // One message not yet a turn. A refused one carries the service's words,
  // Edit (back to the box) and Dismiss.
  const pendingRow = (p: Pending) => (
    <div
      key={p.key}
      className={`tb pending${p.state === 'submitted' ? ' queued' : ''}${p.state === 'failed' ? ' failed' : ''}${p.state === 'delivered' ? ' delivered' : ''}`}
      data-key={p.key}
    >
      <div className="m-user">
        <div dir="auto" className="bubble prog">{p.prompt || (p.fromRecord ? '…' : '')}</div>
      </div>
      {p.state === 'delivered' && p.deliveredTo ? (
        <DeliveredFoot into={p.deliveredTo} turns={session.turnsList} onOpen={openTurn} />
      ) : p.state === 'failed' ? (
        <div className="tb-foot">
          <Notice kind="error" inline>
            {p.error}
          </Notice>
          {p.modeAgent && onOpenAgent && agents?.some((a) => a.id === p.modeAgent) && (
            <Button kind="link" className="pend-agent" onClick={() => onOpenAgent(agents.find((a) => a.id === p.modeAgent)!)}>
              Open {agentNameOf(p.modeAgent, agents)}
            </Button>
          )}
          <Button kind="link" className="pend-back" onClick={() => takeBack(p)}>
            Edit
          </Button>
          <Button kind="link" className="pend-dismiss" onClick={() => dismiss(p)}>
            Dismiss
          </Button>
        </div>
      ) : (
        <div className="tb-foot">
          <span className="tb-state">
            {p.state === 'sending'
              ? STATE.sending
              : p.state === 'pending'
                ? 'sent to the running turn'
              : waitWord(p, now)
                ? waitWord(p, now)
              : p.state === 'submitted' && notSteeredLine(p.steer, ownHarness)
                ? `${STATE.submitted} · ${notSteeredLine(p.steer, ownHarness)}`
              : p.state === 'submitted'
                ? p.ahead
                  ? `${STATE.submitted} · runs after ${p.ahead === 1 ? 'the working turn' : `${p.ahead} turns`}`
                  : p.queuedAt !== undefined && steadyNow() - p.queuedAt < RUNNER_WAIT_MS
                    ? `${STATE.waiting} for ${p.agent === SHELL_HARNESS ? 'the command' : 'the agent'}`
                    : `${STATE.submitted} · waiting for a runner`
                : `${STATE.waiting} for ${p.agent === SHELL_HARNESS ? 'the command' : 'the agent'}`}
          </span>
          {p.state === 'submitted' && p.turn && onCancelQueued && !p.byOthers && (
            <>
              <Button kind="link" className="pend-edit" disabled={!!p.cancelling || !!p.promptLoading} onClick={() => withdraw(p, 'edit')}>
                {p.cancelling === 'edit' ? 'Editing…' : 'Edit'}
              </Button>
              <Button kind="link" className="pend-cancel" disabled={!!p.cancelling} onClick={() => withdraw(p, 'cancel')}>
                {p.cancelling === 'cancel' ? 'Cancelling…' : 'Cancel'}
              </Button>
            </>
          )}
          {p.cancelError && (
            <Notice kind="error" inline>
              {p.cancelError}
            </Notice>
          )}
        </div>
      )}
    </div>
  );
  // A refused message stays where it was sent: after the turns there were
  // then (n, the newest turn's number at the send), so it never sits below a
  // later turn. Other messages are last.
  const refusedAfter = (n: number) => shownPending.filter((p) => p.state === 'failed' && p.turnsAtSend === n && n < turnCount);

  // Each "!" command goes after the turn that started before it.
  const placed = commandsAfter(session.turnsList, commands ?? []);

  // Waiting on: the commands this session's turns handed to AgentBus on a
  // service where a command is not yet an asked session (GET
  // /api/v0/commands), still queued or running, each a row as an asked
  // session is. One that is also an asked session's turn shows once, as that
  // session's row.
  const askedTurns = new Set((waits ?? []).flatMap((n) => n.turns));
  const waitingCommands = (agentCommands ?? []).filter((c, i, all) => !commandEnded(c) && !askedTurns.has(c.id) && all.findIndex((x) => x.id === c.id) === i);
  const since = (ms: number | undefined) => (ms !== undefined && !isNaN(ms) ? formatElapsed(now - ms) : undefined);

  // The chat is prompts and replies, under one header line per turn. A turn's
  // calls and how it continued are in the panel, so opening a turn never
  // makes the chat move. An error line is the exception: it stays on its turn.

  return (
    <main id="convo" data-session={session.id}>
      {askArchive && onArchiveSession && (
        <ConfirmDialog
          className="archive-ask"
          title={`Archive this ${SESSION}?`}
          line={archiveLine(direct)}
          action="Archive"
          busyAction="Archiving…"
          onConfirm={async () => ((await onArchiveSession(session.id, true)) === 'running' ? ARCHIVE_RUNNING : undefined)}
          onClose={() => setAskArchive(false)}
        />
      )}
      <header id="c-head" className="colhead">
        {onBack && <BackButton label="Sessions" onClick={onBack} />}
        {renaming && onRename ? (
          <TitleEdit
            className="c-title-input"
            title={session.title}
            onSave={(t) => onRename(session.id, t)}
            onDone={() => setRenaming(false)}
          />
        ) : (
          <>
            {/* Where the session sits in the tree of asks, on one short line:
                the top asker and the direct one, each a link cut short, "…"
                for the levels between, then this session's title. */}
            {onOpenSession &&
              shownAskers(crumbs).map((c, i) => (
                <React.Fragment key={c ? c.id : `gap-${i}`}>
                  {c ? (
                    <span className="c-crumb" title={c.label}>
                      <OpenSessionLink session={c.id} onOpen={onOpenSession}>
                        {c.label}
                      </OpenSessionLink>
                    </span>
                  ) : (
                    <span className="sep c-crumb-gap">…</span>
                  )}
                  <span className="sep" aria-hidden>
                    ›
                  </span>
                </React.Fragment>
              ))}
            <div
              className={`colhead-title ${onRename ? 'c-title-edit' : ''}`}
              title={onRename ? 'Rename' : undefined}
              onClick={onRename ? () => setRenaming(true) : undefined}
            >
              {session.title}
            </div>
            {/* The same status slot as the list card, less the mode, which the
                label after the agent says: a lock when archived, and the
                latest turn's state as an icon. Not whether it is old: that
                follows the list's clock, and its card there says it. */}
            <SessionStatus lock={archived ? 'Archived' : null} state={state} />
            {/* The session's one agent, and for a thread another agent asked
                for, a link to the thread that asked. */}
            {ownAgent !== '' && (
              <span className="c-agent" data-agent={ownAgent}>
                {agentDot && ownSaved && agentDot(ownSaved)}
                <span className="c-agent-name">{agentNameOf(ownAgent, agents)}</span>
              </span>
            )}
            {/* Where the session runs, as a fact: its folder, or the kind of
                copy. A label, not a control: the agent's mode decides it. */}
            {where && (
              <span className="c-agent c-where" title={where.tip}>
                {where.text}
              </span>
            )}
            {session.origin?.kind === 'asked' && session.origin.session && onOpenSession && crumbs.length === 0 && (
              <OpenSessionLink session={session.origin.session} onOpen={onOpenSession}>
                Asked by another {SESSION}
              </OpenSessionLink>
            )}
            {onRename && (
              <button type="button" className="c-rename" aria-label="Rename" title="Rename" onClick={() => setRenaming(true)}>
                <PencilIcon />
              </button>
            )}
            {(onExport || onArchiveSession) && (
              <div className="c-acts">
                {(exportError || archiveError) && (
                  <span className="c-act-error" role="alert" title={exportError || archiveError || ''}>
                    {exportError || archiveError}
                  </span>
                )}
                {onExport && (
                  <Button
                    kind="link"
                    className="c-export"
                    title={`Save this ${SESSION}'s events as one .jsonl file`}
                    disabled={exporting}
                    onClick={doExport}
                  >
                    {exporting ? `Exporting… ${exported.toLocaleString('en-US')} ${exported === 1 ? 'event' : 'events'}` : 'Export'}
                  </Button>
                )}
                {exporting && (
                  <Button kind="link" className="c-export-cancel" title="Stop the export; nothing is saved" onClick={() => exportAbort.current?.abort()}>
                    Cancel
                  </Button>
                )}
                {onArchiveSession && (
                  <Button
                    kind="quiet"
                    small
                    className="c-archive"
                    disabled={archiving}
                    title={archiveTip(!!archived, direct, archive)}
                    onClick={doArchive}
                  >
                    {archived ? 'Unarchive' : 'Archive'}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </header>
      <div id="c-msgs" ref={msgsRef} onScroll={onMsgsScroll}>
        <div className="c-in" ref={contentRef}>
          {older ? (
            // The session's first turns are not read yet: one line says how
            // many, and reads the next page of them. Scrolling near it does too.
            <div className="c-older" data-older={turnsHeld[0]?.turnNumber}>
              {loadingOlder ? (
                <span className="dim">Loading earlier turns…</span>
              ) : (
                <Button kind="link" className="c-older-load" onClick={loadOlder}>
                  {earlierTurns(turnsHeld[0]?.turnNumber)}
                </Button>
              )}
            </div>
          ) : (
            <>
              {/* What came before the first turn, once the first turn is held. */}
              {placed.get(-1)?.map((r) => <ShellEntry key={r.id} run={r} />)}
              {refusedAfter(0).map(pendingRow)}
            </>
          )}
          {session.turnsList.map((turn, ti) => {
            // A turn stopped before it started (a Cancel or an Edit of a
            // queued message) shows nothing; what follows it still shows. A
            // continue AgentBus dropped says why, in one quiet line.
            // Whatever follows a turn renders the same, whatever the turn
            // looks like. It stays out of TurnBlock, which renders the turn
            // alone, so typing in the box never renders a turn again.
            if (neverStarted(turn)) {
              const dropped = waitWord(turn, now);
              return (
                <React.Fragment key={turn.id}>
                  {dropped && (
                    <div className="note" data-dropped={turn.id}>
                      {dropped}
                    </div>
                  )}
                  {placed.get(ti)?.map((r) => <ShellEntry key={r.id} run={r} />)}
                  {(agentCommands ?? []).filter((c) => c.turn === turn.id).map((c) => (
                    <CommandLine key={c.id} c={c} onStop={onStopCommand} />
                  ))}
                  {refusedAfter(turn.turnNumber).map(pendingRow)}
                </React.Fragment>
              );
            }
            const isSelected = selectedTurn?.id === turn.id;
            // The selected turn carries the mark at the turn and call levels.
            const mark = panelOpen && isSelected && level !== 'session' ? 'sel lvl-sel' : '';
            const liveEvents = liveEventsOf(turn);
            const folder = turnFolder(turn);
            const shell = turn.agent === SHELL_HARNESS;
            const facts = replyFacts && isReplyCard(turn) ? replyFacts(turn.origin!) : undefined;
            return (
              <React.Fragment key={turn.id}>
                <TurnBlock
                  turn={turn}
                  first={ti === 0 && !older}
                  mark={mark}
                  agents={agents}
                  files={files}
                  folder={folder && folder !== sessionFolder ? folder : undefined}
                  live={live !== undefined}
                  liveEvents={liveEvents}
                  // The clock matters only to a turn with a live status; the
                  // others get a fixed value, so its ticks leave them alone.
                  now={liveEvents ? now : 0}
                  stopping={!!stopping?.has(turn.id)}
                  discarded={!!discardedTurns?.has(turn.id)}
                  onSelect={selectTurn}
                  onOpenSession={onOpenSession ? openSessionOf : undefined}
                  onStopAsked={onStopAsked ? stopAsked : undefined}
                  onStopTurn={canStop && turn.id === stopTarget?.id ? stopLast : undefined}
                  replyAsk={facts?.ask}
                  register={registerTurn}
                />
                {placed.get(ti)?.map((r) => <ShellEntry key={r.id} run={r} />)}
                {!shell &&
                  (agentCommands ?? []).filter((c) => c.turn === turn.id).map((c) => (
                    <CommandLine key={c.id} c={c} onStop={onStopCommand} />
                  ))}
                {refusedAfter(turn.turnNumber).map(pendingRow)}
              </React.Fragment>
            );
          })}
          {(agentCommands ?? [])
            // A command whose turn is not shown goes at the foot. While older
            // turns are not read, an ended one most likely belongs to one of
            // them, so only a command still at work is shown there.
            .filter((c) => !session.turnsList.some((t) => t.id === c.turn) && !(older && commandEnded(c)))
            .map((c) => (
              <CommandLine key={c.id} c={c} onStop={onStopCommand} />
            ))}
          {shownPending.filter((p) => !(p.state === 'failed' && p.turnsAtSend < turnCount)).map(pendingRow)}
          {archived && archive && <ArchivedNote archive={archive} last={session.last} direct={direct} machineName={machineName} />}
        </div>
      </div>

      <div id="c-reply">
        {awayFromEnd && (
          // A strip as wide as the message box, so the button centres on the
          // box and the messages, not on the whole column.
          <div className="c-jump-at">
            <button type="button" className="icon-btn c-jump" onClick={jumpToEnd} aria-label="Scroll to the newest message" title="Scroll to the newest message">
              <ArrowDownIcon />
            </button>
          </div>
        )}
        {((waits ?? []).length > 0 || waitingCommands.length > 0) && (
          // What this session waits on, one level (his rule, 2026-12-09): one
          // line per session it asked that is still under way, and per
          // command still running. A row goes when its work ends; the result
          // shows where it always did.
          <div className="waiting-on" role="group" aria-label="Waiting on">
            <div className="sub-h first">Waiting on</div>
            {(waits ?? []).map((n) => {
              const look = doingLook(n, now);
              const stop = turnsBelow(n);
              const title = n.row.title || n.id;
              // The kind pill names the session's agent on hover (Builder).
              const agentName = kindOf(n.row) === 'agent' ? nodeTitle(n.row, agents).name : undefined;
              return (
                <WaitRow
                  key={n.id}
                  kind={kindOf(n.row)}
                  data={{ session: n.id, doing: n.doing }}
                  tone={look.cls}
                  title={
                    onOpenSession ? (
                      <OpenSessionLink session={n.id} onOpen={onOpenSession}>
                        {shortTitle(title)}
                      </OpenSessionLink>
                    ) : (
                      shortTitle(title)
                    )
                  }
                  titleText={title}
                  kindTitle={agentName}
                  word={look.word}
                  // How long its work has run; a queued or waiting one has none.
                  time={turnAtWork(n.doing) ? since(n.sinceMs) : undefined}
                  // Stop stops every turn under way there and below it.
                  onStop={onStopAsked && stop.length > 0 ? () => Promise.all(stop.map((t) => onStopAsked(t))) : undefined}
                  stopKey={stop.join(',')}
                />
              );
            })}
            {waitingCommands.map((c) => {
              const st = turnState(c.state) ?? 'submitted';
              return (
                <WaitRow
                  key={c.id}
                  data={{ command: c.id, doing: st }}
                  kind="command"
                  tone={toneOf(st)}
                  title={<code>{shortTitle(c.line)}</code>}
                  titleText={c.line}
                  word={stateWord(st)}
                  time={turnAtWork(st) ? since(Date.parse(c.created)) : undefined}
                  onStop={onStopCommand ? () => onStopCommand(c.id) : undefined}
                  stopKey={c.id}
                />
              );
            })}
          </div>
        )}
        {approvals}
        {applyBar?.tooBig ? (
          <div className="apply-bar too-big">
            <span className="ab-dot" aria-hidden="true">
              ●
            </span>
            <span className="ab-text">{TOO_BIG}</span>
          </div>
        ) : applyBar && applyBar.count > 0 && (
          <div className="apply-bar">
            <span className="ab-dot" aria-hidden="true">
              ●
            </span>
            <span className="ab-text">
              {applyBar.count} {applyBar.count === 1 ? 'file' : 'files'} changed, not applied
            </span>
            <Button kind="link" className="ab-review" onClick={applyBar.onReview}>
              Changes ▸
            </Button>
          </div>
        )}
        <form className="box" onSubmit={send}>
          <textarea
            id="input"
            dir="auto"
            ref={inputRef}
            rows={1}
            placeholder={`Message ${nextName || agentName || 'the agent'}…`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              // Safari can deliver the IME's confirming Enter after composition ends.
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            disabled={!canSend}
          />
          <div className="box-row">
            {/* The box holds only Send (or Queue). Stop is on the running
                turn's status line. */}
            <button
              type="submit"
              className="go"
              title={sendLabel === 'Queue' ? 'Runs after the running turn' : undefined}
              disabled={!canSend || draft.trim() === ''}
            >
              {sendLabel}
            </button>
          </div>
        </form>
        {onSend && (why || noSteer) && (
          <div className="reply-foot">
            <span className="reply-why">{why ?? noSteer}</span>
          </div>
        )}
        {sendError && <Notice kind="error">{sendError}</Notice>}
      </div>
    </main>
  );
};

// One line in Waiting on: the state's colour, the title (cut short, whole on
// hover), the state's word, how long it has run, and Stop. Stop sits last on
// every row, its slot held empty when there is nothing to stop.
const WaitRow: React.FC<{
  kind: 'agent' | 'command';
  // The kind pill's hover: the session's agent's name.
  kindTitle?: string;
  tone: 'run' | 'warn' | 'bad' | 'dim';
  title: React.ReactNode;
  titleText: string;
  word: string;
  time?: string;
  onStop?: () => Promise<unknown>;
  // What Stop stops: a new set starts Stop afresh, so a row never keeps
  // "Stopping…" for work it no longer shows.
  stopKey?: string;
  data: Record<string, string>;
}> = ({ kind, kindTitle, tone, title, titleText, word, time, onStop, stopKey, data }) => (
  <div className="wait-row" {...Object.fromEntries(Object.entries(data).map(([k, v]) => [`data-${k}`, v]))}>
    <i className={`live ${tone}`} role="img" title={word} aria-label={word} />
    <KindPill kind={kind} title={kindTitle} />
    <span className="wait-title" title={titleText}>
      {title}
    </span>
    <span className={`wait-state ${tone}`}>{word}</span>
    {time && <span className="wait-time">{time}</span>}
    <span className="wait-stop-slot">{onStop && <WaitStop key={stopKey} onStop={onStop} />}</span>
  </div>
);

// Stop on a row: asks once, says Stopping… until the row goes, and shows a
// refusal in the API's words. The running turn's status line uses it too,
// with stopping given: the column then owns Stopping… and the refusal.
const WaitStop: React.FC<{ onStop: () => Promise<unknown>; stopping?: boolean }> = ({ onStop, stopping }) => {
  const [own, setBusy] = useState(false);
  const busy = stopping ?? own;
  const [err, setErr] = useState<string | null>(null);
  const stop = async () => {
    setBusy(true);
    setErr(null);
    try {
      await onStop();
    } catch (e) {
      setBusy(false);
      setErr((e as Error).message);
    }
  };
  return (
    <>
      <Button kind="link" className="wait-stop" disabled={busy} onClick={stop}>
        {busy ? 'Stopping…' : 'Stop'}
      </Button>
      {err && (
        <Notice kind="error" inline>
          {err}
        </Notice>
      )}
    </>
  );
};
