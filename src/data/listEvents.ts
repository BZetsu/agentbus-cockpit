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
// (tellsLists). Only a control that does not list every NEEDED kind is polled.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CockpitEvent, DataSource } from '../types';
import { steerNotes } from './steer';

// turns: GET /turns. ons: GET /ons. approvals: GET /approvals. sent: where
// this browser's queued messages and offered notes stand, each read by id.
// runners: GET /runners. busy: the turns each machine there runs and has
// waiting, which only the Machines page shows. sessions: GET /sessions, read
// by a timer alone, while the stream that keeps it current is down.
export type ListName = 'turns' | 'ons' | 'approvals' | 'sent' | 'runners' | 'busy' | 'sessions';
const ALL: readonly ListName[] = ['turns', 'ons', 'approvals', 'sent', 'runners', 'busy'];

// What the Machines page needs besides (tellsMachines). Each is only a reason
// to read the machines again: join.name on the first two is the asker's own
// text, and nothing here shows it.
export const MACHINE_EVENTS = {
  // A machine ran agentbus join and waits for the person.
  joinAsked: 'runner.asked',
  // That request ended with no machine joined: refused, withdrawn or expired.
  // An approved one ends with runner.enrolled.
  joinDeclined: 'runner.declined',
  // A machine asks for work again after runner.gone.
  back: 'runner.back',
} as const;

const LISTS: Readonly<Record<string, readonly ListName[]>> = {
  'turn.asked': ['turns', 'sent', 'busy'],
  // A runner has the turn, which reads working from here, before its
  // turn.started: its copy may still be made. A control that does not write it
  // is followed all the same (it is not in NEEDED).
  'turn.taken': ['turns', 'sent', 'busy'],
  'turn.started': ['turns', 'sent', 'busy'],
  // A turn that ends takes the approvals it held with it.
  'turn.ended': ['turns', 'approvals', 'sent', 'busy'],
  // A held call is its turn's state too.
  'approval.requested': ['approvals', 'turns'],
  'approval.decided': ['approvals', 'turns'],
  'on.registered': ['ons'],
  'on.removed': ['ons'],
  'runner.enrolled': ['runners'],
  // A machine asked for no work for a minute: the list now reads it offline.
  'runner.gone': ['runners'],
  'runner.reported': ['runners'],
  'runner.removed': ['runners'],
  [MACHINE_EVENTS.joinAsked]: ['runners'],
  [MACHINE_EVENTS.joinDeclined]: ['runners'],
  [MACHINE_EVENTS.back]: ['runners'],
  // Events were lost: any list may have changed.
  'events.dropped': ALL,
};

// The lists an event changes.
export function listsOf(e: CockpitEvent): readonly ListName[] {
  // A message the running turn took in as a note: its own turn leaves the
  // queue with no turn.started and no turn.ended. This event says it was given.
  if (e.kind === 'context.added') return steerNotes([e]).length > 0 ? ['turns', 'sent', 'busy'] : [];
  return Object.prototype.hasOwnProperty.call(LISTS, e.kind) ? LISTS[e.kind] : [];
}

const NEEDED = ['turn.asked', 'on.registered', 'on.removed', 'runner.enrolled', 'runner.gone', 'runner.reported', 'runner.removed'];

// Whether a service's stream says every change of these lists: its OpenAPI
// description names all these kinds among those it writes. What it still
// changes with no event is read slowly (useRunners).
export function tellsLists(openapi: unknown): boolean {
  return names(openapi, NEEDED);
}

// Whether it also says when a machine asks to join and when one is back, which
// the Machines page needs too: the person who ran agentbus join looks there.
export function tellsMachines(openapi: unknown): boolean {
  return names(openapi, [...NEEDED, ...Object.values(MACHINE_EVENTS)]);
}

// What a service's stream tells: every change of the lists, and of the
// machines as the Machines page shows them.
export interface Told {
  lists: boolean;
  machines: boolean;
}

function names(openapi: unknown, kinds: readonly string[]): boolean {
  const kind = (openapi as { components?: { schemas?: { EventFields?: { properties?: { kind?: { anyOf?: { enum?: unknown }[] } } } } } })
    ?.components?.schemas?.EventFields?.properties?.kind;
  const named = (Array.isArray(kind?.anyOf) ? kind.anyOf : []).flatMap((k) => (Array.isArray(k?.enum) ? k.enum : []));
  return kinds.every((k) => named.includes(k));
}

// How long events are gathered before the lists they name are read.
export const SETTLE_MS = 200;
// How soon the service is asked again what it tells, after a failed answer.
const ASK_AGAIN_MS = 60_000;
// The longest wait before a failed read is tried again.
const RETRY_MAX_MS = 30_000;

export interface ListFeed {
  // The lists are polled (listsPolled, below: the one place that decides).
  polled: boolean;
  // The app holds the stream now (streamHeld).
  stream: boolean;
  // The stream is connected.
  up: boolean;
  // The service last said it tells what the Machines page needs too
  // (tellsMachines). It counts only while the lists are not polled.
  machines: boolean;
  // The messages a running turn was given as notes, each with that turn, as
  // the stream said (context.added). It is the last word on them: control
  // stores the event before it marks the message delivered, so a read made
  // then may still say pending, or list the message's turn as queued.
  given: ReadonlyMap<string, string>;
  // Calls read when list changed; returns how to stop.
  follow(list: ListName, read: () => void): () => void;
  // One streamed event.
  hear(e: CockpitEvent): void;
  // The stream starts from a snapshot: every list is read once.
  restarted(): void;
  // The stream is up, or it is down (broken, reconnecting or let go). Up, the
  // service, which may be another build now, is asked again what it tells;
  // back after a drop with no snapshot since, every list is read once.
  connected(up: boolean): void;
}

// What the page on screen wants of the stream: always; only from a service
// that tells what the lists need, since the page has no other use for it
// (Machines); or not at all (a hidden tab, or a page with no list).
export type StreamWish = 'always' | 'if-it-tells' | 'no';

// The last known answer to what the service tells opens the stream. It does
// not make the lists live: see listsPolled.
function streamHeld(wish: StreamWish, tells: boolean): boolean {
  return wish === 'always' || (wish === 'if-it-tells' && tells);
}

// Whether the lists are polled. They follow events only while the stream is
// connected and the service at its other end has said, since it connected,
// that it tells every change. In every other state they are polled, but one:
// a stream let go on purpose from a service that tells. No list is on screen
// then, and all are read when the stream starts again.
function listsPolled(wish: StreamWish, tells: boolean, confirmed: boolean): boolean {
  if (confirmed && tells) return false;
  return !(wish === 'no' && tells);
}

export function useListFeed(source: DataSource, wish: StreamWish): ListFeed {
  // What the service last said it tells. Kept while the stream is down.
  const [told, setTold] = useState<Told>({ lists: false, machines: false });
  const tells = told.lists;
  const machines = told.machines;
  // The service said it on the connection that is up now.
  const [confirmed, setConfirmed] = useState(false);
  const [up, setUp] = useState(false);
  const [given, setGiven] = useState<ReadonlyMap<string, string>>(new Map());
  const feed = useMemo(() => {
    const readers = new Map<ListName, Set<() => void>>();
    const due = new Set<ListName>();
    let settle: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let asked = 0;
    // The connection that is up, by number; 0 while there is none.
    let conn = 0;
    let conns = 0;
    let behind = false;
    const tell = (names: readonly ListName[]) => {
      if (names.length === 0) return;
      for (const n of names) due.add(n);
      settle ??= setTimeout(() => {
        settle = null;
        const now = [...due];
        due.clear();
        // A reader of two of the lists reads once.
        new Set(now.flatMap((n) => [...(readers.get(n) ?? [])])).forEach((read) => read());
      }, SETTLE_MS);
    };
    const ask = () => {
      if (!source.tellsLists) return;
      const mine = ++asked;
      const on = conn;
      if (retry) clearTimeout(retry);
      retry = null;
      source.tellsLists().then(
        (said) => {
          if (mine !== asked) return;
          setTold(said);
          if (on !== 0 && on === conn) setConfirmed(true);
        },
        () => {
          // Not known: the lists stay polled. Ask again.
          if (mine !== asked) return;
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
        behind = false;
        tell(ALL);
      },
      connected(up: boolean) {
        setUp(up);
        setConfirmed(false);
        if (!up) {
          conn = 0;
          behind = true;
          return;
        }
        conn = ++conns;
        if (behind) tell(ALL);
        behind = false;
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
  const polled = listsPolled(wish, tells, confirmed);
  const stream = streamHeld(wish, tells);
  return useMemo(
    () => ({ polled, stream, up, machines, given, follow: feed.follow, hear: feed.hear, restarted: feed.restarted, connected: feed.connected }),
    [polled, stream, up, machines, given, feed]
  );
}

// Keeps one list (or an answer that holds several) current: read runs at once (with atOnce false and a feed that
// is polled, everyMs later), then each time the feed says the list changed,
// and every everyMs too while it is polled. One read runs at a time; a change
// that comes meanwhile is followed by one more read, so the last state wins.
// read gets a check that says whether its answer is still wanted, and throws
// when it failed: it is then tried again. slowMs: how often it is read while it
// is not polled, for what changes with no event; absent, only events read it.
// Pass lists as a constant. Returns a function that reads now.
export function useListRead(
  feed: ListFeed | undefined,
  list: ListName | readonly ListName[],
  read: ((wanted: () => boolean) => Promise<void>) | undefined,
  everyMs: number,
  atOnce = true,
  slowMs?: number
): () => void {
  const polled = feed?.polled ?? true;
  const polledRef = useRef(polled);
  polledRef.current = polled;
  const slowRef = useRef(slowMs);
  slowRef.current = slowMs;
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
      if (polledRef.current) timer = setTimeout(go, everyMs);
      else if (!begun) void go();
      else if (failed > 0) timer = setTimeout(go, Math.min(everyMs * 2 ** (failed - 1), RETRY_MAX_MS));
      else if (slowRef.current) timer = setTimeout(go, slowRef.current);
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
    const unfollow = (typeof list === 'string' ? [list] : list).map((l) => follow?.(l, run.current));
    if (atOnce) void go();
    else next();
    return () => {
      on = false;
      if (timer) clearTimeout(timer);
      unfollow.forEach((stop) => stop?.());
      run.current = plan.current = () => {};
    };
  }, [follow, list, read, everyMs, atOnce]);

  // The timer starts or stops as the feed changes over. It starts a whole
  // everyMs away, so a short drop of the stream polls nothing.
  useEffect(() => plan.current(), [polled, slowMs]);

  return useCallback(() => run.current(), []);
}
