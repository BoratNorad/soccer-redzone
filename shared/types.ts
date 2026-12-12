// Types shared by the server and the browser.

export type MatchState = 'pre' | 'in' | 'post';

export interface TeamSide {
  id: string;
  name: string; // ESPN displayName
  short: string; // ESPN shortDisplayName
  abbr: string;
  logo?: string;
  score: number;
}

export interface Probs {
  home: number; // 0..1, "Yes" price of the home-win market
  draw: number;
  away: number;
}

export interface ProbPoint {
  t: number; // epoch ms
  minute: number | null; // match minute at the time (null before kickoff)
  home: number;
  draw: number;
  away: number;
}

export interface MarketInfo {
  gameId: string;
  slug: string; // base event slug
  title: string;
  volume24h: number; // summed over every event in the game group
  probs: Probs | null;
  url: string;
  updatedAt: number;
}

export interface StreamRef {
  id: string;
  url: string;
  label?: string;
  delaySec: number;
}

export interface MatchCore {
  id: string; // ESPN event id
  league: string; // ESPN league slug, e.g. eng.1
  leagueName: string;
  kickoff: string; // ISO
  state: MatchState;
  clock: string; // "63'", "HT", "FT"
  minute: number; // integer minute (0 if pre)
  period: number;
  statusDetail: string;
  home: TeamSide;
  away: TeamSide;
}

export interface BoardMatch extends MatchCore {
  market: MarketInfo | null;
  volumeRank: number | null; // 1 = biggest 24h volume among matches with a market
  spark: ProbPoint[]; // downsampled home-win history
  hot: boolean; // >10pt swing within 5 minutes
  swing5m: number; // largest swing (points) in the last 5 minutes
  streams: StreamRef[];
  delaySec: number; // delay of the primary stream (RedZone waits this long before cutting)
  lastEvent?: string; // short text of latest key event
}

export type TriggerKind =
  | 'goal'
  | 'penalty'
  | 'var'
  | 'red_card'
  | 'swing'
  | 'chance'
  | 'late_close';

export interface Trigger {
  id: string;
  matchId: string;
  kind: TriggerKind;
  at: number; // when our server detected it (epoch ms)
  minute: number | null;
  label: string; // "GOAL — Saka 63'"
}

export type TimelineKind =
  | 'goal'
  | 'own_goal'
  | 'penalty_goal'
  | 'penalty_miss'
  | 'yellow'
  | 'red'
  | 'sub'
  | 'var'
  | 'penalty_awarded'
  | 'period'
  | 'other';

export interface TimelineEvent {
  id: string;
  kind: TimelineKind;
  minute: number | null;
  clock: string;
  teamId?: string;
  text: string;
  short?: string;
}

export interface CommentaryItem {
  seq: number;
  clock: string;
  text: string;
  type?: string;
}

export interface StatRow {
  key: string;
  label: string;
  home: string;
  away: string;
}

export interface LineupPlayer {
  name: string;
  jersey?: string;
  position?: string;
  starter: boolean;
  subbedIn?: boolean;
  subbedOut?: boolean;
}

export interface Lineup {
  teamId: string;
  teamName: string;
  formation?: string;
  players: LineupPlayer[];
}

export interface MatchDetail {
  id: string;
  timeline: TimelineEvent[];
  commentary: CommentaryItem[];
  stats: StatRow[];
  lineups: Lineup[];
  history: ProbPoint[];
  updatedAt: number;
}

export interface FeedHealth {
  name: string;
  lastOk: number | null;
  lastError: string | null;
  stale: boolean;
  backoffUntil: number | null;
}

export interface BoardPayload {
  now: number;
  sim: boolean;
  matches: BoardMatch[];
  feeds: FeedHealth[];
}

export interface UnmatchedEntry {
  source: 'polymarket' | 'espn';
  key: string;
  title: string;
  home: string;
  away: string;
  kickoff: string;
  league: string;
  reason: string;
  normalized: { home: string; away: string };
  seenAt: number;
}
