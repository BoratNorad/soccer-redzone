import { useCallback, useEffect, useState } from 'react';
import { isBigMoment, momentCopy } from '../../../shared/moments';
import type { BoardMatch, Trigger, TriggerKind } from '../../../shared/types';
import { statusText } from '../lib/format';

export const MOMENT_ICON: Record<TriggerKind, string> = { goal: '⚽', penalty: '🎯', var: '📺', red_card: '🟥', swing: '📈', chance: '💥', late_close: '⏱' };

const BANNER_MS = 9_000;
const RECENT_MS = 90_000;

/** When a trigger is on screen: the server's detection time plus the match's stream delay. */
export const seenAt = (t: Trigger, m: BoardMatch) => t.at + m.delaySec * 1000;

/** The match's latest goal / penalty / VAR / red card from the last minute and a half. */
export function recentBig(m: BoardMatch, triggers: Trigger[], now: number): Trigger | null {
  let best: Trigger | null = null;
  for (const t of triggers) {
    if (t.matchId !== m.id || !isBigMoment(t.kind)) continue;
    const age = now - seenAt(t, m);
    if (age >= 0 && age < RECENT_MS && (!best || t.at >= best.at)) best = t;
  }
  return best;
}

/** The moment to announce for the main match: it just happened there, or it is why we cut there. */
export function bannerFor(m: BoardMatch, triggers: Trigger[], now: number, since: number, cutForMoment: boolean): Trigger | null {
  const t = recentBig(m, triggers, now);
  if (!t) return null;
  const visible = seenAt(t, m);
  if (visible < since && !cutForMoment) return null;
  return now - Math.max(visible, since) < BANNER_MS ? t : null;
}

export function MomentBanner({ t, m }: { t: Trigger; m: BoardMatch }) {
  const { word, detail } = momentCopy(t.kind, t.label);
  return (
    <div className={`rzp-banner k-${t.kind}`} role="status">
      <span className="ico" aria-hidden>
        {MOMENT_ICON[t.kind]}
      </span>
      <span className="word">{word}</span>
      <span className="txt">
        {detail && <b>{detail}</b>}
        <span className="tabular">
          {m.home.short} {m.home.score}–{m.away.score} {m.away.short} · {statusText(m)}
        </span>
      </span>
    </div>
  );
}

export function MomentTag({ t }: { t: Trigger }) {
  return <span className={`rzp-tag k-${t.kind}`}>{momentCopy(t.kind, t.label).word}</span>;
}

// ---- Sound ----

const STORE_KEY = 'rz-alert-sound';
let audio: AudioContext | null = null;

/** Short synthesized chime: rising for a goal, two notes for everything else. */
function chime(kind: TriggerKind) {
  try {
    audio ??= new AudioContext();
    void audio.resume();
    const notes = kind === 'goal' ? [523, 659, 784] : kind === 'red_card' ? [440, 330] : [587, 587];
    notes.forEach((freq, i) => {
      const at = audio!.currentTime + 0.02 + i * 0.13;
      const osc = audio!.createOscillator();
      const gain = audio!.createGain();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.22, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.3);
      osc.connect(gain).connect(audio!.destination);
      osc.start(at);
      osc.stop(at + 0.32);
    });
  } catch {
    // No audio device, or the browser refused: the banner still shows.
  }
}

/** Alert sound for on-screen moments. Off until the viewer turns it on; the choice is remembered. */
export function useAlertSound(banner: Trigger | null): [boolean, () => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(STORE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const id = banner?.id;
  const kind = banner?.kind;
  useEffect(() => {
    if (on && id && kind) chime(kind);
    // Only a new moment makes a sound, not switching the setting on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  const toggle = useCallback(() => {
    const next = !on;
    setOn(next);
    if (next) chime('goal'); // a sample, and the click that lets the browser play sound later
    try {
      localStorage.setItem(STORE_KEY, next ? '1' : '0');
    } catch {
      // private mode: just not remembered
    }
  }, [on]);
  return [on, toggle];
}
