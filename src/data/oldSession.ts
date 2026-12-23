// Whether an idle session is old. AgentBus removes no idle session by itself
// (his decision, 2026-12-23), so the Sessions list marks the old ones.

// A session with no activity for this many days is old.
export const OLD_AFTER_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

// What the mark of an old session says, by its last activity; null while it
// is not old, or when its last activity is not known. The caller leaves out a
// session with a turn running or waiting.
export function oldWord(last: string | undefined, now: number): string | null {
  const days = Math.floor((now - Date.parse(last ?? '')) / DAY_MS);
  return days >= OLD_AFTER_DAYS ? `Old: no activity for ${days} days` : null;
}
