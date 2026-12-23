// The lists the cockpit reads again when an event says they changed, in place
// of a timer (agentbus-notes plans/DESIGN_cockpit_events.md, slice 2).
//
// One table (listsOf) maps an event's kind to the lists it changes. The app
// hands every streamed event to the feed (useListFeed), and each list's
// reader (useListRead) reads once for the events that came close together.
//
// A control from before turn.asked, on.registered and on.removed changes the
// turn list and the ons without a word on the stream. What it serves says
// which it is: its OpenAPI description lists every kind it writes
// (tellsLists). Only a control that does not list all three is polled.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CockpitEvent, DataSource } from '../types';
import { steerNotes } from './steer';

// turns: GET /turns. ons: GET /ons. approvals: GET /approvals. sent: where
// this browser's queued messages and offered notes stand, each read by id.
export type ListName = 'turns' | 'ons' | 'approvals' | 'sent';
const ALL: readonly ListName[] = ['turns', 'ons', 'approvals', 'sent'];

const LISTS: Readonly<Record<string, readonly ListName[]>> = {
  'turn.asked': ['turns', 'sent'],
  // A runner has the turn, which reads working from here, before its
  // turn.started: its copy may still be made. A control that does not write it
  // is followed all the same (it is not in NEEDED).
  'turn.taken': ['turns', 'sent'],
  'turn.started': ['turns', 'sent'],
  // A turn that ends takes the approvals it held with it.
  'turn.ended': ['turns', 'approvals', 'sent'],
  // A held call is its turn's state too.
  'approval.requested': ['approvals', 'turns'],
  'approval.decided': ['approvals', 'turns'],
  'on.registered': ['ons'],
  'on.removed': ['ons'],
  // Events were lost: any list may have changed.
  'events.dropped': ALL,
};

// The lists an event changes.
export function listsOf(e: CockpitEvent): readonly ListName[] {
  // A message the running turn took in as a note: its own turn leaves the
  // queue with no turn.started and no turn.ended. This event says it was given.
  if (e.kind === 'context.added') return steerNotes([e]).length > 0 ? ['turns', 'sent'] : [];
  return Object.prototype.hasOwnProperty.call(LISTS, e.kind) ? LISTS[e.kind] : [];
}

const NEEDED = ['turn.asked', 'on.registered', 'on.removed'];

// Whether a service's stream says every change of these lists: its OpenAPI
// description names all three kinds among those it writes.
export function tellsLists(openapi: unknown): boolean {
  const kind = (openapi as { components?: { schemas?: { EventFields?: { properties?: { kind?: { anyOf?: { enum?: unknown }[] } } } } } })
    ?.components?.schemas?.EventFields?.properties?.kind;
  const named = (Array.isArray(kind?.anyOf) ? kind.anyOf : []).flatMap((k) => (Array.isArray(k?.enum) ? k.enum : []));
  return NEEDED.every((k) => named.includes(k));
}

// How long events are gathered before the lists they name are read.
export const SETTLE_MS = 200;
// How soon the service is asked again what it tells, after a failed answer.
const ASK_AGAIN_MS = 60_000;
// The longest wait before a failed read is tried again.
const RETRY_MAX_MS = 30_000;

export interface ListFeed {
  // The stream says every change of the lists, so none is polled. False
  // until the service has said so.
  live: boolean;
  // The messages a running turn was given as notes, each with that turn, as
  // the stream said (context.added). It is the last word on them: control
  // stores the event before it marks the message delivered, so a read made
  // then may still say pending, or list the message's turn as queued.
  given: ReadonlyMap<string, string>;
  // Calls read when list changed; returns how to stop.
  follow(list: ListName, read: () => void): () => void;
  // One streamed event.
  hear(e: CockpitEvent): void;
  // The stream started, or came back: every list is read once, and the
  // service, which may be another build now, is asked again what it tells.
  restarted(): void;
}

export function useListFeed(source: DataSource): ListFeed {
  const [live, setLive] = useState(false);
  const [given, setGiven] = useState<ReadonlyMap<string, string>>(new Map());
  const feed = useMemo(() => {
    const readers = new Map<ListName, Set<() => void>>();
    const due = new Set<ListName>();
    let settle: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let asked = 0;
    const tell = (names: readonly ListName[]) => {
      if (names.length === 0) return;
      for (const n of names) due.add(n);
      settle ??= setTimeout(() => {
        settle = null;
        const now = [...due];
        due.clear();
        for (const n of now) readers.get(n)?.forEach((read) => read());
      }, SETTLE_MS);
    };
    const ask = () => {
      if (!source.tellsLists) return;
      const mine = ++asked;
      if (retry) clearTimeout(retry);
      retry = null;
      source.tellsLists().then(
        (yes) => mine === asked && setLive(yes),
        () => {
          // Not known: poll, and ask again.
          if (mine !== asked) return;
          setLive(false);
          retry = setTimeout(ask, ASK_AGAIN_MS);
        }
      );
    };
    return {
      follow(list: ListName, read: () => void) {
        const set = readers.get(list) ?? new Set();
        readers.set(list, set.add(read));
        return () => void set.delete(read);
      },
      hear(e: CockpitEvent) {
        const notes = e.turn ? steerNotes([e]) : [];
        if (notes.length > 0) setGiven((cur) => new Map([...cur, ...notes.map((n) => [n.message, e.turn!] as const)]));
        tell(listsOf(e));
      },
      ask,
      restarted() {
        tell(ALL);
        ask();
      },
      stop() {
        asked++;
        if (settle) clearTimeout(settle);
        if (retry) clearTimeout(retry);
        settle = retry = null;
      },
    };
  }, [source]);
  // Asked at once, whatever page is open: a page may hold the stream only for
  // a service that tells (Machines), so the stream's start cannot be waited for.
  useEffect(() => {
    feed.ask();
    return () => feed.stop();
  }, [feed]);
  return useMemo(() => ({ live, given, follow: feed.follow, hear: feed.hear, restarted: feed.restarted }), [live, given, feed]);
}

// Keeps one list current: read runs at once (with atOnce false and a feed that
// is not live, everyMs later), then each time the feed says the list changed,
// and every everyMs too while the feed is not live. One read runs at a time; a change that comes meanwhile is followed by one more read,
// so the last state wins. read gets a check that says whether its answer is
// still wanted, and throws when it failed: it is then tried again. Returns a
// function that reads now.
export function useListRead(
  feed: ListFeed | undefined,
  list: ListName,
  read: ((wanted: () => boolean) => Promise<void>) | undefined,
  everyMs: number,
  atOnce = true
): () => void {
  const live = !!feed?.live;
  const liveRef = useRef(live);
  liveRef.current = live;
  const run = useRef<() => void>(() => {});
  const plan = useRef<() => void>(() => {});
  const follow = feed?.follow;

  useEffect(() => {
    if (!read) return;
    let on = true;
    let reading = false;
    let again = false;
    let failed = 0;
    let begun = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const next = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (!on || reading) return;
      if (!liveRef.current) timer = setTimeout(go, everyMs);
      else if (!begun) void go();
      else if (failed > 0) timer = setTimeout(go, Math.min(everyMs * 2 ** (failed - 1), RETRY_MAX_MS));
    };
    const go = async () => {
      if (reading) {
        again = true;
        return;
      }
      reading = begun = true;
      again = false;
      try {
        await read(() => on);
        failed = 0;
      } catch {
        failed++;
      }
      reading = false;
      if (on && again) void go();
      else next();
    };
    run.current = () => void go();
    plan.current = next;
    const unfollow = follow?.(list, run.current);
    if (atOnce) void go();
    else next();
    return () => {
      on = false;
      if (timer) clearTimeout(timer);
      unfollow?.();
      run.current = plan.current = () => {};
    };
  }, [follow, list, read, everyMs, atOnce]);

  // The timer starts or stops when the service's answer arrives.
  useEffect(() => plan.current(), [live]);

  return useCallback(() => run.current(), []);
}
