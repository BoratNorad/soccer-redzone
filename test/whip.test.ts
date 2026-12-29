import { describe, expect, it } from 'vitest';
import type { Trigger, TriggerKind } from '../shared/types';
import type { WhipMatch } from '../shared/watch';
import {
  DEFAULT_WHIP_SETTINGS, WHIP, WhipInput, WhipSettings, WhipState, calibrate, describe as status, hiddenTriggers, initialWhip, logReason,
  nextCutIn, nextMatch, pickMatch, pressure, selectNote, startWhip, stepWhip, togglePin, visibleScore,
} from '../shared/whip';
import { PlayerWin, createPlayer, createWhip, isPhone, loadSettings } from '../web/src/lib/player';

const T0 = 1_800_000_000_000;
const S = 1000;

const side = (n: string, score: number) => ({ id: n, name: n, short: n, abbr: n.slice(0, 3), score });
function match(id: string, rank: number | null, extra: Partial<WhipMatch> & { score?: [number, number] } = {}): WhipMatch {
  const { score = [0, 0], ...rest } = extra;
  return {
    id, league: 'eng.1', leagueName: '', kickoff: '', state: 'in', clock: "30'", minute: 30, period: 1, statusDetail: '',
    home: side(`H${id}`, score[0]), away: side(`A${id}`, score[1]),
    market: null, volumeRank: rank, spark: [], hot: false, swing5m: 0, streams: [], delaySec: 0, broadcasts: ['USA Net'], ...rest,
  };
}
let n = 0;
const trig = (matchId: string, kind: TriggerKind, at: number, label = `${kind} in ${matchId}`): Trigger => ({ id: `t${++n}`, matchId, kind, at, minute: 30, label });
const cfg = (p: Partial<WhipSettings> = {}): WhipSettings => ({ ...DEFAULT_WHIP_SETTINGS, ...p });
const input = (matches: WhipMatch[], triggers: Trigger[] = [], p: Partial<WhipSettings> = {}): WhipInput => ({ matches, triggers, settings: cfg(p) });

/** Step once a second, seeing only triggers that have happened; note each switch. */
function run(s: WhipState, i: WhipInput, from: number, to: number) {
  const cuts: { t: number; id: string; seq: number }[] = [];
  for (let t = from; t <= to; t += S) {
    const before = s.pick?.seq;
    s = stepWhip(s, { ...i, triggers: i.triggers.filter((x) => x.at <= t) }, t);
    if (s.pick && s.pick.seq !== before) cuts.push({ t: (t - T0) / S, id: s.pick.matchId, seq: s.pick.seq });
  }
  return { s, cuts };
}
const settled = (i: WhipInput) => startWhip(initialWhip, { ...i, triggers: [] }, T0 - 60 * S); // on the top match for a minute

const A = match('a', 1);
const B = match('b', 2);
const C = match('c', 3);

describe('foresight', () => {
  it('arrives before the goal shows: delay minus lead minus page load', () => {
    const g = trig('b', 'goal', T0);
    const i = input([A, B], [g], { delays: { usa: 45 } });
    const { s, cuts } = run(settled(i), i, T0, T0 + 44 * S);
    expect(cuts).toEqual([{ t: 45 - 10 - 6, id: 'b', seq: 2 }]);
    expect(s.log[0].timing).toBe('ahead');
    // Nothing names the goal until it shows.
    const early = T0 + 44 * S;
    expect(status(s, i, early).headline).toBe("Something's coming");
    expect(logReason(s.log[0], i.triggers, early)).toBe("Something's coming");
    expect(status(s, i, T0 + 45 * S).headline).toBe('goal in b');
    expect(logReason(s.log[0], i.triggers, T0 + 45 * S)).toBe('goal in b (switched 16s before it showed)');
  });

  it('cuts at once when the delay leaves little notice, and still calls it ahead only if it is', () => {
    const at = (delay: number) => {
      const i = input([A, B], [trig('b', 'goal', T0)], { delays: { usa: delay } });
      const { s, cuts } = run(settled(i), i, T0, T0 + 5 * S);
      expect(cuts[0]).toMatchObject({ t: 0, id: 'b' });
      return { timing: s.log[0].timing, st: status(s, i, T0 + 9 * S) };
    };
    expect(at(12).timing).toBe('ahead');
    expect(at(7).timing).toBe('late'); // the page would load as it happens
    const uncal = at(0);
    expect(uncal.timing).toBe('late');
    expect(uncal.st.detail).toContain('delay is not set');
  });

  it('does not go to a goal that showed too long ago', () => {
    const i = input([A, B], [trig('b', 'goal', T0 - 46 * S)]);
    expect(run(settled(i), i, T0, T0 + 30 * S).cuts).toEqual([]);
  });
});

describe('penalties and VAR', () => {
  it('goes at once and holds until resolved', () => {
    const pen = trig('b', 'penalty', T0);
    const goal = trig('b', 'goal', T0 + 70 * S);
    const elsewhere = trig('c', 'goal', T0 + 40 * S);
    const i = input([A, B, C], [pen, goal, elsewhere]);
    const { s, cuts } = run(settled(i), i, T0, T0 + 94 * S);
    expect(cuts).toEqual([{ t: 0, id: 'b', seq: 2 }]);
    expect(s.log[0].timing).toBe('live');
    // The other goal is stale by the time this one has been replayed, so it stays put.
    expect(run(s, i, T0 + 95 * S, T0 + 200 * S).cuts).toEqual([]);
  });

  it('gives up at the time limit when nothing settles it', () => {
    const i = input([A, B, C], [trig('b', 'penalty', T0), trig('c', 'goal', T0 + 140 * S)]);
    const { cuts } = run(settled(i), i, T0, T0 + 200 * S);
    expect(cuts.map((c) => [c.t, c.id])).toEqual([[0, 'b'], [150, 'c']]);
  });

  it('a goal taken off the board settles a VAR check', () => {
    const v = trig('b', 'var', T0, 'VAR review');
    const before = input([A, match('b', 2, { score: [1, 0] }), C], [v]);
    let { s } = run(settled(before), before, T0, T0 + 30 * S);
    expect(status(s, before, T0 + 30 * S).detail).toContain('Holding');
    const after = input([A, B, C], [v]);
    ({ s } = run(s, after, T0 + 31 * S, T0 + 33 * S));
    expect(status(s, after, T0 + 33 * S).detail).not.toContain('Holding');
  });
});

describe('what never causes a cut', () => {
  it('shots and late close games do not', () => {
    const i = input([A, B], [trig('b', 'chance', T0), trig('b', 'late_close', T0 + S)], { delays: { usa: 20 } });
    expect(run(settled(i), i, T0, T0 + 60 * S).cuts).toEqual([]);
    expect(pressure(i, T0 + 10 * S)).toEqual([]); // the viewer has not seen the shot yet
    expect(pressure(i, T0 + 21 * S).map((m) => m.id)).toEqual(['b']);
  });
});

describe('staying and leaving', () => {
  it('stays for the replay, then takes the next event', () => {
    const i = input([A, B, C], [trig('b', 'goal', T0), trig('c', 'goal', T0 + 5 * S)]);
    const { cuts } = run(settled(i), i, T0, T0 + 60 * S);
    expect(cuts.map((c) => c.id)).toEqual(['b', 'c']);
    expect(cuts[1].t).toBe(31); // page load 6 + 25s for the replay
  });

  it('does not bounce back for an event already covered', () => {
    const i = input([A, B, C], [trig('b', 'goal', T0), trig('c', 'goal', T0 + 5 * S)]);
    expect(run(settled(i), i, T0, T0 + 300 * S).cuts.map((c) => c.id)).toEqual(['b', 'c']);
  });

  it('does not ping-pong with 27 matches and a goal every 10 seconds', () => {
    const many = Array.from({ length: 27 }, (_, k) => match(`m${k}`, k + 1));
    const goals = Array.from({ length: 90 }, (_, k) => trig(`m${(k * 7) % 27}`, 'goal', T0 + k * 10 * S));
    const i = input(many, goals, { delays: { usa: 45 } });
    const { cuts } = run(settled(i), i, T0, T0 + 900 * S);
    expect(cuts.length).toBeGreaterThan(12);
    for (let k = 1; k < cuts.length; k++) expect(cuts[k].t - cuts[k - 1].t).toBeGreaterThanOrEqual(WHIP.minDwell / S);
    for (let k = 2; k < cuts.length; k++) expect(cuts[k].id).not.toBe(cuts[k - 2].id);
  });

  it('leaves a finished match once the stream has caught up', () => {
    const i = input([A, B], [], { delays: { usa: 40 } });
    const s = settled(i);
    const done = input([{ ...A, state: 'post' }, B], [], { delays: { usa: 40 } });
    expect(run(s, done, T0, T0 + 120 * S).cuts).toEqual([{ t: 45, id: 'b', seq: 2 }]);
  });

  it('moves off half-time when another match is in play', () => {
    const i = input([{ ...A, clock: 'HT' }, B]);
    expect(run(settled(input([A, B])), i, T0, T0 + 5 * S).cuts[0]).toMatchObject({ id: 'b' });
  });

  it('pin holds through a goal elsewhere; unpin releases it', () => {
    const i = input([A, B], [trig('b', 'goal', T0)]);
    const pinned = togglePin(settled(i));
    const { s, cuts } = run(pinned, i, T0, T0 + 20 * S);
    expect(cuts).toEqual([]);
    expect(run(togglePin(s), i, T0 + 21 * S, T0 + 22 * S).cuts[0].id).toBe('b');
  });

  it('next goes round the matches and does not come straight back', () => {
    const i = input([A, B, C]);
    let s = settled(i);
    const seen = [s.pick!.matchId];
    for (let k = 1; k <= 3; k++) seen.push((s = nextMatch(s, i, T0 + k * S)).pick!.matchId);
    expect(seen).toEqual(['a', 'b', 'c', 'a']);
  });

  it("gives the viewer's own pick time before moving", () => {
    const i = input([A, B, C], [trig('c', 'goal', T0 + 2 * S)]);
    const s = pickMatch(settled(i), B, { ...settled(i).pick!.link }, T0);
    const { cuts } = run(s, i, T0, T0 + 60 * S);
    expect(cuts[0]).toMatchObject({ t: WHIP.manualDwell / S, id: 'c' });
  });
});

describe('scope', () => {
  const go = (matches: WhipMatch[], p: Partial<WhipSettings> = {}) => startWhip(initialWhip, input(matches, [], p), T0).pick?.matchId;
  it('picks only matches the viewer can watch', () => {
    const p = match('p', 1, { broadcasts: ['Peacock'] });
    const none = match('z', 1, { broadcasts: [] });
    expect(go([p, B])).toBe('p');
    expect(go([p, B], { off: ['peacock'] })).toBe('b');
    expect(go([p, B], { off: ['peacock'], scope: 'all' })).toBe('p');
    expect(go([none, B])).toBe('b');
  });
  it('leaves out matches that only may be on a service unless asked', () => {
    const l1 = match('l1', 1, { league: 'eng.3', broadcasts: [] });
    expect(go([l1, B])).toBe('b');
    expect(go([l1, B], { includeMaybe: true })).toBe('l1');
  });
  it('top 10 ignores events in smaller matches', () => {
    const many = Array.from({ length: 14 }, (_, k) => match(`m${k}`, k + 1));
    const i = input(many, [trig('m12', 'goal', T0)], { scope: 'top10' });
    expect(run(settled(i), i, T0, T0 + 20 * S).cuts).toEqual([]);
    const j = input(many, [trig('m9', 'goal', T0)], { scope: 'top10' });
    expect(run(settled(j), j, T0, T0 + 20 * S).cuts[0].id).toBe('m9');
  });
});

describe('same page for two matches', () => {
  it('says which match to select', () => {
    const p1 = match('p1', 1, { broadcasts: ['Peacock'] });
    const p2 = match('p2', 2, { broadcasts: ['Peacock'] });
    const i = input([p1, p2], [trig('p2', 'goal', T0)]);
    const { s } = run(settled(i), i, T0, T0);
    expect(s.pick).toMatchObject({ matchId: 'p2', sameUrl: true });
    expect(selectNote(s.pick!, p2)).toBe('Peacock was already open, so the window did not change by itself. Select Hp2 v Ap2 there.');
  });
});

describe('spoilers', () => {
  it('hides events and the new score until the stream shows them', () => {
    const p = { delays: { usa: 40 } };
    const g = trig('a', 'goal', T0);
    let s = settled(input([A], [], p));
    const scored = match('a', 1, { score: [1, 0] });
    s = stepWhip(s, input([scored], [g], p), T0);
    const at = (sec: number) => ({ hidden: hiddenTriggers(scored, [g], cfg(p), T0 + sec * S, s).length, score: visibleScore(scored, [g], cfg(p), T0 + sec * S, s) });
    expect(at(39)).toEqual({ hidden: 1, score: { home: 0, away: 0 } });
    expect(at(40)).toEqual({ hidden: 0, score: { home: 1, away: 0 } });
    // Just opened the page: the older score is unknown, so show none.
    const cold = stepWhip({ ...initialWhip, on: true }, input([scored], [g], p), T0 + 5 * S);
    expect(visibleScore(scored, [g], cfg(p), T0 + 6 * S, cold)).toBeNull();
  });

  it('announces a coming cut without saying where', () => {
    const i = input([A, B], [trig('b', 'goal', T0)], { delays: { usa: 45 } });
    const s = stepWhip(settled(i), i, T0);
    expect(nextCutIn(s, i, T0)).toBe(29);
  });
});

describe('calibration', () => {
  it('measures from the latest goal in this match only', () => {
    const list = [trig('a', 'goal', T0 - 100 * S), trig('a', 'goal', T0, 'GOAL — Saka'), trig('b', 'goal', T0 + 30 * S)];
    expect(calibrate(list, 'a', T0 + 42 * S)).toEqual({ ok: true, delaySec: 42, label: 'GOAL — Saka' });
    expect(calibrate(list, 'c', T0 + 42 * S)).toEqual({ ok: false });
    expect(calibrate(list, 'a', T0 + 400 * S)).toEqual({ ok: false });
  });
});

describe('player window', () => {
  function rig({ phone = false, block = false } = {}) {
    let time = T0;
    const opened: { url: string; name: string }[] = [];
    const followed: string[] = [];
    const saved = new Map<string, string>();
    const win: PlayerWin & { focused: number } = { closed: false, location: { href: '' }, focused: 0, focus() { this.focused++; } };
    const player = createPlayer({
      phone,
      open(url, name) {
        if (block) return null;
        opened.push({ url, name });
        win.closed = false;
        win.location.href = url;
        return win;
      },
      follow: (url) => followed.push(url),
    });
    const store = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) };
    const w = createWhip(player, store);
    return { w, win, opened, followed, store, clock: () => time, wait: (sec: number) => (time += sec * S) };
  }
  const P = match('p', 1, { broadcasts: ['Peacock'] });
  const U = match('u', 2);

  it('opens one window, then only changes its address', () => {
    const r = rig();
    r.w.feed([P, U], [], r.clock);
    r.w.start();
    expect(r.opened).toEqual([{ url: 'https://www.peacocktv.com/sports/premier-league', name: 'srz-player' }]);
    r.wait(60);
    r.w.feed([P, U], [trig('u', 'goal', r.clock())], r.clock);
    expect(r.win.location.href).toBe('https://www.usanetwork.com/live?brand=usa');
    expect(r.opened).toHaveLength(1);
  });

  it('notices a closed window and reopens it on the right match', () => {
    const r = rig();
    r.w.feed([P, U], [], r.clock);
    r.w.start();
    r.win.closed = true;
    r.wait(60);
    r.w.feed([P, U], [trig('u', 'goal', r.clock())], r.clock);
    expect(r.w.get().player).toBe('lost');
    expect(r.opened).toHaveLength(1); // never opens without a click
    r.w.reopen();
    expect(r.opened[1].url).toContain('usanetwork.com');
    expect(r.w.get().player).toBe('open');
  });

  it('reports a blocked pop-up and stays off', () => {
    const r = rig({ block: true });
    r.w.feed([P], [], r.clock);
    r.w.start();
    expect(r.w.get().whip.on).toBe(false);
    expect(r.w.get().message).toContain('blocked');
  });

  it('does not reload a page the viewer is already on', () => {
    const r = rig();
    const link = { ...startWhip(initialWhip, input([P]), T0).pick!.link };
    r.w.watch(P, link);
    r.w.watch(match('p2', 2, { broadcasts: ['Peacock'] }), link);
    expect(r.opened).toHaveLength(1);
    expect(r.win.focused).toBeGreaterThan(1);
  });

  it('on a phone it never opens a window, only follows tapped links', () => {
    const r = rig({ phone: true });
    r.w.feed([P, U], [], r.clock);
    r.w.start();
    expect(r.w.get().whip.pick?.matchId).toBe('p');
    expect(r.opened).toEqual([]);
    expect(r.followed).toEqual([]);
    r.w.watch(U, { ...r.w.get().whip.pick!.link, url: 'https://www.usanetwork.com/live?brand=usa' });
    expect(r.followed).toEqual(['https://www.usanetwork.com/live?brand=usa']);
    expect(isPhone('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe(true);
    expect(isPhone('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe(false);
  });

  it('"I just saw it" sets and saves the delay for that service', () => {
    const r = rig();
    r.w.feed([P, U], [], r.clock);
    r.w.start();
    r.w.justSawIt();
    expect(r.w.get().message).toContain('no goal');
    r.w.feed([P, U], [trig('p', 'goal', r.clock())], r.clock);
    r.wait(47);
    r.w.justSawIt();
    expect(r.w.get().settings.delays).toEqual({ peacock: 47 });
    expect(loadSettings(r.store).delays).toEqual({ peacock: 47 });
  });

  it('survives damaged saved settings', () => {
    const read = (v: string) => loadSettings({ getItem: () => v, setItem: () => {} });
    expect(read('{oops')).toEqual(DEFAULT_WHIP_SETTINGS);
    expect(read('{"delays":{"peacock":"x","usa":999},"custom":{"1":"javascript:x"},"leadSec":-4}')).toMatchObject({ delays: { peacock: 0, usa: 180 }, custom: {}, leadSec: 0 });
  });
});
