import React, { useEffect, useRef, useState } from 'react';
import { CloseIcon } from './Icons';
import { ColHead } from './PageFrame';
import { Button, KindPill } from './Controls';
import { Cost } from './Cost';
import { belowWord, doingLook, endedState, kindOf, nodeTitle, TreeNode, treeCost, WorkTree } from '../data/tree';
import { formatElapsed } from '../data/liveStatus';
import { formatAgo, formatCost } from '../utils/format';
import { useNow } from '../utils/useNow';
import { SESSIONS } from '../words';

// The map (/map): the one place the whole tree of asks is drawn (his rule,
// 2026-12-09 18:20). Every other view shows one level plus counts.
//
// An indented outline, top-down, as paperclip's Org page draws its org tree:
// each session one line (state colour, its agent's name, time, cost), the
// sessions it asked under it. It reads the same tree as the Sessions list
// (data/tree.ts), which the stream and the turn list keep current, so a new
// ask shows as it starts.
//
// One view. Every root shows as its own line, idle or not, so a new idle
// session never reads "1 finished". Below the roots, each level folds by one
// rule: work under way shows, and the finished sessions of a level fold to
// one "N finished" line at its bottom, which opens on a click. A level has at
// most one such line. The page keeps the cockpit's Agents column on its left;
// its one title is the map's own, with the cost of everything it shows.

interface MapPageProps {
  tree: WorkTree;
  // The saved agents, to name each node by its agent (Builder, Reviewer).
  agents?: readonly { id: string; name: string }[];
  // Archived sessions at the top show too (the list's Show archived).
  archived?: boolean;
  // Opens a session in the cockpit.
  onOpen: (id: string) => void;
  // Leaves the map: the X at the top right, or Escape.
  onClose: () => void;
}

// How deep a level shows whole, finished sessions too: the roots only, so a
// root is always its own line, even when all under it is finished.
const OPEN_DEPTH = 0;

export const MapPage: React.FC<MapPageProps> = ({ tree, agents, archived, onOpen, onClose }) => {
  // Escape leaves the map, unless a dialog took the key first (Dialog.tsx
  // marks it on document, before this runs on window).
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // The folds opened by a click, by the id of the node whose level it is.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const roots = tree.roots.filter((r) => archived || !r.row.archived);
  const now = useNow(roots.some((r) => r.live));
  const total = treeCost(roots);

  // A node's line: its state as colour (the word on hover), its agent's name
  // and what it was asked, which open it, how long its work has run (or when
  // it was last active), and its cost. A root that asked others also shows
  // the cost of its whole tree.
  const line = (n: TreeNode, root: boolean) => {
    const look = doingLook(n, now);
    const time = n.live && n.sinceMs !== undefined ? formatElapsed(now - n.sinceMs) : formatAgo(n.row.last, now);
    const t = nodeTitle(n.row, agents);
    const all = root && n.children.length > 0 ? treeCost(n) : undefined;
    // Every node has the one dot (data/tree.ts toneOf), finished ones too:
    // its colour and hover word say how its latest turn ended.
    return (
      <div className="map-line" data-look={look.cls} data-state={n.live ? n.doing : endedState(n)}>
        <i className={`live ${look.cls}`} role="img" title={look.word} aria-label={look.word} />
        <KindPill kind={kindOf(n.row)} />
        <Button kind="link" className="map-title" title={t.whole} onClick={() => onOpen(n.id)}>
          {t.name ?? t.what}
          {t.name && t.what && <span className="map-what">{t.what}</span>}
        </Button>
        {n.running > 0 && <span className="map-below">{belowWord(n.running)}</span>}
        {time && <span className="map-time">{time}</span>}
        {formatCost(n.row.cost_usd) && <Cost className="map-cost" usd={n.row.cost_usd} complete={n.row.cost_complete} />}
        {all && formatCost(all.usd) && (
          <span className="map-cost map-tree-cost" title="This session and every session under it">
            <Cost usd={all.usd} complete={all.complete} /> in all
          </span>
        )}
      </div>
    );
  };

  // A level of the tree, depth deep, asked by the node key: whole down to
  // OPEN_DEPTH; below it, work under way always and the finished nodes folded
  // to one count.
  const branch = (nodes: TreeNode[], key: string, depth: number): React.ReactNode => {
    const whole = depth <= OPEN_DEPTH;
    const live = nodes.filter((n) => n.live);
    const done = whole ? [] : nodes.filter((n) => !n.live);
    const shown = whole ? nodes : open.has(key) ? [...live, ...done] : live;
    if (shown.length === 0 && done.length === 0) return null;
    return (
      <ul className="map-level">
        {shown.map((n) => (
          <li key={n.id} className="map-node" data-session={n.id} data-doing={n.doing}>
            {line(n, depth === 0)}
            {n.children.length > 0 && branch(n.children, n.id, depth + 1)}
          </li>
        ))}
        {done.length > 0 && (
          <li className="map-fold">
            <Button kind="link" small className="map-more" aria-expanded={open.has(key)} onClick={() => toggle(key)}>
              {open.has(key) ? 'Fold finished' : `${done.length} finished`}
            </Button>
          </li>
        )}
      </ul>
    );
  };

  return (
    <main className="pg-main wide" aria-label="Map">
      <ColHead
        title="Map"
        sub={formatCost(total.usd) ? <Cost className="map-total" usd={total.usd} complete={total.complete} /> : undefined}
        action={
          <button type="button" className="icon-btn p-close map-close" onClick={onClose} aria-label="Close the map" title="Close (Esc)">
            <CloseIcon />
          </button>
        }
      />
      <div className="colbody pg-body map">{branch(roots, '', 0) ?? <p className="empty">No {SESSIONS} yet.</p>}</div>
    </main>
  );
};
