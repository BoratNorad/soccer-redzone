import { describe, expect, it } from 'vitest';
import { DEFAULT_MOMENT_CONFIG, TRIGGER_WEIGHTS, decay, isLateClose, isBigMoment, maxSwing, momentCopy, momentScore, rankMultiplier, topTrigger } from '../shared/moments';
import type { Trigger, TriggerKind } from '../shared/types';

const NOW = 1_000_000_000;
const trig = (kind: TriggerKind, agoSec: number, id: string = kind): Trigger => ({ id, matchId: 'm', kind, at: NOW - agoSec * 1000, minute: 50, label: kind });
const visibleNow = (t: Trigger) => t.at;

describe('trigger weights', () => {
  it('are ordered goal > penalty/VAR > red > swing > chance > late-close', () => {
    const w = TRIGGER_WEIGHTS;
    expect(w.goal).toBeGreaterThan(w.penalty);
    expect(w.penalty).toBeGreaterThanOrEqual(w.var);
    expect(w.var).toBeGreaterThan(w.red_card);
    expect(w.red_card).toBeGreaterThan(w.swing);
    expect(w.swing).toBeGreaterThan(w.chance);
    expect(w.chance).toBeGreaterThan(w.late_close);
  });
});

describe('decay', () => {
  it('halves every half-life and ignores the future', () => {
    expect(decay(0, 60)).toBe(1);
    expect(decay(60_000, 60)).toBeCloseTo(0.5);
    expect(decay(120_000, 60)).toBeCloseTo(0.25);
    expect(decay(-1, 60)).toBe(0);
  });
});

describe('rankMultiplier', () => {
  it('boosts the biggest market most, linearly down to 1.0', () => {
    expect(rankMultiplier(1, 5)).toBeCloseTo(1.5);
    expect(rankMultiplier(3, 5)).toBeCloseTo(1.25);
    expect(rankMultiplier(5, 5)).toBeCloseTo(1.0);
    expect(rankMultiplier(null, 5)).toBe(DEFAULT_MOMENT_CONFIG.noMarketMultiplier);
    expect(rankMultiplier(1, 1)).toBeCloseTo(1.5);
  });
});

describe('momentScore', () => {
  const base = { visibleAt: visibleNow, lateClose: false, rank: 5, rankedCount: 5 };

  it('a fresh goal scores its full weight', () => {
    expect(momentScore({ ...base, triggers: [trig('goal', 0)] }, NOW)).toBeCloseTo(100);
  });

  it('decays over time', () => {
    const fresh = momentScore({ ...base, triggers: [trig('goal', 0)] }, NOW);
    const old = momentScore({ ...base, triggers: [trig('goal', DEFAULT_MOMENT_CONFIG.halfLifeSec)] }, NOW);
    expect(old).toBeCloseTo(fresh / 2);
  });

  it('sums triggers', () => {
    const s = momentScore({ ...base, triggers: [trig('red_card', 0), trig('chance', 0, 'c')] }, NOW);
    expect(s).toBeCloseTo(TRIGGER_WEIGHTS.red_card + TRIGGER_WEIGHTS.chance);
  });

  it('ignores triggers not yet visible on the (delayed) stream', () => {
    const delayed = (t: Trigger) => t.at + 30_000;
    expect(momentScore({ ...base, visibleAt: delayed, triggers: [trig('goal', 10)] }, NOW)).toBe(0);
    expect(momentScore({ ...base, visibleAt: delayed, triggers: [trig('goal', 30)] }, NOW)).toBeCloseTo(100);
  });

  it('late & close adds a sustained floor', () => {
    expect(momentScore({ ...base, triggers: [], lateClose: true }, NOW)).toBeCloseTo(DEFAULT_MOMENT_CONFIG.lateCloseWeight);
  });

  it('bigger markets win ties', () => {
    const big = momentScore({ ...base, rank: 1, triggers: [trig('penalty', 0)] }, NOW);
    const small = momentScore({ ...base, rank: 4, triggers: [trig('penalty', 0)] }, NOW);
    expect(big).toBeGreaterThan(small);
  });
});

describe('isLateClose', () => {
  it('85th minute or later in a one-goal game or draw', () => {
    expect(isLateClose(85, 1, 1, true)).toBe(true);
    expect(isLateClose(90, 2, 1, true)).toBe(true);
    expect(isLateClose(84, 1, 1, true)).toBe(false);
    expect(isLateClose(88, 3, 1, true)).toBe(false);
    expect(isLateClose(88, 1, 1, false)).toBe(false);
  });
});

describe('topTrigger', () => {
  it('picks the heaviest visible trigger after decay', () => {
    const t = topTrigger([trig('goal', 600, 'old-goal'), trig('red_card', 5, 'red')], visibleNow, NOW);
    expect(t?.id).toBe('red');
  });
});

describe('maxSwing', () => {
  const pts = (vals: [number, number, number][]) => vals.map(([sec, home, away]) => ({ t: NOW - sec * 1000, home, away }));
  it('measures the largest range within the window, in points', () => {
    const s = maxSwing(pts([[110, 0.5, 0.3], [60, 0.55, 0.28], [0, 0.62, 0.2]]), 120_000, NOW);
    expect(s.points).toBeCloseTo(12);
    expect(s.outcome).toBe('home');
    expect(s.from).toBe(0.5);
    expect(s.to).toBe(0.62);
  });
  it('ignores points outside the window', () => {
    const s = maxSwing(pts([[300, 0.1, 0.8], [60, 0.55, 0.28], [0, 0.57, 0.27]]), 120_000, NOW);
    expect(s.points).toBeCloseTo(2);
  });
  it('detects away swings', () => {
    const s = maxSwing(pts([[90, 0.4, 0.3], [0, 0.38, 0.45]]), 120_000, NOW);
    expect(s.outcome).toBe('away');
    expect(s.points).toBeCloseTo(15);
  });
});

describe('banner copy', () => {
  it.each<[TriggerKind, string, string, string]>([
    ['goal', "GOAL — Saka 63'", 'GOAL', "Saka 63'"],
    ['goal', "GOAL — Høgh 89' (pen)", 'GOAL', "Høgh 89' (pen)"],
    ['goal', 'GOAL — ARS 1-0 CHE', 'GOAL', ''], // scorer not known yet; the banner shows the score anyway
    ['goal', "OWN GOAL — van Dijk 12'", 'OWN GOAL', "van Dijk 12'"],
    ['penalty', "Penalty awarded — Celtic 45'+3'", 'PENALTY', "Celtic 45'+3'"],
    ['penalty', "Penalty awarded 45'+3'", 'PENALTY', "45'+3'"],
    ['var', "VAR review 64'", 'VAR CHECK', "64'"],
    ['var', "VAR — goal ruled out 64'", 'NO GOAL', "Ruled out by VAR 64'"],
    ['red_card', "Red card — Daal 51'", 'RED CARD', "Daal 51'"],
    ['swing', 'Market swing — Celtic 33%→64%', 'ODDS SWING', 'Celtic 33%→64%'],
  ])('%s: %s', (kind, label, word, detail) => {
    expect(momentCopy(kind, label)).toEqual({ word, detail });
  });

  it('only goals, penalties, VAR and red cards are announced', () => {
    expect((Object.keys(TRIGGER_WEIGHTS) as TriggerKind[]).filter(isBigMoment)).toEqual(['goal', 'penalty', 'var', 'red_card']);
  });
});
