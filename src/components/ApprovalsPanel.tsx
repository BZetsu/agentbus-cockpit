import React, { useEffect, useMemo, useRef, useState } from 'react';
import { DataSource, HeldApproval, ApprovalDecision } from '../types';
import { ListFeed, useListRead } from '../data/listEvents';
import { ApprovalCard } from './ApprovalCard';
import { noteAttention } from '../utils/tabAttention';

// How often to re-read the commands waiting for a person from a service whose
// stream does not say when the lists change (data/listEvents.ts).
const POLL_MS = 2000;

// The commands waiting for a person, as cards: one per held reply. It reads
// GET /api/v0/approvals when the feed says it changed, and again after an
// answer (the answered one leaves, and after Allow the continuation turn
// appears in the session). A source without the approvals routes shows nothing.
export const ApprovalsPanel: React.FC<{
  dataSource: DataSource;
  sessionId?: string;
  // Says when the approvals changed; without it they are polled.
  feed?: ListFeed;
}> = ({ dataSource, sessionId, feed }) => {
  const [approvals, setApprovals] = useState<HeldApproval[]>([]);
  const list = dataSource.listApprovals;
  const decideFn = dataSource.decideApproval;
  // The approvals already seen: one that is new while the tab is hidden counts
  // in the tab title. The first read only fills it.
  const seen = useRef<Set<string> | null>(null);
  // Whether the panel still shows this source: an answer that lands after it
  // left, or after the source changed, starts no read.
  const shownSource = useRef<DataSource | null>(null);
  useEffect(() => {
    // A new source starts a new baseline: its waiting commands are not new.
    seen.current = null;
    shownSource.current = dataSource;
    return () => {
      shownSource.current = null;
    };
  }, [dataSource]);

  // One read at a time (useListRead), so answers arrive in order and an old
  // one cannot clear what was counted. A failed read keeps the last list.
  const read = useMemo(
    () =>
      list &&
      (async (wanted: () => boolean) => {
        const got = await dataSource.listApprovals!();
        if (!got || !wanted()) return;
        if (seen.current) {
          for (const a of got) if (!seen.current.has(a.id)) noteAttention();
        }
        seen.current = new Set(got.map((a) => a.id));
        setApprovals(got);
      }),
    [dataSource, list]
  );
  const reload = useListRead(feed, 'approvals', read, POLL_MS);

  if (!list || !decideFn) return null;
  const shown = sessionId ? approvals.filter((a) => a.session === sessionId) : approvals;
  if (shown.length === 0) return null;

  const answer = async (id: string, decision: ApprovalDecision) => {
    await dataSource.decideApproval!(id, decision);
    if (shownSource.current === dataSource) reload();
  };

  return (
    <div className="ask-panel" aria-label="Commands to approve">
      {shown.map((a) => (
        <ApprovalCard key={a.id} approval={a} decide={answer} />
      ))}
    </div>
  );
};
