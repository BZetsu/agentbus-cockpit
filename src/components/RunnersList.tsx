import { useEffect, useMemo, useState } from 'react';
import { ListFeed, ListName, useListRead } from '../data/listEvents';
import { PendingMachine, RunnerInfo, RunnersRead } from '../types';

// How often the list is read from a service whose stream does not say when it
// changes (data/listEvents.ts), or while that stream is down; and how often
// while the Machines page is shown, so a machine that runs agentbus join
// shows up while the person waits to approve it.
export const RUNNERS_POLL_MS = 30_000;
export const RUNNERS_PAGE_POLL_MS = 3_000;
// How often it is read while events say the rest. The service writes no event
// when a report goes stale on a machine that still asks for work, or when a
// machine's turns at once change: the Machines page shows those within this.
// So do the sign-in dots and the machine picks of the cockpit and the map. It
// also finds a machine that was silent so briefly that the service wrote
// neither runner.gone nor runner.back.
export const RUNNERS_SLOW_MS = 60_000;

const LISTS: readonly ListName[] = ['runners'];
const PAGE_LISTS: readonly ListName[] = ['runners', 'busy'];

// What useRunners holds: undefined before the first read, null when the
// service has no such route, else the list; the machines waiting for
// approval; the last read's error; and a read now, after a decision.
export interface RunnersState {
  runners: RunnerInfo[] | null | undefined;
  error: string | null;
  pending?: PendingMachine[];
  reload?: () => void;
}

// useRunners reads the runners, then again when the feed says they changed. No
// load (a source without the route) reads nothing. A load may answer the
// runners alone, or with the machines waiting. page: the Machines page is
// shown. Coming back to its window reads at once: the person may have run
// agentbus join in a terminal beside it. shown: something on screen shows what
// the machines report. While nothing does they are not read, and once something
// does again they are read at once.
export function useRunners(load?: () => Promise<RunnerInfo[] | RunnersRead | null>, feed?: ListFeed, page = false, shown = true): RunnersState {
  const [runners, setRunners] = useState<RunnerInfo[] | null | undefined>(load ? undefined : null);
  const [pending, setPending] = useState<PendingMachine[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!load) setRunners(null);
  }, [load]);
  const read = useMemo(
    () =>
      load &&
      (async (wanted: () => boolean) => {
        try {
          const got = await load();
          if (!wanted()) return;
          const alone = got === null || Array.isArray(got);
          setRunners(alone ? got : got.runners);
          setPending(alone ? [] : got.pending);
          setError(null);
        } catch (e) {
          if (wanted()) setError(e instanceof Error ? e.message : String(e));
          throw e;
        }
      }),
    [load]
  );
  const says = !!feed?.machines;
  // The Machines page needs more of the service than the other lists do: with
  // one that does not say when a machine asks to join, this list alone is
  // polled there.
  const pageFeed = useMemo(() => (feed && page && feed.stream && !says ? { ...feed, polled: true } : feed), [feed, page, says]);
  const reload = useListRead(
    pageFeed,
    page ? PAGE_LISTS : LISTS,
    shown ? read : undefined,
    page ? RUNNERS_PAGE_POLL_MS : RUNNERS_POLL_MS,
    true,
    feed?.stream ? RUNNERS_SLOW_MS : undefined
  );
  useEffect(() => {
    if (!page) return;
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [page, reload]);
  return { runners, error, pending, reload };
}
