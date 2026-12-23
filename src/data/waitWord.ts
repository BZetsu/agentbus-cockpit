import { formatWhen } from '../utils/format';

// What the record says of a turn that has not started: an ApiTurn through
// waitOf, or a Turn or a pending row as it is.
export interface TurnWait {
  state: string;
  // No runner takes the turn before this time (the API's not_before). Absent
  // when it may start at once, and from a service that does not send it.
  notBefore?: string;
  // AgentBus queued it to go on with a turn whose vendor could not be
  // reached (origin kind retry).
  retry?: boolean;
  startedSeq?: number;
  error?: string;
}

export function waitOf(t: {
  state: string;
  not_before?: string;
  origin?: { kind: string };
  started_seq?: number;
  error?: string;
}): TurnWait {
  return { state: t.state, notBefore: t.not_before, retry: t.origin?.kind === 'retry', startedSeq: t.started_seq, error: t.error };
}

// The one wording of a turn that waits for a time, or no longer has to run,
// for every screen. Undefined for any other turn: the screen's own words
// stand.
//   queued, its start time ahead   "retrying at 10:09" for an automatic
//                                  continue, else "starts at 10:09"
//   a continue that was dropped    the reason the service gives
// now is on the events' clock (useNow): the start time is the service's.
export function waitWord(t: TurnWait, now: number): string | undefined {
  if (t.state === 'submitted') {
    const at = t.notBefore ? Date.parse(t.notBefore) : NaN;
    return at > now ? `${t.retry ? 'retrying' : 'starts'} at ${formatWhen(t.notBefore, now)}` : undefined;
  }
  if (t.state === 'canceled' && t.retry && !t.startedSeq) return t.error || undefined;
  return undefined;
}
