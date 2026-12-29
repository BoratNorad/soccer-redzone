// Which fixtures belong on the board, and which ESPN "days" have to be fetched to see them.
import type { MatchCore } from '../shared/types';

const HOUR = 3600_000;
/** Upcoming fixtures: kickoff within the next 27h. */
export const UPCOMING_MS = 27 * HOUR;
/** Finished fixtures: ended within ~12h, i.e. kicked off within 14h (ESPN gives no end time). */
export const FINISHED_MS = 14 * HOUR;
/** A match still "in progress" this long after kickoff is a feed that was never closed. */
export const ZOMBIE_MS = 8 * HOUR;

/** ESPN's `dates=YYYYMMDD` is a US Eastern calendar day (verified: 00:00-24:00 ET). */
const easternDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
export function espnDay(t: number): string {
  return easternDay.format(t).replace(/-/g, '');
}

/** Every ESPN day that can hold a fixture of the board window, oldest first. */
export function boardDays(now: number): string[] {
  const days = new Set<string>();
  for (let t = now - FINISHED_MS; t < now + UPCOMING_MS; t += 6 * HOUR) days.add(espnDay(t));
  days.add(espnDay(now + UPCOMING_MS));
  return [...days];
}

export function inWindow(c: Pick<MatchCore, 'state' | 'kickoff'>, now: number): boolean {
  const k = Date.parse(c.kickoff);
  if (!Number.isFinite(k)) return c.state === 'in';
  if (c.state === 'in') return now - k < ZOMBIE_MS;
  // "pre" long after kickoff is a delayed start; keep it for the same time as a finished match.
  return k > now - FINISHED_MS && k <= now + UPCOMING_MS;
}

/** Does this fixture need the fast scoreboard poll (live, about to start, or overdue)? */
export function needsFastPoll(c: Pick<MatchCore, 'state' | 'kickoff'>, now: number): boolean {
  const k = Date.parse(c.kickoff);
  if (c.state === 'in') return now - k < ZOMBIE_MS;
  return c.state === 'pre' && k - now < 15 * 60_000 && now - k < 5 * HOUR;
}
