import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  changeOf,
  flatPolicy,
  isEmpty,
  lines,
  nestPolicy,
  Policy,
  SettingsApi,
  SettingsInfo,
  Versioned,
} from "../data/settings";
import { ColHead, PageFrame } from "./PageFrame";
import { Button, SaveReset, Seg, Switch } from "./Controls";
import { follow, setLeaveGuard, SETTINGS_TABS, SettingsTab, tabOf } from "../page";
import { ConfirmDialog } from "./Dialog";
import { Loading, Notice } from "./Notice";

// The Settings page (/settings): what a person sets, and only that. Nothing
// live and nothing read-only: the machines and the queue are the Machines
// page, and the keys are the Secrets page. Five tabs, each at its own address
// (/settings#sandbox): Agents, Limits, Context, Sandbox and Advanced. Every
// setting of the policy is a plain control on its tab; Context also holds the
// instructions every turn gets; Advanced the whole policy as JSON. The page shows one snapshot (the policy and the instructions, read
// together) with the person's edits over it. With nothing unsaved, a change
// made elsewhere reads the whole snapshot again; with edits, nothing from the
// service touches the page and one line says it changed elsewhere. Each tab
// saves on its own, each part with its own ETag; a part changed elsewhere in
// between is refused (412).
//
// One description per thing: the list shows only each tab's name, each
// setting has one line, and every tab has the right column ("How it applies")
// saying what the tab is about and how its settings apply.
//
// A save sends only the keys the person changed (PATCH), never a full copy with the defaults filled in: a copy
// would keep every default at today's value after a later build changes it.

interface SettingsPageProps {
  api: SettingsApi;
  onBack: () => void;
  // The foot nav targets, passed through to PageFrame: the sibling pages and
  // the Feedback box. The Settings row is left out here (this is that page).
  onApps?: () => void;
  onMachines?: () => void;
  onSecrets?: () => void;
  onSettings?: () => void;
  version?: string;
  // The AgentBus card at the foot, the same as the cockpit's.
  sourceLabel?: string;
  streamUp?: boolean;
  onDisconnect?: () => void;
  disconnectLabel?: string;
  // How many settings.changed events named each setting (permissions,
  // instructions), counted by the cockpit from its stream. A count that moves
  // is a change made elsewhere.
  changes?: Record<string, number>;
  // The highest settings version a settings.changed named.
  settingsVersion?: number;
}

interface Loaded {
  info: Versioned<SettingsInfo>;
  policy: Versioned<Policy>;
  instructions: Versioned<string>;
}

// How a control edits its key. A list is one entry per line; a number is
// typed as text and checked.
type Kind =
  | { t: "switch" }
  | { t: "percent" } // a share in (0, 1], typed as a percent
  | { t: "onoff" } // a string key that is "on" or "off", as a switch
  | { t: "seg"; options: [string, string][] }
  | { t: "list"; mono?: boolean }
  | { t: "number"; whole: boolean };

interface Control {
  key: string; // the draft slot: a policy key, dotted, or a rule half's own slot
  name: string;
  line: string; // one short plain line: what it does
  kind: Kind;
  more?: string; // a second line, only where it must be said
  head?: string; // a group's heading above its first control, where a tab holds two or more groups
  // A rule half: the policy list this edits (allow/ask/forbid) and which half.
  // Commands and tools share one stored list; a tool rule carries the TOOL
  // prefix (B16), so the page splits by it on read and adds it on save. The
  // person never types the prefix.
  policyKey?: string;
  of?: "cmd" | "tool";
  // Shown only when the policy read holds the key: a service before it has
  // no such setting.
  optional?: boolean;
  // A unit after a number, such as "minutes". Never in the name.
  unit?: string;
  // The value a person who changed nothing has, as the policy holds it
  // (settings/defaults.go in the framework; the API does not serve it yet,
  // NEEDS.md). An empty box shows it as its placeholder, without a word.
  dflt: unknown;
}

// A tool rule is stored in the same list as commands, with this prefix.
const TOOL = "tool:";
// The policy list a control edits: its own key, or the list a rule half splits.
const pkey = (c: Control): string => c.policyKey ?? c.key;
const isTool = (s: string): boolean => s.startsWith(TOOL);

type GroupId = "sandbox" | "agents" | "limits" | "context";
type Part = SettingsTab;

interface Group {
  id: GroupId;
  name: string;
  controls: Control[];
  // "How it applies": what the tab is about and how its settings apply.
  side: string[];
  // A line of it only for a service whose policy holds key.
  sideIf?: { key: string; line: string };
}

// The history budget's one line, under its control on Context.
export const BUDGET_LINE =
  "AgentBus keeps the history it carries into each turn under this share of the model's window, shortening older turns step by step. 100% turns it off.";

// The put-away's one line, under its control on Limits. As the framework
// does it (queue/putaway.go): after each apply or discard, a copy waits this
// long; it goes only if nothing used it since and nothing in it is still not
// applied.
export const PUT_AWAY_LINE =
  "Removes a copy once all its changes are applied or discarded and it has been quiet this long. A copy with changes not applied is never put away. 0 turns it off.";

// Retention's one line, under its control on Limits (jobs/lifecycle.go in the
// framework).
export const ARCHIVE_IDLE_LINE =
  "Archives a session with no turn or message for this long, which removes its home and its copy. 0 is off, and it stays off unless you set a number of days.";

const GROUPS: Group[] = [
  {
    id: "sandbox",
    name: "Sandbox",
    controls: [
      // Commands and tools are one stored list each; the Tools boxes hold the
      // same list's entries that carry the TOOL prefix, shown without it.
      { key: "allow", policyKey: "allow", of: "cmd", name: "Allow", head: "Commands", kind: { t: "list", mono: true }, dflt: ["*", "tool:*"],
        line: "Commands agents may run without asking, one per line." },
      { key: "ask", policyKey: "ask", of: "cmd", name: "Ask", kind: { t: "list", mono: true }, dflt: [],
        line: "Commands that wait for you, one per line." },
      { key: "forbid", policyKey: "forbid", of: "cmd", name: "Forbid", kind: { t: "list", mono: true }, dflt: [],
        line: "Commands they may never run, one per line." },
      { key: "allow.tool", policyKey: "allow", of: "tool", name: "Allow", head: "Tools", kind: { t: "list", mono: true }, dflt: ["*", "tool:*"],
        line: "Tools agents may use without asking, one per line." },
      { key: "ask.tool", policyKey: "ask", of: "tool", name: "Ask", kind: { t: "list", mono: true }, dflt: [],
        line: "Tools that wait for you, one per line." },
      { key: "forbid.tool", policyKey: "forbid", of: "tool", name: "Forbid", kind: { t: "list", mono: true }, dflt: [],
        line: "Tools they may never use, one per line." },
    ],
    side: [
      "Forbid applies in every session. Allow and Ask apply only in Sandbox sessions: Direct and Copy sessions never ask.",
      "AgentBus decides every command and tool: Forbid wins, then Ask, then Allow.",
      "By default Allow holds * (every command) and tool:* (every tool), so with the default rules nothing is held.",
      "A command or tool is held for you only when you narrow Allow and it matches none of the lists.",
      "On a held command or tool, Allow once lets it run that turn only; Always allow adds it to the allow list.",
    ],
  },
  {
    id: "agents",
    name: "Agents",
    controls: [
      { key: "agent_api.apply", name: "Agents may apply", kind: { t: "switch" }, dflt: false,
        line: "An agent may apply a turn's changes to your folder, in every mode. You always may." },
    ],
    side: [
      "What an agent may do through AgentBus during a turn.",
      "Off: only you apply a turn's changes to your folder.",
      "A change applies from the next turn. A running turn keeps the rules it started with.",
    ],
  },
  {
    id: "limits",
    name: "Limits",
    controls: [
      { key: "limits.max_cost_usd_per_tree", name: "Cost per request tree", kind: { t: "number", whole: false }, unit: "USD", dflt: 0,
        line: "The most all the work from one of your turns may cost, at any depth. Past it, the next request is refused. 0 is off." },
      { key: "workspaces.put_away_after_minutes", name: "Put a copy away after", kind: { t: "number", whole: true }, unit: "minutes", optional: true, dflt: 30,
        line: PUT_AWAY_LINE },
      { key: "workspaces.archive_idle_days", name: "Archive an idle session after", kind: { t: "number", whole: true }, unit: "days", optional: true, dflt: 0,
        line: ARCHIVE_IDLE_LINE },
    ],
    side: [
      "How much a turn may cost, and how long a finished copy is kept.",
      "The cost counts every model call of your turn and of the work it asks for. A change applies from the next request.",
      "A copy with changes not applied is never put away.",
    ],
    sideIf: {
      key: "workspaces.archive_idle_days",
      line: "With a number of days set, idle sessions are looked for once a day. A message brings an archived session back.",
    },
  },
  {
    id: "context",
    name: "Context",
    controls: [
      { key: "context.history_budget", name: "History budget", kind: { t: "percent" }, unit: "% of the window", optional: true, dflt: 0.4,
        line: BUDGET_LINE },
    ],
    side: [
      "What each turn carries besides your message.",
      "The history budget is AgentBus's own limit. It is not where the agent's CLI compacts: that is the CLI's setting.",
      "Instructions reach every turn from the next one on. Words that stay the same let the model's cache work.",
    ],
  },
];

// The right column of Advanced, which holds no controls of GROUPS.
const ADVANCED_SIDE = [
  "The whole policy as JSON, with the keys that have no row of their own.",
  "Save sends only the keys you changed. A key you leave out keeps its value.",
  "A change applies from the next turn. A running turn keeps the rules it started with.",
];

const CONTROLS = GROUPS.flatMap((g) => g.controls);

// A control's draft: text for a list or a number, a boolean for a switch,
// the value for a choice.
type Draft = Record<string, string | boolean>;

function draftOf(c: Control, v: unknown): string | boolean {
  // A rule half reads its share of the one stored list: the commands box takes
  // the entries without the TOOL prefix; the tools box takes the prefixed ones,
  // shown without it.
  if (c.of) {
    const all = Array.isArray(v) ? (v as string[]) : [];
    if (c.of === "tool") return all.filter(isTool).map((e) => e.slice(TOOL.length)).join("\n");
    return all.filter((e) => !isTool(e)).join("\n");
  }
  switch (c.kind.t) {
    case "switch":
      return v === true;
    case "onoff":
      return v === "on";
    case "list":
      return Array.isArray(v) ? v.join("\n") : "";
    case "number":
      // Plain digits, never "1e-7": the box takes nothing else.
      return typeof v === "number" ? v.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 }) : "";
    case "percent":
      return typeof v === "number" ? String(Math.round(v * 1000) / 10) : "";
    case "seg":
      return typeof v === "string" ? v : "";
  }
}

// ruleChange is one policy list rebuilt from its two draft boxes: the commands
// as typed, then the tools with the TOOL prefix. A Tools line already written
// with the prefix (the form the policy documents and Advanced shows) keeps the
// one prefix, never a doubled tool:tool:. Undefined when the result matches what
// was read (commands then tools), so a save sends nothing.
function ruleChange(draft: Draft, cmdKey: string, toolKey: string, read: unknown): string[] | undefined {
  const cmd = lines(String(draft[cmdKey] ?? ""));
  const tool = lines(String(draft[toolKey] ?? "")).map((e) => (isTool(e) ? e : TOOL + e));
  const next = [...cmd, ...tool];
  const was = Array.isArray(read) ? (read as string[]) : [];
  const canon = [...was.filter((e) => !isTool(e)), ...was.filter(isTool)];
  return JSON.stringify(next) === JSON.stringify(canon) ? undefined : next;
}

// valueOf is a draft as the policy value it writes, or an error in words.
function valueOf(c: Control, d: string | boolean): { v: unknown } | { error: string } {
  switch (c.kind.t) {
    case "switch":
      return { v: d === true };
    case "onoff":
      return { v: d === true ? "on" : "off" };
    case "list":
      return { v: lines(String(d)) };
    case "seg":
      return { v: d };
    case "number": {
      const t = String(d).trim();
      const n = Number(t);
      if (!PLAIN_NUMBER.test(t) || !Number.isFinite(n) || n < 0 || (c.kind.whole && !Number.isInteger(n))) {
        return { error: c.kind.whole ? "A whole number, 0 or more." : "A number, 0 or more." };
      }
      return { v: n };
    }
    case "percent": {
      const t = String(d).trim();
      const n = Number(t);
      if (!PLAIN_NUMBER.test(t) || !Number.isFinite(n) || n <= 0 || n > 100) return { error: "A share from 1 to 100." };
      return { v: Math.round(n * 10) / 1000 };
    }
  }
}

// What a number box takes: digits with an optional point. Number() alone also
// reads "0x10", "1e2" and "0b11".
const PLAIN_NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

const json = (p: Policy) => JSON.stringify(p, null, 2);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// The settings a settings.changed event names that this page holds.
const HELD = new Set(["permissions", "instructions"]);

// A snapshot: the settings' state, the policy and the instructions, read
// together. Its version is the lower Settings-Version of the policy's and
// the instructions' answers: a change between the two reads is not yet
// covered, so its settings.changed still reads again. None on an older
// AgentBus.
interface Snapshot extends Loaded {
  version?: number;
}

const minVersion = (...vs: (number | undefined)[]): number | undefined => {
  const known = vs.filter((v): v is number => v !== undefined);
  return known.length ? Math.min(...known) : undefined;
};

export const SettingsPage: React.FC<SettingsPageProps> = ({ api, onBack, onApps, onMachines, onSecrets, onSettings, version, sourceLabel, streamUp, onDisconnect, disconnectLabel, changes, settingsVersion }) => {
  // The page shows one snapshot, and the person's edits over it. A read
  // replaces the whole snapshot, and only while nothing is unsaved (or right
  // after a save). Nothing is merged into an edit.
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const snapRef = useRef<Snapshot | null>(null);
  const loaded = snap;
  const [readError, setReadError] = useState<string | null>(null);
  // The edits, by control key: only the controls typed in, each a value that
  // differs from the snapshot's.
  const [drafts, setDrafts] = useState<Record<string, string | boolean>>({});
  const [insDraft, setInsDraft] = useState<string | null>(null);
  // Advanced's text, and the policy it was typed over: its change is what
  // the person edited against that, never a revert of a save made since.
  const [advDraft, setAdvDraft] = useState<{ v: string; base: Policy } | null>(null);
  // The parts whose write runs. Each part's save is held only by its own.
  const [saving, setSaving] = useState<Partial<Record<Part, boolean>>>({});
  const [message, setMessage] = useState<{ part: string; text: string; ok: boolean } | null>(null);
  // A newer version exists that the page did not read, because edits were
  // unsaved (or a save was refused with 412).
  const [elsewhere, setElsewhere] = useState(false);
  // The versions the page's own saves answered: the stream's echo of one is
  // not a change made elsewhere.
  const ownVersions = useRef(new Set<number>());
  // Whether the page holds unsaved edits, for a read that lands later.
  const dirtyRef = useRef(false);
  // What the page's own saves sent, shown until a snapshot at or after their
  // version arrives: the saved draft lives a little longer, so a field never
  // shows the old value after Save. Nothing from the service goes in here.
  // The ETags are the saves' answers, so a next save is not refused for the
  // page's own write.
  interface Landed {
    policy: Record<string, unknown>; // the keys sent, dotted
    instructions?: string;
    policyEtag?: string;
    instructionsEtag?: string;
    version?: number;
  }
  const [landed, setLanded] = useState<Landed | null>(null);
  // Each tab's base: what the page showed when the tab's first edit began
  // (policy keys, dotted). A save checks the keys it changes against it.
  const [bases, setBases] = useState<Partial<Record<GroupId, Record<string, unknown>>>>({});
  // The instructions' ETag when their edit began: their save's If-Match.
  const [insBase, setInsBase] = useState<string | null>(null);
  // The tab on screen: the address's hash. Choosing a tab changes the
  // address in place; a new hash (typed, or a link within the cockpit) opens
  // its tab.
  const [part, setPartState] = useState<Part>(() => tabOf(window.location.hash));
  useEffect(() => {
    const onHash = () => setPartState(tabOf(window.location.hash));
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
    };
  }, []);
  const setPart = (k: Part) => {
    setPartState(k);
    if (window.location.hash !== `#${k}`) window.history.replaceState(null, "", `${window.location.pathname}#${k}`);
  };

  // readAll reads the whole snapshot. A failure shows the API's words once,
  // and the page keeps what it showed. An answer with a lower version than
  // the snapshot's is dropped: a later read got there first. On an older
  // AgentBus (no versions) the last answer wins. A read that lands while the
  // page holds edits (typed after it was sent) touches nothing: it only says
  // a newer version exists. Only Reload and the read after a save (force)
  // replace the snapshot under edits.
  const readAll = useCallback(async (force = false) => {
    let got: Snapshot;
    try {
      const [info, policy, instructions] = await Promise.all([api.getSettings(), api.getPolicy(), api.getInstructions()]);
      got = { info, policy, instructions, version: minVersion(policy.version, instructions.version) };
    } catch (err) {
      setReadError((err as Error).message);
      return;
    }
    // A read that answered: its error is gone, whether or not the page shows
    // what it read.
    setReadError(null);
    const cur = snapRef.current;
    if (cur && got.version !== undefined && cur.version !== undefined && got.version < cur.version) return;
    if (cur && !force && dirtyRef.current) {
      if (got.version === undefined || cur.version === undefined || got.version > cur.version) setElsewhere(true);
      return;
    }
    snapRef.current = got;
    setSnap(got);
    // The saves the snapshot covers are shown by it now.
    setLanded((l) =>
      l && (got.version === undefined || l.version === undefined || got.version >= l.version) ? null : l,
    );
  }, [api]);

  useEffect(() => {
    readAll();
  }, [readAll]);

  // The policy as the page shows it stored: the snapshot, with the page's own
  // saves not yet read back.
  const flatRead: Record<string, unknown> = loaded ? { ...flatPolicy(loaded.policy.value), ...(landed?.policy ?? {}) } : {};
  const storedPolicy: Policy | null = loaded ? (landed ? nestPolicy(flatRead) : loaded.policy.value) : null;
  const storedIns = landed?.instructions ?? loaded?.instructions.value ?? "";
  const policyEtag = landed?.policyEtag ?? loaded?.policy.etag ?? "";
  const insEtag = landed?.instructionsEtag ?? loaded?.instructions.etag ?? "";
  // A control's stored value, as its box shows it.
  const storedOf = (c: Control) => draftOf(c, flatRead[pkey(c)]);
  // What a control's box shows: the edit, else the stored value.
  const shownOf = (c: Control) => (c.key in drafts ? drafts[c.key] : storedOf(c));
  const instructions = insDraft ?? storedIns;
  const policyText = advDraft?.v ?? (storedPolicy ? json(storedPolicy) : "");
  // A control is on screen unless it is optional and the policy read has no
  // such key (a service before it).
  const shownControl = (c: Control) => !c.optional || pkey(c) in flatRead;
  // groupChange is what a group's edits change from the snapshot: only
  // those keys. An entry that is not a value yet holds an error instead.
  const groupChange = (g: Group): { change: Record<string, unknown>; errors: Record<string, string> } => {
    const change: Record<string, unknown> = {};
    const errors: Record<string, string> = {};
    // A rule list is rebuilt from its Commands and Tools boxes into one list.
    for (const k of [...new Set(g.controls.filter((c) => c.of).map(pkey))]) {
      const cmd = g.controls.find((c) => pkey(c) === k && c.of === "cmd");
      const tool = g.controls.find((c) => pkey(c) === k && c.of === "tool");
      if (!cmd || !tool || (!(cmd.key in drafts) && !(tool.key in drafts))) continue;
      const next = ruleChange({ [cmd.key]: shownOf(cmd), [tool.key]: shownOf(tool) }, cmd.key, tool.key, flatRead[k]);
      if (next !== undefined) change[k] = next;
    }
    for (const c of g.controls) {
      if (c.of || !shownControl(c)) continue;
      if (!(c.key in drafts) || drafts[c.key] === storedOf(c)) continue;
      const r = valueOf(c, drafts[c.key]);
      if ("error" in r) {
        errors[c.key] = r.error;
        continue;
      }
      if (!same(r.v, flatRead[c.key])) change[c.key] = r.v;
    }
    return { change, errors };
  };

  const instructionsChanged = !!loaded && insDraft !== null && insDraft !== storedIns;

  // What each part holds that is not saved: its edits against the snapshot.
  const dirty: Partial<Record<Part, boolean>> = {};
  for (const g of GROUPS) {
    const { change, errors } = groupChange(g);
    dirty[g.id] = !!loaded && (Object.keys(change).length > 0 || Object.keys(errors).length > 0);
  }
  dirty.context = dirty.context || instructionsChanged;
  dirty.advanced = !!storedPolicy && advDraft !== null && advDraft.v !== json(storedPolicy);
  // Each key save and each Remove is done at once, so nothing waits to be
  // saved.
  const anyDirty = SETTINGS_TABS.some((k) => dirty[k]);
  dirtyRef.current = anyDirty;

  // A settings.changed on the stream: with nothing unsaved, the page reads
  // the whole snapshot again; with edits, it only says so. A change at or
  // below the version the page holds (its own save's echo) is no news. On
  // an older AgentBus the event has no version, and every one is news. One
  // that arrives before the first read is done waits for it.
  const seen = useRef(changes);
  const pending = useRef(false);
  useEffect(() => {
    const was = seen.current ?? {};
    seen.current = changes;
    for (const [name, n] of Object.entries(changes ?? {})) {
      if (n !== (was[name] ?? 0) && HELD.has(name)) pending.current = true;
    }
  }, [changes]);
  useEffect(() => {
    if (!pending.current || !snap) return;
    pending.current = false;
    if (settingsVersion !== undefined && snap.version !== undefined) {
      if (settingsVersion <= snap.version || ownVersions.current.has(settingsVersion)) return;
    }
    if (anyDirty) setElsewhere(true);
    else readAll();
  }, [changes, settingsVersion, snap, anyDirty, readAll]);
  // Once nothing is unsaved, a newer version the page held back is read.
  useEffect(() => {
    if (!elsewhere || anyDirty) return;
    setElsewhere(false);
    readAll();
  }, [elsewhere, anyDirty, readAll]);

  // save runs a part's write. Success clears that part's edits and reads the
  // whole snapshot again. A 412 says the part changed elsewhere; nothing is
  // cleared, so Reload shows what is stored, and what a two-part save wrote
  // first. Only this part's Save waits for its write.
  const save = async (p: Part, write: () => Promise<Landed>, clear: () => void) => {
    if (saving[p]) return;
    setSaving((cur) => ({ ...cur, [p]: true }));
    setMessage(null);
    let sent: Landed;
    try {
      sent = await write();
    } catch (err) {
      const e = err as Error & { status?: number };
      if (e.status === 412) setElsewhere(true);
      else setMessage({ part: p, text: e.message, ok: false });
      return;
    } finally {
      setSaving((cur) => ({ ...cur, [p]: false }));
    }
    setLanded((l) => ({
      policy: { ...(l?.policy ?? {}), ...sent.policy },
      instructions: sent.instructions ?? l?.instructions,
      policyEtag: sent.policyEtag ?? l?.policyEtag,
      instructionsEtag: sent.instructionsEtag ?? l?.instructionsEtag,
      version: l?.version === undefined || sent.version === undefined ? sent.version : Math.max(l.version, sent.version),
    }));
    clear();
    setMessage({ part: p, text: "Saved.", ok: true });
    readAll(true);
  };
  const wrote = (v: Versioned<unknown>) => {
    if (v.version !== undefined) ownVersions.current.add(v.version);
    return v;
  };
  // moved says a key a save changes has moved since its edit began: a
  // change made elsewhere (or on another tab) the person never saw. The
  // save is refused as a 412 is.
  const moved = (base: Record<string, unknown> | undefined, change: Record<string, unknown>) =>
    !!base && Object.keys(change).some((k) => !same(base[k], flatRead[k]));

  const note = (p: string) =>
    message?.part === p &&
    (message.ok ? (
      <div className="nd-note ok">{message.text}</div>
    ) : (
      <Notice kind="error">{message.text}</Notice>
    ));

  // saveGroup sends only the group's changed keys (PATCH). Context also
  // writes the instructions, when they changed: their own document (PUT).
  // Each part goes with the ETag it was read with.
  const saveGroup = (g: Group) => {
    if (!loaded) return;
    const { change, errors } = groupChange(g);
    if (Object.keys(errors).length > 0) return;
    const policy = Object.keys(change).length > 0;
    const ins = g.id === "context" && instructionsChanged;
    if (!policy && !ins) return;
    if (policy && moved(bases[g.id], change)) {
      setElsewhere(true);
      return;
    }
    const sentIns = instructions;
    // The policy goes with the ETag of what the page shows; the instructions
    // with the ETag they had when their edit began, so a change made since
    // is refused (412).
    const pTag = policyEtag;
    const iTag = insBase ?? insEtag;
    save(
      g.id,
      async () => {
        const out: Landed = { policy: {} };
        if (policy) {
          const r = wrote(await api.patchPolicy(nestPolicy(change), pTag));
          out.policy = flatPolicy(nestPolicy(change));
          out.policyEtag = r.etag;
          out.version = r.version;
        }
        if (ins) {
          const r = wrote(await api.putInstructions(sentIns, iTag));
          out.instructions = sentIns;
          out.instructionsEtag = r.etag;
          out.version = r.version;
        }
        return out;
      },
      () => {
        setDrafts((cur) => {
          const next = { ...cur };
          for (const c of g.controls) delete next[c.key];
          return next;
        });
        setBases((b) => ({ ...b, [g.id]: undefined }));
        if (ins) {
          setInsDraft(null);
          setInsBase(null);
        }
      },
    );
  };

  const saveAdvanced = () => {
    if (!loaded || !advDraft) return;
    let p: Policy;
    try {
      p = JSON.parse(policyText);
    } catch {
      setMessage({ part: "advanced", text: "The policy is not valid JSON.", ok: false });
      return;
    }
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      setMessage({ part: "advanced", text: "The policy must be one JSON object.", ok: false });
      return;
    }
    const change = changeOf(advDraft.base, p);
    if (isEmpty(change)) {
      setAdvDraft(null);
      setMessage({ part: "advanced", text: "Nothing changed. A key left out keeps its value.", ok: true });
      return;
    }
    // The text was typed over base. A key it changes that has moved in the
    // snapshot since (a save on another tab read back) is a conflict, as a
    // 412 is: the write would replace a value the person never saw.
    if (moved(flatPolicy(advDraft.base), flatPolicy(change))) {
      setElsewhere(true);
      return;
    }
    const pTag = policyEtag;
    save(
      "advanced",
      async () => {
        const r = wrote(await api.patchPolicy(change, pTag));
        return { policy: flatPolicy(change), policyEtag: r.etag, version: r.version };
      },
      () => setAdvDraft(null),
    );
  };

  const info = loaded?.info.value;
  const ready = !!(loaded && info);

  // reset puts a part back to the snapshot: it drops the part's edits.
  const reset = (p: Part) => {
    const g = GROUPS.find((x) => x.id === p);
    if (g) {
      setDrafts((cur) => {
        const next = { ...cur };
        for (const c of g.controls) delete next[c.key];
        return next;
      });
    }
    if (g) setBases((b) => ({ ...b, [g.id]: undefined }));
    if (p === "context") {
      setInsDraft(null);
      setInsBase(null);
    }
    if (p === "advanced") setAdvDraft(null);
    setMessage(null);
  };

  // The left column: the six tabs, in order, each saved on its own. Only
  // the name: each setting says what it does on its own row.
  const NAMES: Record<Part, string> = {
    agents: "Agents",
    limits: "Limits",
    context: "Context",
    sandbox: "Sandbox",
    advanced: "Advanced",
  };
  const parts: [Part, string][] = SETTINGS_TABS.map((k) => [k, NAMES[k]]);
  const unsaved = parts.filter(([k]) => dirty[k]).map(([, n]) => n);
  const unsavedWords = unsaved.join(" and ").replace(/ and (?=.* and )/g, ", ");

  // Reload drops every edit and reads the whole snapshot. With edits, it
  // asks first.
  const [reloadAsk, setReloadAsk] = useState(false);
  const reload = () => {
    setDrafts({});
    setBases({});
    setInsDraft(null);
    setInsBase(null);
    setAdvDraft(null);
    setMessage(null);
    setElsewhere(false);
    setReloadAsk(false);
    readAll(true);
  };

  // Leaving with changes not saved asks first: a move within the cockpit
  // through the page guard, a reload or a closed tab through the browser.
  const [asking, setAsking] = useState<(() => void) | null>(null);
  // Asked while a save was landing, and nothing is unsaved now: nothing
  // would be lost, so the move goes on.
  useEffect(() => {
    if (anyDirty || !asking) return;
    setAsking(null);
    asking();
  }, [anyDirty, asking]);
  useEffect(() => {
    if (!anyDirty) return;
    setLeaveGuard((leave) => setAsking(() => leave));
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      setLeaveGuard(null);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [anyDirty]);

  const list = parts.map(([k, name]) => (
    <a
      key={k}
      href={`/settings#${k}`}
      className={`prow pick${part === k ? " on" : ""}`}
      data-part={k}
      aria-current={part === k}
      onClick={follow(() => setPart(k))}
    >
      <span className="pr-n">
        {name}
        {dirty[k] && <span className="pr-dirty">Unsaved</span>}
      </span>
    </a>
  ));

  // Save is open only while the part on screen holds a change it can save;
  // Reset shows only then.
  const saveBtn = (onClick: () => void, can = true) => (
    <span className="pg-save-at">
      {dirty[part] && <span className="pg-dirty">Unsaved changes</span>}
      <SaveReset
        dirty={ready && !!dirty[part]}
        saving={!!saving[part]}
        canSave={can && !saving[part]}
        onSave={onClick}
        onReset={() => reset(part)}
      />
    </span>
  );

  // The right column of every tab: what it is about and how it applies.
  const sidePanel = (lines: string[]) => (
    <>
      {head("How it applies")}
      <div className="colbody pg-body">
        {lines.map((t, i) => (
          <p className="pg-note" key={i}>
            {t}
          </p>
        ))}
      </div>
    </>
  );

  const head = (title: React.ReactNode, action?: React.ReactNode) => <ColHead title={title} action={action} />;
  // The page's state: one read error, or the one line that a newer version
  // is held back, or Loading before the first snapshot.
  const status = (
    <>
      {readError && (
        <Notice kind="error">
          {readError}{" "}
          <Button kind="link" onClick={() => readAll()}>
            Read again
          </Button>
        </Notice>
      )}
      {elsewhere && (
        <Notice kind="warn" className="pg-stale" role="status">
          Changed elsewhere.{" "}
          <Button kind="link" onClick={() => (anyDirty ? setReloadAsk(true) : reload())}>
            Reload
          </Button>
        </Notice>
      )}
      {!loaded && !readError && <Loading />}
    </>
  );

  // The setters keep what the person typed. An edit equal to what is
  // shown stored is no edit. A tab's first edit takes what the page shows
  // as its base; its last edit gone, the base goes too.
  const set = (key: string, v: string | boolean) => {
    const c = CONTROLS.find((x) => x.key === key)!;
    const g = GROUPS.find((x) => x.controls.includes(c))!;
    const now = storedOf(c);
    const next = { ...drafts };
    if (v === now) delete next[key];
    else next[key] = v;
    setDrafts(next);
    const any = g.controls.some((x) => x.key in next);
    if (!any) setBases((b) => ({ ...b, [g.id]: undefined }));
    else if (!bases[g.id]) setBases((b) => ({ ...b, [g.id]: flatRead }));
  };
  const setIns = (v: string) => {
    if (v === storedIns) {
      setInsDraft(null);
      setInsBase(null);
      return;
    }
    if (insDraft === null) setInsBase(insEtag);
    setInsDraft(v);
  };
  const setPolicyText = (v: string) => {
    if (!storedPolicy) return;
    const now = storedPolicy;
    setAdvDraft((cur) => (v === json(now) ? null : { v, base: cur?.base ?? now }));
  };


  // control is one setting: its name, the control, and its one plain line.
  const control = (c: Control, error?: string) => {
    const d = shownOf(c);
    let input: React.ReactNode;
    switch (c.kind.t) {
      case "switch":
      case "onoff": {
        input = <Switch name={c.key} label={d === true ? "On" : "Off"} on={d === true} onChange={(v) => set(c.key, v)} />;
        break;
      }
      case "seg":
        input = (
          <Seg
            label={c.name}
            value={String(d ?? "")}
            options={c.kind.options.map(([value, label]) => ({ value, label }))}
            onChange={(v) => set(c.key, v)}
          />
        );
        break;
      case "list":
        input = (
          <textarea
            name={c.key}
            rows={4}
            className={c.kind.mono ? "pg-mono" : undefined}
            value={String(d ?? "")}
            onChange={(e) => set(c.key, e.target.value)}
            placeholder="none"
            spellCheck={false}
            aria-label={c.name}
          />
        );
        break;
      case "number":
      case "percent": {
        const box = (
          <input
            type="text"
            inputMode={c.kind.t === "number" && c.kind.whole ? "numeric" : "decimal"}
            name={c.key}
            className="pg-num"
            value={String(d ?? "")}
            onChange={(e) => set(c.key, e.target.value)}
            placeholder={String(draftOf(c, c.dflt))}
            aria-label={c.name}
          />
        );
        input = (
          <span className="pg-budget-in">
            {box}
            {c.unit && <span className="pg-unit">{c.unit}</span>}
          </span>
        );
        break;
      }
    }
    return (
      <React.Fragment key={c.key}>
      {c.head && <div className="pg-ctl-h">{c.head}</div>}
      <div className="pg-ctl" data-key={c.key}>
        <span className="pg-ctl-n">{c.name}</span>
        <span className="pg-note">{c.line}</span>
        {c.more && <span className="nd-note">{c.more}</span>}
        {input}
        {error && (
          <Notice kind="error" inline>
            {error}
          </Notice>
        )}
      </div>
      </React.Fragment>
    );
  };

  let main: React.ReactNode;
  let side: React.ReactNode;
  const group = GROUPS.find((g) => g.id === part);
  if (group) {
    const { errors } = groupChange(group);
    const can = Object.keys(errors).length === 0;
    const shown = group.controls.filter(shownControl);
    const words = instructions.trim() ? instructions.trim().split(/\s+/).length : 0;
    main = (
      <>
        {head(group.name, saveBtn(() => saveGroup(group), can))}
        <div className="colbody pg-body">
          {status}
          {ready && (
            <>
              {note(group.id)}
                            {shown.length > 0 && (
                <fieldset className="pg-edit pg-ctls" disabled={!!saving[group.id]}>
                  {shown.map((c) => control(c, errors[c.key]))}
                </fieldset>
              )}
              {group.id === "context" && (
                <div className="pg-ctls pg-instructions">
                  <div className="pg-ctl" data-key="instructions">
                    <span className="pg-ctl-n">Instructions</span>
                    <span className="pg-note">
                      Every turn gets these words, at most 64 KiB. <code>{"{session}"}</code> becomes the turn&apos;s session id.{" "}
                      <span className="dim">{plural(words, "word")}</span>
                    </span>
                    <textarea
                      name="instructions"
                      className="pg-text"
                      aria-label="Instructions"
                      value={instructions}
                      onChange={(e) => setIns(e.target.value)}
                      disabled={!!saving.context}
                    />
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </>
    );
    side = sidePanel(group.sideIf && group.sideIf.key in flatRead ? [...group.side, group.sideIf.line] : group.side);
  } else {
    main = (
      <>
        {head("Advanced", saveBtn(saveAdvanced))}
        <div className="colbody pg-body">
          {status}
          {ready && (
            <>
              {note("advanced")}
                            <textarea
                name="policy"
                className="st-code pg-code"
                aria-label="Policy"
                value={policyText}
                onChange={(e) => setPolicyText(e.target.value)}
                disabled={!!saving.advanced}
                spellCheck={false}
              />
            </>
          )}
        </div>
      </>
    );
    side = sidePanel(ADVANCED_SIDE);
  }

  const leaveAsk = asking && (
    <ConfirmDialog
      className="leave-ask"
      title="Unsaved changes"
      line={`Your changes to ${unsavedWords} are not saved. Leave and lose them?`}
      action="Leave without saving"
      busyAction="Leaving…"
      onConfirm={async () => {
        const leave = asking;
        setLeaveGuard(null);
        leave();
      }}
      onClose={() => setAsking(null)}
    />
  );

  const reloadDialog = reloadAsk && (
    <ConfirmDialog
      className="reload-ask"
      title="Reload settings?"
      line={`Your changes to ${unsavedWords} are not saved. Reload and lose them?`}
      action="Reload"
      busyAction="Reloading…"
      onConfirm={async () => reload()}
      onClose={() => setReloadAsk(false)}
    />
  );

  return (
    <>
    {leaveAsk}
    {reloadDialog}
    <PageFrame
      title="Settings"
      current="settings"
      subtitle={info?.changed ? `Last changed ${shortWhen(info.changed)}` : undefined}
      onBack={onBack}
      onApps={onApps}
      onMachines={onMachines}
      onSecrets={onSecrets}
      onSettings={onSettings}
      version={version}
      sourceLabel={sourceLabel}
      streamUp={streamUp}
      onDisconnect={onDisconnect}
      disconnectLabel={disconnectLabel}
      list={list}
      main={main}
      side={side}
    />
    </>
  );
};

// SETTINGS_CONTROLS are every control, for tests: each key of the policy a
// person may set has one.
export const SETTINGS_CONTROLS = [...new Set(CONTROLS.map(pkey))];

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

// shortWhen is a date and time short enough for one line of the side column:
// "16 Nov, 15:47" in the reader's own locale and clock.
export function shortWhen(iso: string): string {
  const d = new Date(iso);
  const day = d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return `${day}, ${time}`;
}

