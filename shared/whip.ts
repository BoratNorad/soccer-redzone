// Whip-around director: decides which match the viewer's player window should be on.
// Pure functions. The caller steps it about once a second and passes the clock in.
//
// The core idea is delay-based foresight. An event our data saw at T shows up on the viewer's
// screen at T + delay, because broadcasters' streams run behind live. So we can already know
// about a goal the viewer has not seen, and cut there BEFORE it happens on their screen.
// Nothing here predicts goals from corners or shots: on recorded matches those came before a
// goal no more often than before a random moment, so they never cause a cut.
import { TRIGGER_WEIGHTS, rankMultiplier } from './moments';
import type { Trigger, TriggerKind } from './types';
import { DEFAULT_WATCH_PREFS, ServiceId, WatchLink, WatchPrefs, WhipMatch, watchOptions } from './watch';

export type WhipScope = 'all' | 'top10' | 'services';

export interface WhipSettings extends WatchPrefs {
  scope: WhipScope; // all: any linked match. services/top10: only services the viewer has.
  includeMaybe: boolean; // matches that are only "may be on" a service
  leadSec: number; // be on the match this long before the event shows
  pageLoadSec: number; // allowance for the player page to load
  delays: Partial<Record<ServiceId, number>>; // how far each service's stream is behind our data; 0/absent = not calibrated
}

export const DEFAULT_WHIP_SETTINGS: WhipSettings = {
  ...DEFAULT_WATCH_PREFS,
  scope: 'services',
  includeMaybe: false,
  leadSec: 10,
  pageLoadSec: 6,
  delays: {},
};

const SEC = 1000;
export const MAX_DELAY_SEC = 180;
/** Timing rules, in ms. */
export const WHIP = {
  minDwell: 15 * SEC, // no event may move us sooner than this
  minDwellSoft: 30 * SEC, // market swings and quiet-time moves
  manualDwell: 45 * SEC, // after the viewer picks a match
  minAhead: 2 * SEC, // less notice than this is not "ahead"
  skipFor: 120 * SEC,
  endedGrace: 5 * SEC,
  calibrateWindow: 180 * SEC,
  pressureWindow: 90 * SEC,
};

type CutKind = 'goal' | 'penalty' | 'var' | 'red_card' | 'swing';
/** late: how long after it shows a cut is still worth it. linger: how long to stay afterwards, for the replay. */
const RULES: Record<CutKind, { late: number; linger: number; limit?: number }> = {
  goal: { late: 45 * SEC, linger: 25 * SEC },
  red_card: { late: 30 * SEC, linger: 15 * SEC },
  swing: { late: 20 * SEC, linger: 10 * SEC },
  // Really "about to happen": go at once and stay until settled, but never longer than `limit`.
  penalty: { late: 45 * SEC, linger: 20 * SEC, limit: 150 * SEC },
  var: { late: 45 * SEC, linger: 15 * SEC, limit: 120 * SEC },
};
const isCutKind = (k: TriggerKind): k is CutKind => k in RULES;

/** ahead: before it shows. live: a penalty or check still under way. late: expect the replay. */
export type CutTiming = 'ahead' | 'live' | 'late';

export interface WhipPick {
  seq: number; // goes up on every switch; the player window follows it
  matchId: string;
  link: WatchLink;
  since: number;
  why: 'event' | 'quiet' | 'manual' | 'next';
  sameUrl: boolean; // same page as the previous pick, so the window cannot show the change
}

export interface WhipLogEntry {
  seq: number;
  at: number;
  matchId: string;
  match: string; // "Hull City v Leeds United"
  text: string;
  timing: CutTiming | null;
  triggerId?: string;
  revealAt: number; // until then the reason must stay hidden
}

interface ScoreSnap {
  at: number;
  home: number;
  away: number;
}

export interface WhipState {
  on: boolean;
  seq: number;
  pick: WhipPick | null;
  pinned: boolean;
  handled: string[]; // trigger ids already dealt with, so we never bounce back for them
  skipped: Record<string, number>; // match id -> when the viewer skipped it
  endedAt: number | null; // when the current match finished
  scores: Record<string, ScoreSnap[]>; // recent score changes, for the spoiler-safe score
  log: WhipLogEntry[];
}

export interface WhipInput {
  matches: WhipMatch[];
  triggers: Trigger[];
  settings: WhipSettings;
}

export const initialWhip: WhipState = { on: false, seq: 0, pick: null, pinned: false, handled: [], skipped: {}, endedAt: null, scores: {}, log: [] };

// ---------------------------------------------------------------- links and delays

export function delayMs(settings: WhipSettings, service: ServiceId): number {
  const d = settings.delays[service];
  return typeof d === 'number' && Number.isFinite(d) ? Math.max(0, Math.min(MAX_DELAY_SEC, d)) * SEC : 0;
}

export const isCalibrated = (settings: WhipSettings, service: ServiceId) => delayMs(settings, service) > 0;

/** The link whip-around would use on its own, or null if this match is not one it may choose. */
export function autoLink(m: WhipMatch, s: WhipSettings): WatchLink | null {
  const links = watchOptions(m, s).filter((l) => s.includeMaybe || l.confidence !== 'maybe');
  return links.find((l) => l.owned) ?? (s.scope === 'all' ? links[0] ?? null : null);
}

const rankOf = (m: WhipMatch) => m.volumeRank ?? 9999;
export const matchName = (m: WhipMatch) => `${m.home.short} v ${m.away.short}`;

/** Matches whip-around may choose by itself, with their links. */
function pool(input: WhipInput): { m: WhipMatch; link: WatchLink }[] {
  const all = input.matches
    .filter((m) => m.state !== 'pre')
    .map((m) => ({ m, link: autoLink(m, input.settings) }))
    .filter((x): x is { m: WhipMatch; link: WatchLink } => !!x.link);
  if (input.settings.scope !== 'top10') return all;
  const ranks = all.filter((x) => x.m.state === 'in' && x.m.volumeRank != null).map((x) => rankOf(x.m)).sort((a, b) => a - b);
  const cutoff = ranks[Math.min(9, ranks.length - 1)] ?? 0;
  return all.filter((x) => rankOf(x.m) <= cutoff);
}

// ---------------------------------------------------------------- triggers

const isVarResult = (t: Trigger) => t.kind === 'var' && /ruled out|overturned|no goal/i.test(t.label);
const isOpen = (t: Trigger) => t.kind === 'penalty' || (t.kind === 'var' && !isVarResult(t));

/** When our data first showed a penalty or VAR check was over, or null while it looks open. */
function resolvedAt(t: Trigger, triggers: Trigger[], snaps: ScoreSnap[] | undefined): number | null {
  const times = triggers
    .filter((x) => x.matchId === t.matchId && x.at > t.at && (['goal', 'red_card', 'chance'].includes(x.kind) || isVarResult(x) || (t.kind === 'var' && x.kind === 'penalty')))
    .map((x) => x.at);
  // A goal taken off the board settles it too.
  (snaps ?? []).forEach((s, i) => {
    const prev = snaps![i - 1];
    if (prev && s.at > t.at && s.home + s.away < prev.home + prev.away) times.push(s.at);
  });
  return times.length ? Math.min(...times) : null;
}

interface Plan {
  t: Trigger;
  kind: CutKind;
  visibleAt: number; // when it shows on the viewer's screen
  cutAt: number;
  expiresAt: number; // no longer worth cutting to
  settledAt: number | null; // when it is over on the viewer's screen (null = still open)
}

export function planCut(t: Trigger, input: WhipInput, service: ServiceId, snaps?: ScoreSnap[]): Plan | null {
  if (!isCutKind(t.kind)) return null; // chance and late_close never cut
  const delay = delayMs(input.settings, service);
  const visibleAt = t.at + delay;
  const rule = RULES[t.kind];
  if (isOpen(t)) {
    const over = resolvedAt(t, input.triggers, snaps);
    const settledAt = over == null ? null : over + delay;
    return { t, kind: t.kind, visibleAt, cutAt: t.at, expiresAt: Math.min(visibleAt + rule.late, settledAt ?? Infinity), settledAt };
  }
  const lead = (input.settings.leadSec + input.settings.pageLoadSec) * SEC;
  return { t, kind: t.kind, visibleAt, cutAt: Math.max(t.at, visibleAt - lead), expiresAt: visibleAt + rule.late, settledAt: visibleAt };
}

function timingOf(p: Plan, input: WhipInput, now: number): CutTiming {
  if (now + input.settings.pageLoadSec * SEC + WHIP.minAhead <= p.visibleAt) return 'ahead';
  return isOpen(p.t) ? 'live' : 'late';
}

/** Until when the current match should be kept for something in it, and for what. */
function holdFor(s: WhipState, input: WhipInput, now: number): { until: number; plan: Plan } | null {
  if (!s.pick) return null;
  const { matchId, link, since } = s.pick;
  const arrived = since + input.settings.pageLoadSec * SEC;
  let best: { until: number; plan: Plan } | null = null;
  for (const t of input.triggers) {
    if (t.matchId !== matchId || t.at > now) continue;
    const plan = planCut(t, input, link.service, s.scores[matchId]);
    if (!plan || plan.expiresAt < since) continue; // over before we got here
    const rule = RULES[plan.kind];
    const limit = plan.visibleAt + (rule.limit ?? 0);
    const until = plan.settledAt == null ? limit : Math.min(Math.max(plan.settledAt, arrived), rule.limit ? limit : Infinity) + rule.linger;
    if (until > now && (!best || until > best.until)) best = { until, plan };
  }
  return best;
}

interface Candidate extends Plan {
  m: WhipMatch;
  link: WatchLink;
  timing: CutTiming;
  score: number;
}

function candidates(s: WhipState, input: WhipInput, now: number): Candidate[] {
  const ranked = input.matches.filter((m) => m.volumeRank != null).length;
  const out: Candidate[] = [];
  for (const { m, link } of pool(input)) {
    if (m.id === s.pick?.matchId) continue;
    for (const t of input.triggers) {
      if (t.matchId !== m.id || t.at > now || s.handled.includes(t.id)) continue;
      if (m.state !== 'in' && t.kind !== 'goal') continue; // a last-minute goal may still be coming on a delayed stream
      const skippedAt = s.skipped[m.id];
      if (skippedAt != null && t.at <= skippedAt) continue;
      const p = planCut(t, input, link.service, s.scores[m.id]);
      if (!p || p.expiresAt < now) continue;
      const timing = timingOf(p, input, now);
      out.push({ ...p, m, link, timing, score: TRIGGER_WEIGHTS[t.kind] * rankMultiplier(m.volumeRank, ranked) * (timing === 'late' ? 0.6 : 1) });
    }
  }
  return out.sort((a, b) => b.score - a.score || a.visibleAt - b.visibleAt);
}

const atHalfTime = (m: WhipMatch) => /^(HT|half)/i.test(m.clock);

/** Best match to sit on while nothing is happening: in play before half-time, then by volume. */
function quietPick(s: WhipState, input: WhipInput, now: number): { m: WhipMatch; link: WatchLink } | null {
  return (
    pool(input)
      .filter((x) => x.m.state === 'in' && x.m.id !== s.pick?.matchId && !(now - (s.skipped[x.m.id] ?? -Infinity) < WHIP.skipFor))
      .sort((a, b) => Number(atHalfTime(a.m)) - Number(atHalfTime(b.m)) || rankOf(a.m) - rankOf(b.m) || a.m.id.localeCompare(b.m.id))[0] ?? null
  );
}

// ---------------------------------------------------------------- moving

function moveTo(s: WhipState, m: WhipMatch, link: WatchLink, why: WhipPick['why'], text: string, now: number, c?: Candidate): WhipState {
  const seq = s.seq + 1;
  return {
    ...s,
    seq,
    pinned: false,
    endedAt: null,
    pick: { seq, matchId: m.id, link, since: now, why, sameUrl: s.pick?.link.url === link.url },
    log: [
      { seq, at: now, matchId: m.id, match: matchName(m), text, timing: c?.timing ?? null, triggerId: c?.t.id, revealAt: c?.visibleAt ?? now },
      ...s.log,
    ].slice(0, 12),
  };
}

const cutTo = (s: WhipState, c: Candidate, why: WhipPick['why'], now: number) => moveTo(s, c.m, c.link, why, c.t.label, now, c);

/** Remember score changes, so a viewer behind live can be shown the score they have actually seen. */
export function recordScores(s: WhipState, matches: WhipMatch[], now: number): WhipState {
  let scores = s.scores;
  for (const m of matches) {
    const snaps = scores[m.id] ?? [];
    const last = snaps[snaps.length - 1];
    if (last && last.home === m.home.score && last.away === m.away.score) continue;
    if (scores === s.scores) scores = { ...scores };
    scores[m.id] = [...snaps, { at: now, home: m.home.score, away: m.away.score }].slice(-8);
  }
  return scores === s.scores ? s : { ...s, scores };
}

/** One tick of the director. */
export function stepWhip(state: WhipState, input: WhipInput, now: number): WhipState {
  let s = recordScores(state, input.matches, now);
  if (!s.on) return s;

  const cur = s.pick ? input.matches.find((m) => m.id === s.pick!.matchId) : undefined;
  if (cur && s.pick) {
    // Anything in this match is dealt with by being here.
    const { service } = s.pick.link;
    const seen = input.triggers.filter((t) => {
      if (t.matchId !== cur.id || s.handled.includes(t.id)) return false;
      const p = planCut(t, input, service, s.scores[cur.id]);
      return !!p && p.cutAt <= now;
    });
    if (seen.length) s = { ...s, handled: [...s.handled, ...seen.map((t) => t.id)].slice(-300) };
    if (cur.state === 'post' && s.endedAt == null) s = { ...s, endedAt: now };
    if (cur.state !== 'post' && s.endedAt != null) s = { ...s, endedAt: null };
    if (s.pinned) return s;
  }

  const hold = cur ? holdFor(s, input, now) : null;
  const dwell = cur && s.pick ? now - s.pick.since : Infinity;
  const manual = s.pick?.why === 'manual';

  const due = candidates(s, input, now).filter((c) => c.cutAt <= now);
  for (const c of due) {
    if (dwell < (manual ? WHIP.manualDwell : c.kind === 'swing' ? WHIP.minDwellSoft : WHIP.minDwell)) continue;
    // Goals, penalties and VAR checks are seen through. Only a goal the viewer can still catch
    // live may cut short a red card or a market move.
    if (hold && !(c.kind === 'goal' && c.timing === 'ahead' && (hold.plan.kind === 'red_card' || hold.plan.kind === 'swing'))) continue;
    return cutTo(s, c, 'event', now);
  }

  if (hold) return s;
  const over = !cur || (s.endedAt != null && s.pick != null && now >= s.endedAt + delayMs(input.settings, s.pick.link.service) + WHIP.endedGrace);
  const quiet = quietPick(s, input, now);
  if (!quiet) return !cur && s.pick ? { ...s, pick: null } : s;
  if (over) return moveTo(s, quiet.m, quiet.link, 'quiet', cur ? 'last match finished' : 'biggest match in play', now);
  // Only a changed setting moves us here, not a small shift in the volume ranking.
  if (!manual && !autoLink(cur!, input.settings)) return moveTo(s, quiet.m, quiet.link, 'quiet', 'last match is outside your choices', now);
  const idle = cur!.state === 'pre' || (atHalfTime(cur!) && !atHalfTime(quiet.m));
  if (idle && dwell >= (manual ? WHIP.manualDwell : WHIP.minDwellSoft)) {
    return moveTo(s, quiet.m, quiet.link, 'quiet', cur!.state === 'pre' ? 'last match has not started' : 'half-time in the last match', now);
  }
  return s;
}

/** Turn it on and choose the first match straight away. */
export function startWhip(state: WhipState, input: WhipInput, now: number): WhipState {
  return stepWhip({ ...initialWhip, scores: state.scores, seq: state.seq, on: true }, input, now);
}

export const stopWhip = (s: WhipState): WhipState => ({ ...initialWhip, scores: s.scores, seq: s.seq });

/** The viewer chose a match. */
export function pickMatch(s: WhipState, m: WhipMatch, link: WatchLink, now: number): WhipState {
  return moveTo(s, m, link, 'manual', 'you picked it', now);
}

export const togglePin = (s: WhipState): WhipState => ({ ...s, pinned: s.pick ? !s.pinned : false });

/** Leave the current match now, for the best event elsewhere or the next match by volume. */
export function nextMatch(state: WhipState, input: WhipInput, now: number): WhipState {
  let s: WhipState = { ...state, pinned: false, skipped: state.pick ? { ...state.skipped, [state.pick.matchId]: now } : state.skipped };
  const c = candidates(s, input, now).find((x) => x.cutAt <= now);
  if (c) return cutTo(s, c, 'next', now);
  let q = quietPick(s, input, now);
  if (!q && s.pick) {
    s = { ...s, skipped: { [s.pick.matchId]: now } }; // been round them all: start again
    q = quietPick(s, input, now);
  }
  return q ? moveTo(s, q.m, q.link, 'next', 'you pressed Next', now) : s;
}

// ---------------------------------------------------------------- spoilers

/** Which link's delay applies to this match: the one on screen, else the one we would use. */
export function linkInUse(m: WhipMatch, settings: WhipSettings, s?: WhipState): WatchLink | null {
  if (s?.pick?.matchId === m.id) return s.pick.link;
  return autoLink(m, settings) ?? watchOptions(m, settings)[0] ?? null;
}

/** Events our data has but the viewer's stream has not shown yet. Do not display these. */
export function hiddenTriggers(m: WhipMatch, triggers: Trigger[], settings: WhipSettings, now: number, s?: WhipState): Trigger[] {
  const link = linkInUse(m, settings, s);
  const delay = link ? delayMs(settings, link.service) : 0;
  if (!delay) return [];
  return triggers.filter((t) => t.matchId === m.id && t.kind !== 'late_close' && t.at + delay > now);
}

/** The score on the viewer's screen, or null when showing any score could spoil something. */
export function visibleScore(m: WhipMatch, triggers: Trigger[], settings: WhipSettings, now: number, s: WhipState): { home: number; away: number } | null {
  const link = linkInUse(m, settings, s);
  const delay = link ? delayMs(settings, link.service) : 0;
  const live = { home: m.home.score, away: m.away.score };
  if (!delay) return live;
  const snaps = s.scores[m.id] ?? [];
  const seen = [...snaps].reverse().find((x) => x.at <= now - delay);
  if (seen) return { home: seen.home, away: seen.away };
  // We were not watching long enough ago to know the older score.
  if (hiddenTriggers(m, triggers, settings, now, s).some((t) => t.kind === 'goal' || t.kind === 'var')) return null;
  return snaps[0] ? { home: snaps[0].home, away: snaps[0].away } : live;
}

// ---------------------------------------------------------------- words

export interface WhipStatus {
  tone: 'coming' | 'event' | 'late' | 'quiet';
  headline: string;
  detail: string;
}

/** What to say about the match on screen. Never names an event before the viewer's stream shows it. */
export function describe(s: WhipState, input: WhipInput, now: number): WhipStatus {
  const m = s.pick ? input.matches.find((x) => x.id === s.pick!.matchId) : undefined;
  if (!s.pick || !m) return { tone: 'quiet', headline: 'Waiting for a live match', detail: 'It will start as soon as a match you can watch is in play.' };
  const { service, name } = s.pick.link;

  const coming = hiddenTriggers(m, input.triggers, input.settings, now, s).filter((t) => isCutKind(t.kind));
  if (coming.length) {
    const delay = delayMs(input.settings, service);
    const inSec = Math.ceil(Math.min(delay, Math.min(...coming.map((t) => t.at)) + delay - now) / SEC);
    return { tone: 'coming', headline: "Something's coming", detail: `Stay here: it should show on ${name} in about ${inSec}s.` };
  }

  const hold = holdFor(s, input, now);
  if (hold) {
    const { t, visibleAt, settledAt, kind } = hold.plan;
    if (isOpen(t) && (settledAt == null || now < settledAt)) {
      return { tone: 'event', headline: t.label, detail: kind === 'penalty' ? 'Holding here until it is taken.' : 'Holding here for the decision.' };
    }
    const cut = s.log.find((l) => l.seq === s.pick!.seq);
    if (cut?.triggerId === t.id && cut.timing === 'late') {
      return {
        tone: 'late',
        headline: t.label,
        detail: isCalibrated(input.settings, service)
          ? 'Late cut: your stream may have shown this already. Look for the replay.'
          : `Late cut, because the ${name} delay is not set. Look for the replay.`,
      };
    }
    if (kind === 'swing') return { tone: 'event', headline: t.label, detail: 'The betting odds moved sharply. The cause may not be in the match data yet.' };
    if (isOpen(t)) return { tone: 'event', headline: t.label, detail: 'Decided. Staying for the replay.' };
    return { tone: 'event', headline: t.label, detail: now - visibleAt > 5 * SEC ? 'Staying for the replay.' : 'Happening now.' };
  }

  if (s.endedAt != null) return { tone: 'quiet', headline: 'Finished', detail: 'Moving on in a moment.' };
  return { tone: 'quiet', headline: atHalfTime(m) ? 'Half-time' : 'Quiet spell', detail: 'Moves when something happens elsewhere.' };
}

/** What the viewer has to do by hand, because these pages open on a service rather than a match. */
export function selectNote(pick: WhipPick, m: WhipMatch): string | null {
  const { link } = pick;
  const who = matchName(m);
  if (pick.sameUrl && link.level !== 'match') return `${link.name} was already open, so the window did not change by itself. Select ${who} there.`;
  if (link.level === 'service') return `${link.name} opens on its own page, not on the match. Select ${who} there.`;
  if (link.level === 'channel') return `This is the ${link.name} live channel. It should be showing ${who}.`;
  return null;
}

/** A log line's reason, hidden until the viewer's stream has shown the event. */
export function logReason(e: WhipLogEntry, triggers: Trigger[], now: number): string {
  if (e.timing === null) return e.text;
  if (now < e.revealAt) return "Something's coming";
  const label = triggers.find((t) => t.id === e.triggerId)?.label ?? e.text; // the scorer's name can arrive later
  const ahead = Math.round((e.revealAt - e.at) / SEC);
  return e.timing === 'ahead' ? `${label} (switched ${ahead}s before it showed)` : e.timing === 'late' ? `${label} (late cut, for the replay)` : label;
}

/** Seconds until the next planned cut elsewhere, without saying where or what. */
export function nextCutIn(s: WhipState, input: WhipInput, now: number): number | null {
  if (!s.on || s.pinned) return null;
  const planned = candidates(s, input, now).filter((c) => c.cutAt > now).map((c) => c.cutAt);
  return planned.length ? Math.ceil((Math.min(...planned) - now) / SEC) : null;
}

/** Matches with a recent shot on target or similar that the viewer has already seen. A hint, not a forecast. */
export function pressure(input: WhipInput, now: number): WhipMatch[] {
  return pool(input)
    .filter(({ m, link }) => m.state === 'in' && input.triggers.some((t) => {
      const age = now - t.at - delayMs(input.settings, link.service);
      return t.matchId === m.id && t.kind === 'chance' && age >= 0 && age <= WHIP.pressureWindow;
    }))
    .map((x) => x.m);
}

// ---------------------------------------------------------------- calibration

export type Calibration = { ok: true; delaySec: number; label: string } | { ok: false };

/** "I just saw it": the delay is the time since our data first showed the latest goal in this match. */
export function calibrate(triggers: Trigger[], matchId: string, now: number): Calibration {
  const goal = triggers
    .filter((t) => t.matchId === matchId && t.kind === 'goal' && t.at <= now && now - t.at <= WHIP.calibrateWindow)
    .sort((a, b) => b.at - a.at)[0];
  return goal ? { ok: true, delaySec: Math.max(1, Math.round((now - goal.at) / SEC)), label: goal.label } : { ok: false };
}
