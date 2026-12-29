// Where to watch each match: ESPN's US channel names mapped to official broadcaster pages.
// Official pages only. A viewer can save their own http(s) link for one match.
import type { BoardMatch } from './types';

/** BoardMatch plus ESPN's US channel names (the field is added by the server). */
export type WhipMatch = BoardMatch & { broadcasts?: string[] };

export type ServiceId =
  | 'peacock' | 'usa' | 'nbc' | 'nbcsn' | 'universo' | 'telemundo'
  | 'paramount' | 'cbs' | 'cbssn' | 'golazo'
  | 'bein' | 'espn' | 'fox' | 'tnt' | 'vix' | 'apple'
  | 'custom';

/**
 * What the page shows when it opens:
 * - match: this match
 * - channel: one TV channel's live feed
 * - service: a landing page, where the viewer still has to choose the match
 */
export type LinkLevel = 'match' | 'channel' | 'service';

/** listed: ESPN names the channel. usually/maybe: our guess from the league. custom: the viewer's own link. */
export type Confidence = 'custom' | 'listed' | 'usually' | 'maybe';

export interface WatchLink {
  service: ServiceId;
  name: string; // "Peacock"
  channel: string; // ESPN's wording, or the service name for a league fallback
  url: string;
  level: LinkLevel;
  confidence: Confidence;
  owned: boolean; // false when the viewer has unticked this service
}

export interface WatchPrefs {
  off: ServiceId[]; // services the viewer does not have (default: none)
  custom: Record<string, string>; // match id -> the viewer's own link
}

export const DEFAULT_WATCH_PREFS: WatchPrefs = { off: [], custom: {} };

interface Service {
  name: string;
  match: RegExp; // ESPN channel names
  level: LinkLevel;
  url: string;
  leagueUrl?: Record<string, string>; // a closer landing page for some leagues
}

const EFL = 'https://www.paramountplus.com/shows/english-football-league/';

export const SERVICES: Record<Exclude<ServiceId, 'custom'>, Service> = {
  peacock: {
    name: 'Peacock',
    match: /^peacock\b/i,
    level: 'service',
    url: 'https://www.peacocktv.com/sports',
    leagueUrl: { 'eng.1': 'https://www.peacocktv.com/sports/premier-league' },
  },
  usa: { name: 'USA Network', match: /^usa( net(work)?)?$/i, level: 'channel', url: 'https://www.usanetwork.com/live?brand=usa' },
  nbc: { name: 'NBC', match: /^nbc$/i, level: 'channel', url: 'https://www.nbc.com/live?brand=nbc' },
  nbcsn: { name: 'NBCSN', match: /^(nbcsn|nbc sports( network)?)$/i, level: 'service', url: 'https://www.nbcsports.com/watch/schedule' },
  universo: { name: 'Universo', match: /^(nbc )?universo$/i, level: 'service', url: 'https://www.nbc.com/networks/nbc-universo' },
  telemundo: { name: 'Telemundo', match: /^telemundo\b/i, level: 'channel', url: 'https://www.nbc.com/live?brand=telemundo' },
  paramount: {
    name: 'Paramount+',
    match: /^paramount\s?(\+|plus)/i,
    level: 'service',
    url: 'https://www.paramountplus.com/collections/sports-hub/',
    leagueUrl: { 'eng.2': EFL, 'eng.3': EFL, 'eng.4': EFL },
  },
  cbs: { name: 'CBS', match: /^cbs$/i, level: 'channel', url: 'https://www.cbs.com/live-tv/stream/' },
  cbssn: { name: 'CBS Sports Network', match: /^(cbssn|cbs sports network)$/i, level: 'channel', url: 'https://www.cbssports.com/watch/cbs-sports-network' },
  golazo: { name: 'CBS Sports Golazo', match: /golazo/i, level: 'channel', url: 'https://www.cbssports.com/watch/soccer/video/cbs-sports-golazo-network' },
  bein: { name: 'beIN SPORTS', match: /^bein\b/i, level: 'service', url: 'https://connect.beinsports.com/' },
  espn: { name: 'ESPN', match: /^(espn|abc$)/i, level: 'service', url: 'https://www.espn.com/watch/' },
  fox: { name: 'FOX Sports', match: /^(fox\b|fs1$|fs2$)/i, level: 'service', url: 'https://www.foxsports.com/live' },
  tnt: { name: 'TNT Sports', match: /^(tnt|tbs|trutv)\b/i, level: 'service', url: 'https://www.tntdrama.com/watchtnt/east' },
  vix: { name: 'ViX', match: /^(vix|univision|tudn|unim[aá]s)\b/i, level: 'service', url: 'https://vix.com/' },
  apple: { name: 'Apple TV', match: /^(apple tv|mls season pass)/i, level: 'service', url: 'https://tv.apple.com/us/mls' },
};

/**
 * Only used when ESPN lists no channel. Paramount+'s own page says every Championship match, but
 * only "a select number" of League One and League Two matches, so those are 'maybe'.
 */
const LEAGUE_FALLBACK: Record<string, { service: Exclude<ServiceId, 'custom'>; confidence: 'usually' | 'maybe' }> = {
  'eng.2': { service: 'paramount', confidence: 'usually' },
  'eng.3': { service: 'paramount', confidence: 'maybe' },
  'eng.4': { service: 'paramount', confidence: 'maybe' },
  'por.1': { service: 'bein', confidence: 'usually' },
  'uefa.champions': { service: 'paramount', confidence: 'usually' },
  'uefa.europa': { service: 'paramount', confidence: 'usually' },
  'usa.1': { service: 'apple', confidence: 'usually' },
};

export function serviceName(id: ServiceId): string {
  return id === 'custom' ? 'your link' : SERVICES[id].name;
}

/** A clean http(s) URL, or null. Rejects javascript:, data:, file: and links with a password in them. */
export function safeUrl(input: string | null | undefined): string | null {
  const raw = (input ?? '').trim();
  if (!raw) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password || !u.hostname.includes('.')) return null;
    return u.href;
  } catch {
    return null;
  }
}

type LinkMatch = Pick<WhipMatch, 'id' | 'league' | 'broadcasts'>;

/** Every way we know to watch this match: the viewer's own link, then ESPN's channels in order. */
export function watchOptions(m: LinkMatch, prefs: WatchPrefs = DEFAULT_WATCH_PREFS): WatchLink[] {
  const out: WatchLink[] = [];
  const own = safeUrl(prefs.custom[m.id]);
  if (own) out.push({ service: 'custom', name: serviceName('custom'), channel: 'Your link', url: own, level: 'match', confidence: 'custom', owned: true });

  const add = (id: Exclude<ServiceId, 'custom'>, channel: string, confidence: Confidence) => {
    if (out.some((o) => o.service === id)) return;
    const s = SERVICES[id];
    out.push({ service: id, name: s.name, channel, url: s.leagueUrl?.[m.league] ?? s.url, level: s.level, confidence, owned: !prefs.off.includes(id) });
  };

  const listed = (m.broadcasts ?? []).map((c) => c.trim()).filter(Boolean);
  for (const channel of listed) {
    const id = (Object.keys(SERVICES) as Exclude<ServiceId, 'custom'>[]).find((k) => SERVICES[k].match.test(channel));
    if (id) add(id, channel, 'listed');
  }
  const fb = LEAGUE_FALLBACK[m.league];
  if (!listed.length && fb) add(fb.service, SERVICES[fb.service].name, fb.confidence);
  return out;
}

/** The best link: the first on a service the viewer has, else the first of any (owned: false), else null. */
export function watchFor(m: LinkMatch, prefs: WatchPrefs = DEFAULT_WATCH_PREFS): WatchLink | null {
  const all = watchOptions(m, prefs);
  return all.find((l) => l.owned) ?? all[0] ?? null;
}

/** Button text. A league guess never reads like a confirmed listing. */
export function watchLabel(l: WatchLink): string {
  if (l.confidence === 'custom') return 'Watch on your link';
  if (l.confidence === 'usually') return `Usually on ${l.name}`;
  if (l.confidence === 'maybe') return `May be on ${l.name}`;
  return `Watch on ${l.name}`;
}

export function watchTitle(l: WatchLink): string {
  const guess =
    l.confidence === 'usually' ? `ESPN lists no US channel for this match. This league is usually on ${l.name}. ` :
    l.confidence === 'maybe' ? `ESPN lists no US channel for this match. ${l.name} shows only some matches from this league. ` : '';
  const choose = l.level === 'service' ? 'Opens the service page, where you choose the match. ' : '';
  return `${guess}${choose}Needs your own subscription or TV login.`.trim();
}
