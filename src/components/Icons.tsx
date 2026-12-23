import React from 'react';
import { WorkspaceMode } from '../types';
import { stateTone, stateWord, TurnState } from '../data/turnState';
import type { Tone } from '../data/tree';
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CirclePause,
  CircleStop,
  CircleX,
  Clock,
  Copy,
  FileDiff,
  Folder,
  LayoutGrid,
  KeyRound,
  Lock,
  Menu,
  MessageSquare,
  Monitor,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  ShieldLock,
  ShieldOff,
  X,
} from 'lucide-react';

// The cockpit's icons, from Lucide (thin-stroke, ISC), re-exported under the
// cockpit's own names so callers do not change. Every action icon lives here,
// one icon per action; colour is currentColor.

export const ChevIcon: React.FC = () => <ChevronRight size={12} strokeWidth={2} aria-hidden="true" />;

export const DownIcon: React.FC = () => <ChevronDown size={12} strokeWidth={2} aria-hidden="true" />;

export const BackIcon: React.FC = () => <ChevronLeft size={14} strokeWidth={2} aria-hidden="true" />;

export const MenuIcon: React.FC = () => <Menu size={14} strokeWidth={1.9} aria-hidden="true" />;

export const PencilIcon: React.FC = () => <Pencil size={12} strokeWidth={1.8} aria-hidden="true" />;

export const ArrowDownIcon: React.FC = () => <ArrowDown size={16} strokeWidth={2} aria-hidden="true" />;

export const FoldCloseIcon: React.FC = () => <PanelLeftClose size={16} strokeWidth={1.8} aria-hidden="true" />;

export const FoldOpenIcon: React.FC = () => <PanelLeftOpen size={16} strokeWidth={1.8} aria-hidden="true" />;

export const HintIcon: React.FC = () => <CircleAlert size={14} strokeWidth={2} aria-hidden="true" />;

export const PlusIcon: React.FC = () => <Plus size={12} strokeWidth={2} aria-hidden="true" />;

// A folder in Choose a folder: each row, and the row that goes up.
export const FolderIcon: React.FC = () => <Folder size={14} strokeWidth={1.8} aria-hidden="true" />;

export const CopyIcon: React.FC = () => <Copy size={12} strokeWidth={1.7} aria-hidden="true" />;

export const TickIcon: React.FC = () => <Check size={13} strokeWidth={2.5} aria-hidden="true" />;

export const CloseIcon: React.FC = () => <X size={16} strokeWidth={2.2} aria-hidden="true" />;

// ShieldIcon marks a session that runs in a copy of the folder (Copy or Sandbox).
export const ShieldIcon: React.FC = () => <ShieldCheck size={14} strokeWidth={1.8} aria-hidden="true" />;

// An agent's mode as one small icon, in the status marks' style. One shield
// family, read as permission levels: Direct, in the folder as it is, has
// none (the shield struck through); Copy, behind the copy wall, a shield;
// Sandbox, in a copy under the permission rules, a shield with a lock.
// title is its hover text; the mode's name is its label.
const MODE_ICON: Record<WorkspaceMode, React.ComponentType<{ size?: number; strokeWidth?: number; 'aria-hidden'?: 'true' }>> = {
  direct: ShieldOff,
  copy: Shield,
  sandbox: ShieldLock,
};

export const ModeIcon: React.FC<{ mode: WorkspaceMode; label: string; title?: string }> = ({ mode, label, title }) => {
  const Icon = MODE_ICON[mode];
  return (
    <span className="s-icons">
      <span className={`s-ic mode-ic ${mode}`} data-mode={mode} role="img" title={title || label} aria-label={label}>
        <Icon size={13} strokeWidth={1.8} aria-hidden="true" />
      </span>
    </span>
  );
};

// LockIcon marks an archived session, hidden from the list.
export const LockIcon: React.FC = () => <Lock size={14} strokeWidth={1.8} aria-hidden="true" />;

// OldIcon marks a session with no activity for a long time (data/oldSession.ts).
export const OldIcon: React.FC = () => <Clock size={13} strokeWidth={1.8} aria-hidden="true" />;

// UnappliedIcon marks a workspace with changes not applied to the folder yet.
export const UnappliedIcon: React.FC = () => <FileDiff size={13} strokeWidth={1.8} aria-hidden="true" />;

// MapIcon opens the map: the whole tree of asks, on its own page.
export const MapIcon: React.FC = () => <Network size={14} strokeWidth={1.8} aria-hidden="true" />;

// Navigation icons for the left column's foot nav.
export const CockpitNavIcon = Monitor;
export const AppsNavIcon = LayoutGrid;
export const MachinesNavIcon = Server;
export const SecretsNavIcon = KeyRound;
export const SettingsNavIcon = Settings;
export const FeedbackNavIcon = MessageSquare;

export const CopyButton: React.FC<{ text: string; copiedLabel?: string }> = ({ text, copiedLabel }) => {
  const [copied, setCopied] = React.useState(false);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      type="button"
      className="copy"
      onClick={handleCopy}
      title={copied ? (copiedLabel ?? 'Copied!') : 'Copy to clipboard'}
      aria-label={copied ? (copiedLabel ?? 'Copied') : 'Copy'}
    >
      {copied ? (copiedLabel ? <span className="copy-ok">{copiedLabel}</span> : <TickIcon />) : <CopyIcon />}
    </button>
  );
};

// What a copy session's shield says on hover.
export const MODE_TIP: Record<'copy' | 'sandbox', string> = {
  copy: 'Copy: runs in a copy of the folder; apply its changes when ready',
  sandbox: 'Sandbox: runs in a copy of the folder, under your permission rules; apply its changes when ready',
};

// A turn's state as one small icon, with A2A's names. The word is only its
// tooltip and label, so the mark stays quiet.
const STATE_ICON: Record<TurnState, React.ComponentType<{ size?: number; strokeWidth?: number; 'aria-hidden'?: 'true' }>> = {
  submitted: CircleDashed,
  working: CircleDot,
  'waiting-for-approval': CirclePause,
  completed: CircleCheck,
  failed: CircleX,
  canceled: CircleStop,
};

export const TurnStateIcon: React.FC<{ state: TurnState }> = ({ state }) => {
  const Icon = STATE_ICON[state];
  const word = stateWord(state);
  return (
    <span className={`s-ic turn-state ${stateTone(state)}`} data-state={state} title={word} aria-label={word}>
      <Icon size={13} strokeWidth={1.8} aria-hidden="true" />
    </span>
  );
};

// One slot for a session's status marks, right after its name, the same in the
// list card and the conversation header: the running dot (as today), the
// latest turn's state, and a lock when it is archived, or a clock when it is
// old. No mode: a session works the way its agent does, so the mode shows
// once, on the agent's card (ModeIcon). Each has its own tooltip. Colour and size are
// the muted tokens.
export const SessionStatus: React.FC<{
  running?: boolean;
  lock?: string | null;
  // Says how long the session has had no activity, when it is old. An
  // archived session shows its lock only.
  old?: string | null;
  // The latest turn's state, when the service sends one. While the running
  // dot shows, "working" says nothing more and is left out.
  state?: TurnState;
  // What is under way, for the running dot (data/tree.ts doingLook): its
  // colour (toneOf: green working, amber held for you, grey the rest) and its tooltip. With
  // a tone the dot carries the state, so the state icon is left out.
  tone?: Tone;
  word?: string;
}> = ({ running, lock, old, state, tone, word }) => {
  const shown = state && !(running && (state === 'working' || tone)) ? state : undefined;
  if (!running && !lock && !old && !shown) return null;
  const label = word ?? 'Running';
  return (
    <span className="s-icons">
      {running ? <i className={`live${tone ? ` ${tone}` : ''}`} role="img" title={label} aria-label={label} /> : null}
      {shown ? <TurnStateIcon state={shown} /> : null}
      {lock ? (
        <span className="s-ic s-lock" title={lock} aria-label={lock}>
          <LockIcon />
        </span>
      ) : old ? (
        <span className="s-ic s-old" role="img" title={old} aria-label={old}>
          <OldIcon />
        </span>
      ) : null}
    </span>
  );
};

// BusMark is the AgentBus logo: an orange bus with three navy windows and two
// white wheels, as on the site. It sits before the name in the left column.
export const BusMark: React.FC = () => (
  <svg className="bus-mark" width="22" height="17" viewBox="0 0 26 20" fill="none" aria-hidden="true">
    <rect x="1" y="2" width="24" height="13" rx="4" fill="#FE8919" />
    <rect x="4" y="5" width="5" height="4" rx="1" fill="#0B1F4D" />
    <rect x="10.5" y="5" width="5" height="4" rx="1" fill="#0B1F4D" />
    <rect x="17" y="5" width="5" height="4" rx="1" fill="#0B1F4D" />
    <circle cx="7" cy="16" r="2.6" fill="#FFFFFF" />
    <circle cx="19" cy="16" r="2.6" fill="#FFFFFF" />
  </svg>
);
