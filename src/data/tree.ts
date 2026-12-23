// The tree of asks (his rule, 2026-12-09 18:20): a session another session
// asked for (origin kind asked) sits under its asker, to any depth. Every
// view shows one level of it plus counts; the map is the one place the whole
// tree is drawn. The Sessions list, Waiting on and the map all read this one
// tree, so they cannot disagree.
//
// It is built from what the cockpit already holds: the session rows
// (GET /api/v0/sessions, kept live by the event stream) and the turn list
// (GET /api/v0/turns, read again when it changes). It asks nothing of its own.
import { SessionSummary } from '../types';
import { ApiTurn } from './jobs';
import { sessionAgent } from './sessionAgent';
import { clip } from '../utils/format';
import { TurnWait, waitOf, waitWord } from './waitWord';
import { stateWord, turnAtWork, turnState, TurnState } from './turnState';

// The harness of the no-model agent that runs a command (run_command).
export const SHELL_HARNESS = 'shell';
const SHELL = SHELL_HARNESS;

// What a session does now:
//   working / waiting-for-approval / submitted  its own turn, at work or queued
//   waiting    its own turns are done, but a session it asked is not
//   done       nothing under way; state is its latest turn's
export type Doing = 'working' | 'waiting-for-approval' | 'submitted' | 'waiting' | 'done';

export interface TreeNode {
  id: string;
  row: SessionSummary;
  // The session that asked for it, when the list holds that session.
  parent?: string;
  // The sessions it asked for, oldest first.
  children: TreeNode[];
  doing: Doing;
  // Something under way here or anywhere below.
  live: boolean;
  // How many of the sessions it asked are still under way: the one count every
  // view shows. Finished asks are never counted.
  running: number;
  // When what it does now started (ms): its turn's start, or when a queued
  // turn was asked. Absent when the turn list does not say.
  sinceMs?: number;
  // The queued turn it waits for, when submitted: it may have a start time.
  wait?: TurnWait;
  // Its queued and running turns, as the turn list has them: what Stop stops.
  turns: string[];
  // When nothing is under way: how its latest turn ended, from the turn list
  // when that holds it. It wins over the row's state, which can lag behind.
  ended?: TurnState;
}

export interface WorkTree {
  // The sessions nobody in the list asked for, in the list's own order.
  roots: TreeNode[];
  node: (id: string) => TreeNode | undefined;
}

// A session the person started: not asked for by another session, and not a
// command. The Sessions list shows only these.
export function startedByPerson(s: Pick<SessionSummary, 'origin' | 'agent' | 'first_agent'>): boolean {
  if (s.origin?.kind === 'asked') return false;
  return (s.first_agent || s.agent) !== SHELL;
}

// A session that runs a command (its agent is the shell).
export function isCommand(s: Pick<SessionSummary, 'agent' | 'first_agent'>): boolean {
  return (s.first_agent || s.agent) === SHELL;
}

function own(s: SessionSummary, turns: ApiTurn[]): Pick<TreeNode, 'doing' | 'sinceMs' | 'turns' | 'ended' | 'wait'> {
  const atWork = turns.find((t) => turnAtWork(turnState(t.state)));
  // Its next turn: one that may start now runs before one with a start time.
  const allQueued = turns.filter((t) => turnState(t.state) === 'submitted');
  const queued = allQueued.find((t) => !t.not_before) ?? allQueued[0];
  const stop = turns.filter((t) => turnAtWork(turnState(t.state)) || turnState(t.state) === 'submitted').map((t) => t.id);
  const at = (v?: string) => {
    const ms = v ? Date.parse(v) : NaN;
    return isNaN(ms) ? undefined : ms;
  };
  if (atWork) {
    const st = turnState(atWork.state) as TurnState;
    return { doing: st === 'waiting-for-approval' ? st : 'working', sinceMs: at(atWork.started), turns: stop };
  }
  if (queued) return { doing: 'submitted', sinceMs: at(queued.asked), turns: stop, wait: waitOf(queued) };
  // The turn list holds the session's latest turn, and it is over.
  const newest = Math.max(0, ...turns.map((t) => t.number ?? 0));
  if (newest > 0 && newest >= (s.turns ?? 0)) {
    const last = turnState(turns.find((t) => t.number === newest)?.state);
    return { doing: 'done', turns: stop, ...(last ? { ended: last } : {}) };
  }
  // Otherwise the turn list does not hold the latest turn yet (it holds the
  // newest turns only, read a moment after an event): the row's own state, kept
  // current by the stream.
  const row = turnState(s.state);
  if (row === 'working' || row === 'waiting-for-approval') return { doing: row, turns: stop };
  if (s.open) return { doing: 'working', turns: stop };
  if (row === 'submitted') return { doing: 'submitted', turns: stop };
  return { doing: 'done', turns: stop };
}

// The tree of every session in sessions. turnsOf gives a session's turns from
// the turn list. An asker the list does not hold makes its session a root; a
// loop in the records is cut where it closes.
export function workTree(sessions: SessionSummary[], turnsOf?: (session: string) => ApiTurn[]): WorkTree {
  const byId = new Map<string, TreeNode>();
  for (const s of sessions) {
    if (byId.has(s.id)) continue;
    byId.set(s.id, { id: s.id, row: s, children: [], live: false, running: 0, ...own(s, turnsOf?.(s.id) ?? []) });
  }
  const roots: TreeNode[] = [];
  for (const n of byId.values()) {
    const up = n.row.origin?.kind === 'asked' ? n.row.origin.session : undefined;
    // Linking n under up must not close a loop: walk up from up.
    let loop = false;
    for (let p = up ? byId.get(up) : undefined, steps = 0; p && steps <= byId.size; p = p.parent ? byId.get(p.parent) : undefined, steps++) {
      if (p.id === n.id) {
        loop = true;
        break;
      }
    }
    const parent = up && !loop ? byId.get(up) : undefined;
    if (parent) {
      n.parent = parent.id;
      parent.children.push(n);
    } else roots.push(n);
  }
  const started = (n: TreeNode) => n.row.started ?? '';
  // live and running, from the leaves up.
  const settle = (n: TreeNode): boolean => {
    n.children.sort((a, b) => started(a).localeCompare(started(b)) || a.id.localeCompare(b.id));
    let running = 0;
    for (const c of n.children) if (settle(c)) running++;
    n.running = running;
    if (n.doing === 'done' && running > 0) n.doing = 'waiting';
    n.live = n.doing !== 'done';
    return n.live;
  };
  for (const r of roots) settle(r);
  return { roots, node: (id) => byId.get(id) };
}

// The sessions a session asked that are still under way: one level, for its
// Waiting on.
export function runningAsks(tree: WorkTree, session: string): TreeNode[] {
  return tree.node(session)?.children.filter((c) => c.live) ?? [];
}

// Every queued or running turn at a node and below it: what its Stop stops.
export function turnsBelow(n: TreeNode): string[] {
  return [...n.turns, ...n.children.flatMap(turnsBelow)];
}

// A dot's colour class, one meaning each, from the theme's own state
// colours (app.css .live): run is the cockpit's green running dot
// (--green-dot), warn amber for a call held for you (--amber-dot), bad red
// for failed (--bad), dim grey for the rest (--ink3): queued, waiting on its
// asks, completed, canceled. The list, Waiting on and the map all take it
// from here.
export type Tone = 'run' | 'warn' | 'bad' | 'dim';

export function toneOf(st: TurnState): Tone {
  return TONE[st];
}

const TONE: Record<TurnState, Tone> = {
  submitted: 'dim',
  working: 'run',
  'waiting-for-approval': 'warn',
  completed: 'dim',
  failed: 'bad',
  canceled: 'dim',
};

// A node's state as its word (words.ts STATE, the one word table) and its
// dot's colour (toneOf). A node whose own turn is done while its asks run
// waits: grey, "waiting on N". A queued turn with its start time ahead of now
// says that time (waitWord.ts).
export function doingLook(n: Pick<TreeNode, 'doing' | 'running' | 'row' | 'ended' | 'wait'>, now: number): { word: string; cls: Tone } {
  if (n.doing === 'waiting') return { word: `waiting on ${n.running}`, cls: 'dim' };
  const st: TurnState = n.doing === 'done' ? endedState(n) : n.doing;
  return { word: (n.doing === 'submitted' && n.wait && waitWord(n.wait, now)) || stateWord(st), cls: toneOf(st) };
}

// The count of a node's asks under way, the same words in the list and on
// the map.
export function belowWord(running: number): string {
  return `${running} running below`;
}

// What a node is, for its small grey pill: a command (the shell runs it) or
// an agent's session.
export function kindOf(row: Pick<SessionSummary, 'agent' | 'first_agent'>): 'agent' | 'command' {
  return isCommand(row) ? 'command' : 'agent';
}

// How a session with nothing under way ended: its latest turn's state from
// the turn list, else its row's. A row that still says working or queued has
// not caught up; it reads as completed.
export function endedState(n: Pick<TreeNode, 'row' | 'ended'>): TurnState {
  const st = n.ended ?? turnState(n.row.state);
  return st && !turnAtWork(st) && st !== 'submitted' ? st : 'completed';
}

// What a tree has cost: each node's own cost plus every session below it. A
// node with no cost known adds nothing. The sum is complete only when every
// node in it has a complete cost. usd is undefined when no node has one.
export interface TreeCost {
  usd?: number;
  complete: boolean;
}

export function treeCost(nodes: TreeNode | readonly TreeNode[]): TreeCost {
  let usd: number | undefined;
  let complete = true;
  const walk = (n: TreeNode) => {
    const c = n.row.cost_usd;
    if (typeof c === 'number' && !isNaN(c)) usd = (usd ?? 0) + c;
    // A cost not known, or known only in part, makes the sum a lower bound.
    if (typeof c !== 'number' || isNaN(c) || n.row.cost_complete === false) complete = false;
    n.children.forEach(walk);
  };
  (Array.isArray(nodes) ? (nodes as readonly TreeNode[]) : [nodes as TreeNode]).forEach(walk);
  return { usd, complete };
}

// The visible title of a node, in Waiting on and on the map: its saved
// agent's name, then what it was asked, cut short. A command keeps its line.
// A session whose saved agent the cockpit does not know shows what it was
// asked alone. Turn ids and API paths never show: the text is cut where the
// first one starts. whole is the full title, for hover.
export interface NodeTitle {
  name?: string;
  what: string;
  whole: string;
}

// How long what it was asked may run after the name, in characters.
export const WHAT_MAX = 48;

// A path of the AgentBus API (with its method), or a turn, session or workspace
// id, whose part after the prefix is hex. A path or a name of the project the
// session works on ("/api/users", "s_customer") is what it was asked, so it stays.
const ID_OR_PATH = /(?:\b(?:GET|POST|PUT|PATCH|DELETE)\s+)?(?:https?:\/\/[^\s/]+|(?<![\w.-]))\/api\/v0(?![\w-]|\.\w)\S*|\b(?:t|s|ws|cmd)_[0-9a-f]{8,}\b/i;
// The words that lead up to an id or a path, dropped with it.
const LEAD_IN = /[\s:,(]*\b(?:in|at|see|of|from|the|turn|session|workspace|read|by)\s*$/i;

export function nodeTitle(row: SessionSummary, agents?: readonly { id: string; name: string }[]): NodeTitle {
  const whole = row.title || row.id;
  if (isCommand(row)) return { what: cutShort(whole, WHAT_MAX), whole };
  const id = sessionAgent(row).id;
  const name = id ? agents?.find((a) => a.id === id)?.name : undefined;
  // No title, or nothing left once ids and paths are out, and no name:
  // "Untitled session", never an empty title.
  const what = row.title ? cutShort(askedText(row.title), WHAT_MAX) : '';
  return { ...(name ? { name } : {}), what: what || (name ? '' : UNTITLED), whole };
}

// The title of a session with none, where no agent's name stands in for it.
export const UNTITLED = 'Untitled session';

// What a session was asked, up to its first turn id or API path, without the
// words that led up to it ("in turn", "at"). When the text starts with one,
// every id and path is taken out instead.
export function askedText(t: string): string {
  const flat = t.replace(/\s+/g, ' ').trim();
  const m = ID_OR_PATH.exec(flat);
  if (!m) return flat;
  let before = flat.slice(0, m.index);
  for (let prev = ''; prev !== before; ) {
    prev = before;
    before = before.replace(LEAD_IN, '');
  }
  before = before.replace(/[\s:,(.]+$/, '');
  if (before) return `${before}…`;
  return flat.replace(new RegExp(ID_OR_PATH.source, 'gi'), '').replace(/\s+/g, ' ').trim();
}

// Cut at a word, with an ellipsis, when longer than max.
export function cutShort(t: string, max: number): string {
  if (t.length <= max) return t;
  const cut = clip(t, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
