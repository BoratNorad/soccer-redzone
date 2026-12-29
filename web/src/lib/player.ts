// The player window and the whip-around session.
//
// A web page may only open a window from a click, and cannot control what is inside another
// site's page. So one click opens ONE named window, and later switches only change its address.
// Phones get plain tapped links instead, so the broadcaster's app can open.
// Nothing here needs an account or stores a login: the viewer signs in on the broadcaster's site.
import { useSyncExternalStore } from 'react';
import type { Trigger } from '../../../shared/types';
import { ServiceId, WatchLink, WhipMatch, safeUrl } from '../../../shared/watch';
import {
  DEFAULT_WHIP_SETTINGS, MAX_DELAY_SEC, WhipInput, WhipSettings, WhipState, calibrate, hiddenTriggers, initialWhip,
  nextMatch, pickMatch, recordScores, startWhip, stepWhip, stopWhip, togglePin, visibleScore,
} from '../../../shared/whip';

// ---------------------------------------------------------------- the window

export const PLAYER_NAME = 'srz-player';
const FEATURES = 'popup,width=1280,height=760';

export interface PlayerWin {
  closed: boolean;
  location: { href: string };
  focus?: () => void;
}

export interface PlayerEnv {
  phone: boolean;
  open: (url: string, name: string, features: string) => PlayerWin | null;
  follow: (url: string) => void; // tap a plain link
}

export type OpenResult = 'opened' | 'focused' | 'blocked' | 'phone';
/** lost: the window was closed, or the site cut its connection to this page. */
export type PlayerStatus = 'none' | 'open' | 'lost';

export function createPlayer(env: PlayerEnv) {
  let win: PlayerWin | null = null;
  let url: string | null = null;
  const status = (): PlayerStatus => (!win ? 'none' : win.closed ? 'lost' : 'open');
  return {
    phone: env.phone,
    status,
    /** Call only from a click. */
    open(next: string): OpenResult {
      if (env.phone) {
        env.follow(next);
        return 'phone';
      }
      if (win && !win.closed && url === next) {
        win.focus?.(); // reloading would throw away the match they already chose there
        return 'focused';
      }
      const w = env.open(next, PLAYER_NAME, FEATURES);
      if (!w) return 'blocked';
      win = w;
      url = next;
      w.focus?.();
      return 'opened';
    },
    /** Point the window already open at another page. Works without a click. */
    navigate(next: string): boolean {
      if (!win || win.closed) return false;
      if (next === url) return true;
      try {
        win.location.href = next;
        url = next;
        return true;
      } catch {
        return false;
      }
    },
  };
}
export type Player = ReturnType<typeof createPlayer>;

export function isPhone(ua: string, touchPoints = 0): boolean {
  return /Android|iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && touchPoints > 1); // iPadOS says it is a Mac
}

// ---------------------------------------------------------------- saved settings

const KEY = 'srz.whip';
type Store = Pick<Storage, 'getItem' | 'setItem'>;

const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);

export function loadSettings(store: Store | null): WhipSettings {
  const d = DEFAULT_WHIP_SETTINGS;
  try {
    const raw = JSON.parse(store?.getItem(KEY) ?? 'null') as Partial<WhipSettings> | null;
    if (!raw || typeof raw !== 'object') return d;
    const custom: Record<string, string> = {};
    for (const [id, u] of Object.entries(raw.custom ?? {})) {
      const ok = safeUrl(u);
      if (ok) custom[id] = ok;
    }
    const delays: WhipSettings['delays'] = {};
    for (const [id, sec] of Object.entries(raw.delays ?? {})) delays[id as ServiceId] = num(sec, 0, MAX_DELAY_SEC, 0);
    return {
      scope: raw.scope === 'all' || raw.scope === 'top10' ? raw.scope : 'services',
      includeMaybe: raw.includeMaybe === true,
      leadSec: num(raw.leadSec, 0, 60, d.leadSec),
      pageLoadSec: num(raw.pageLoadSec, 0, 30, d.pageLoadSec),
      off: Array.isArray(raw.off) ? raw.off : [],
      custom,
      delays,
    };
  } catch {
    return d;
  }
}

// ---------------------------------------------------------------- the session

export interface WhipSnapshot {
  whip: WhipState;
  settings: WhipSettings;
  now: number; // server time of the last tick
  player: PlayerStatus;
  phone: boolean;
  message: string | null;
}

const NO_GOAL =
  'Our data shows no goal in this match in the last 3 minutes, so nothing was set. If you just saw one, your stream is ahead of our data and whip-around cannot be early here.';
export const BLOCKED = 'Your browser blocked the player window. Allow pop-ups for this site, then try again.';

export function createWhip(player: Player, store: Store | null) {
  let snap: WhipSnapshot = { whip: initialWhip, settings: loadSettings(store), now: 0, player: 'none', phone: player.phone, message: null };
  let feed: { matches: WhipMatch[]; triggers: Trigger[]; now: () => number } = { matches: [], triggers: [], now: () => Date.now() };
  const listeners = new Set<() => void>();

  const input = (): WhipInput => ({ matches: feed.matches, triggers: feed.triggers, settings: snap.settings });
  const set = (patch: Partial<WhipSnapshot>) => {
    snap = { ...snap, now: feed.now(), player: player.status(), ...patch };
    listeners.forEach((l) => l());
  };
  /** Take a new state and, if it switched match, move the window. */
  const apply = (whip: WhipState, patch: Partial<WhipSnapshot> = {}) => {
    if (whip.pick && whip.pick.seq !== snap.whip.pick?.seq) player.navigate(whip.pick.link.url);
    set({ whip, ...patch });
  };
  const openNow = (url: string) => set({ message: player.open(url) === 'blocked' ? BLOCKED : null });

  return {
    subscribe(l: () => void) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    get: () => snap,
    feed(matches: WhipMatch[], triggers: Trigger[], now: () => number) {
      feed = { matches, triggers, now };
      if (snap.whip.on) this.tick(); // data events also drive it, in case the tab's timers are slowed
      else snap = { ...snap, whip: recordScores(snap.whip, matches, now()) };
    },
    tick() {
      if (snap.whip.on) apply(stepWhip(snap.whip, input(), feed.now()));
    },
    /** Click only. */
    start() {
      const whip = startWhip(snap.whip, input(), feed.now());
      const url = whip.pick?.link.url ?? 'about:blank';
      if (!player.phone && player.open(url) === 'blocked') {
        set({ message: BLOCKED });
        return;
      }
      set({ whip, message: null });
    },
    stop() {
      set({ whip: stopWhip(snap.whip), message: null });
    },
    pin() {
      set({ whip: togglePin(snap.whip) });
    },
    /** Click only: a closed window can be opened again here. */
    next() {
      apply(nextMatch(snap.whip, input(), feed.now()), { message: null });
      if (snap.player === 'lost') this.reopen();
    },
    /** Click only: put this match in the player, and tell whip-around if it is running. */
    watch(m: WhipMatch, link: WatchLink) {
      if (snap.whip.on) snap = { ...snap, whip: pickMatch(snap.whip, m, link, feed.now()) };
      openNow(link.url);
    },
    /** Click only: bring back a closed window, or open the current pick on a phone. */
    reopen() {
      const { pick } = snap.whip;
      if (!pick) return;
      snap = { ...snap, whip: { ...snap.whip, pick: { ...pick, sameUrl: false } } }; // it opens afresh
      openNow(pick.link.url);
    },
    justSawIt() {
      const pick = snap.whip.pick;
      if (!pick) return;
      const c = calibrate(feed.triggers, pick.matchId, feed.now());
      if (!c.ok) {
        set({ message: NO_GOAL });
        return;
      }
      const delaySec = Math.min(MAX_DELAY_SEC, c.delaySec);
      this.update({ delays: { ...snap.settings.delays, [pick.link.service]: delaySec } });
      set({ message: `${pick.link.name} set to ${delaySec}s behind our data, from: ${c.label}. Reloading the stream can change this.` });
    },
    update(patch: Partial<WhipSettings>) {
      const settings = { ...snap.settings, ...patch };
      try {
        store?.setItem(KEY, JSON.stringify(settings));
      } catch {
        /* private mode: the choice lasts until the page closes */
      }
      set({ settings });
    },
    dismiss() {
      set({ message: null });
    },
  };
}
export type Whip = ReturnType<typeof createWhip>;

// ---------------------------------------------------------------- browser wiring

function browserEnv(): PlayerEnv {
  return {
    phone: isPhone(navigator.userAgent, navigator.maxTouchPoints),
    open(url, name, features) {
      const w = window.open(url, name, features);
      if (w && url === 'about:blank') w.document.body.textContent = 'Whip-around is waiting for a live match. Leave this window open.';
      return w;
    },
    follow(url) {
      // Apps only take links from a real link tap, so make one instead of calling window.open.
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    },
  };
}

function browserStore(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

let shared: Whip | null = null;
/** The page's single whip-around session. */
export function whip(): Whip {
  return (shared ??= createWhip(createPlayer(browserEnv()), browserStore()));
}

export function useWhip(): WhipSnapshot {
  return useSyncExternalStore(whip().subscribe, whip().get);
}

/** Call `fn` every second, even while the player window covers this tab. Returns a stop function. */
export function everySecond(fn: () => void): () => void {
  try {
    // Browsers slow timers in covered tabs to about one a minute, but not timers in workers.
    const src = URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 1000)'], { type: 'text/javascript' }));
    const w = new Worker(src);
    URL.revokeObjectURL(src);
    w.onmessage = fn;
    return () => w.terminate();
  } catch {
    const iv = setInterval(fn, 1000);
    return () => clearInterval(iv);
  }
}

export interface SpoilerView {
  hidden: Trigger[]; // do not show these
  spoiled: boolean; // hide the last event, odds and sparkline too: they give it away
  score: { home: number; away: number } | null; // the score to show; null = show no score
}

/** For other components: what is safe to show for a match while whip-around runs behind live. */
export function useSpoilerGuard(): (m: WhipMatch, triggers: Trigger[]) => SpoilerView {
  const { whip: s, settings, now } = useWhip();
  return (m, triggers) => {
    if (!s.on) return { hidden: [], spoiled: false, score: { home: m.home.score, away: m.away.score } };
    const hidden = hiddenTriggers(m, triggers, settings, now, s);
    return { hidden, spoiled: hidden.length > 0, score: visibleScore(m, triggers, settings, now, s) };
  };
}

/** The viewer's own link for one match. Returns false if it is not a usable http(s) address. */
export function saveCustomLink(matchId: string, url: string): boolean {
  const { custom } = whip().get().settings;
  const { [matchId]: _old, ...rest } = custom;
  if (!url.trim()) {
    whip().update({ custom: rest });
    return true;
  }
  const ok = safeUrl(url);
  if (ok) whip().update({ custom: { ...rest, [matchId]: ok } });
  return !!ok;
}
