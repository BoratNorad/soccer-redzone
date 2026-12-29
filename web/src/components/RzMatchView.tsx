import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { isBigMoment } from '../../../shared/moments';
import type { BoardMatch, MatchDetail, StatRow, TeamSide, TimelineEvent, Trigger } from '../../../shared/types';
import { withSim } from '../lib/feed';
import { fmtVolume, kickoffTime, pct, statusText } from '../lib/format';
import { Crest } from './common';
import { KIND_ICON } from './Panels';
import { MOMENT_ICON, MomentTag, recentBig, seenAt } from './RzMoment';
import { RzProbChart } from './RzProbChart';

const REFRESH_MS = 10_000;

/**
 * Timeline, commentary and stats from our own server, for the one match on the main screen.
 * `bump` changes when something happens there, which refreshes straight away.
 */
export function useMatchDetail(id: string | null, bump: string, spoiled = false): MatchDetail | null {
  const cache = useRef(new Map<string, MatchDetail>());
  const [, redraw] = useState(0);
  useEffect(() => {
    if (!id || spoiled) return; // keep the last details until the viewer's stream catches up
    const ctl = new AbortController();
    const load = async () => {
      if (document.hidden) return;
      try {
        const r = await fetch(withSim(`/api/match/${encodeURIComponent(id)}`), { signal: ctl.signal });
        if (!r.ok) return;
        const { detail } = (await r.json()) as { detail: MatchDetail | null };
        if (detail) cache.current.set(id, detail);
        redraw((n) => n + 1);
      } catch {
        // Offline or switched away: keep what we have, the next tick tries again.
      }
    };
    void load();
    const iv = setInterval(load, REFRESH_MS);
    return () => {
      ctl.abort();
      clearInterval(iv);
    };
  }, [id, bump, spoiled]);
  return (id && cache.current.get(id)) || null;
}

const lastName = (full: string) => full.trim().split(/\s+/).slice(1).join(' ') || full;

/** "Saka 23', 63' (pen)" lines for one side. Own goals go to the side that gained the goal. */
function scorerLines(events: TimelineEvent[], side: TeamSide, other: TeamSide): string[] {
  const by = new Map<string, string[]>();
  for (const e of events) {
    if (!['goal', 'own_goal', 'penalty_goal', 'red'].includes(e.kind)) continue;
    const own = e.text.match(/Own Goal by ([^,]+), ([^.]+)\./i);
    const is = (t: TeamSide) => !!own && [t.name, t.short].includes(own[2].trim());
    const scoredFor = is(other) || (!is(side) && e.teamId === side.id);
    if (!scoredFor) continue;
    const name = `${e.kind === 'red' ? '🟥 ' : ''}${lastName(own?.[1] ?? e.short ?? 'Goal')}`;
    const note = e.kind === 'penalty_goal' ? ' (pen)' : e.kind === 'own_goal' ? ' (og)' : '';
    by.set(name, [...(by.get(name) ?? []), e.clock + note]);
  }
  return [...by].map(([name, clocks]) => `${name} ${clocks.join(', ')}`);
}

/** The no-stream main view: everything we know about one live match, big enough to watch from the sofa. */
export function RzMatchView({ m, detail, triggers, matches, now, pulse }: { m: BoardMatch; detail: MatchDetail | null; triggers: Trigger[]; matches: BoardMatch[]; now: number; pulse: boolean }) {
  const p = m.market?.probs;
  const events = detail?.timeline ?? [];
  const history = detail && detail.history.length > m.spark.length ? detail.history : m.spark;
  const stats = pickStats(detail?.stats ?? []);
  const elsewhere = matches.filter((o) => o.league === m.league && o.id !== m.id && o.state !== 'pre').slice(0, 8);
  const sparse = !p || !stats.length;
  const scoreOnly = !!detail && !detail.commentary.length && !events.length;
  const also = sparse && elsewhere.length > 0 && (
    <section className="rzv-panel">
      <h3>Also in {m.leagueName}</h3>
      {elsewhere.map((o) => (
        <div className="also tabular" key={o.id}>
          <span className="clk">{o.state === 'post' ? 'FT' : statusText(o)}</span>
          <span className="t">{o.home.short}</span>
          <b>
            {o.home.score}–{o.away.score}
          </b>
          <span className="t">{o.away.short}</span>
        </div>
      ))}
    </section>
  );
  return (
    <div className={`rzv ${scoreOnly && !p && !stats.length ? 'bare' : ''}`}>
      <div className="rzv-meta">
        <span className="lg">{m.leagueName}</span>
        {m.hot && <span className="rzp-tag k-swing">ODDS MOVING</span>}
        {m.market && <span className="muted tabular">{fmtVolume(m.market.volume24h)} traded 24h</span>}
        <Link className="more" to={withSim(`/match/${m.id}`)}>
          Full gamecast →
        </Link>
      </div>

      <div className="rzv-score">
        <Side team={m.home} lines={scorerLines(events, m.home, m.away)} />
        <div className="mid">
          <div className={`num tabular ${pulse ? 'pulse' : ''}`}>
            {m.home.score}
            <i>–</i>
            {m.away.score}
          </div>
          <div className="clk tabular">{statusText(m)}</div>
        </div>
        <Side team={m.away} lines={scorerLines(events, m.away, m.home)} away />
      </div>

      <div className="rzv-body">
        <div className="col">
          {p && (
            <section className="rzv-panel prob">
              <h3>Win probability</h3>
              <div className="odds tabular">
                <Odds label={m.home.short} v={p.home} color="var(--series-home)" />
                <Odds label="Draw" v={p.draw} color="var(--series-draw)" />
                <Odds label={m.away.short} v={p.away} color="var(--series-away)" />
              </div>
              {history.length >= 2 ? (
                <RzProbChart history={history} events={events} homeAbbr={m.home.abbr} awayAbbr={m.away.abbr} />
              ) : (
                <div className="muted small">The chart fills in as prices move during the match.</div>
              )}
            </section>
          )}
          {stats.length > 0 && (
            <section className="rzv-panel stats">
              <h3>Match stats</h3>
              {stats.map((s) => (
                <Stat key={s.key} s={s} />
              ))}
            </section>
          )}
          {!(scoreOnly && p) && also}
        </div>
        <div className="col">
          <Feed m={m} detail={detail} triggers={triggers} now={now} scoreOnly={scoreOnly} />
          {scoreOnly && p && also}
          {scoreOnly && <Around m={m} matches={matches} triggers={triggers} now={now} />}
        </div>
      </div>
    </div>
  );
}

function Side({ team, lines, away }: { team: TeamSide; lines: string[]; away?: boolean }) {
  return (
    <div className={`side ${away ? 'away' : ''}`}>
      <Crest team={team} />
      <div className="nm">
        <b>{team.name}</b>
        {lines.map((l) => (
          <span key={l} className="tabular">
            {l}
          </span>
        ))}
      </div>
    </div>
  );
}

function Odds({ label, v, color }: { label: string; v: number; color: string }) {
  return (
    <div>
      <span className="l">
        <i className="rzp-sw" style={{ background: color }} />
        {label}
      </span>
      <b>{pct(v)}</b>
    </div>
  );
}

const STAT_ORDER = ['possession', 'xg', 'shots', 'sot', 'corners', 'fouls'];
const pickStats = (rows: StatRow[]) => STAT_ORDER.map((k) => rows.find((r) => r.key === k)).filter((r): r is StatRow => !!r && (r.home !== '–' || r.away !== '–'));

function Stat({ s }: { s: StatRow }) {
  const h = parseFloat(s.home) || 0;
  const a = parseFloat(s.away) || 0;
  return (
    <div className="stat tabular">
      <b>{s.home}</b>
      <div>
        <span>{s.label}</span>
        <div className="bars">
          {h + a > 0 && (
            <>
              <i style={{ flexGrow: h, background: 'var(--series-home)' }} />
              <i style={{ flexGrow: a, background: 'var(--series-away)' }} />
            </>
          )}
        </div>
      </div>
      <b>{s.away}</b>
    </div>
  );
}

const KEY_TYPE = /^(goal|own-goal|penalty|red-card|yellow-red|var|deleted-after)/;
const iconFor = (type = '') =>
  /^(goal|own-goal|penalty---scored)/.test(type) ? '⚽' : /^penalty/.test(type) ? '❌' : /red/.test(type) && /card/.test(type) ? '🟥' : type === 'yellow-card' ? '🟨' : type === 'substitution' ? '🔁' : /^(var|deleted)/.test(type) ? '📺' : '';

/** Play-by-play if ESPN has it, else key events, else the moments we detected ourselves. */
function Feed({ m, detail, triggers, now, scoreOnly }: { m: BoardMatch; detail: MatchDetail | null; triggers: Trigger[]; now: number; scoreOnly: boolean }) {
  let rows: { id: string; clock: string; text: string; icon: string; key: boolean }[] = [];
  if (detail?.commentary.length) rows = detail.commentary.slice(0, 30).map((c) => ({ id: String(c.seq), clock: c.clock, text: c.text, icon: iconFor(c.type), key: KEY_TYPE.test(c.type ?? '') }));
  else if (detail?.timeline.length) rows = [...detail.timeline].reverse().map((e) => ({ id: e.id, clock: e.clock, text: e.text || e.short || '', icon: KIND_ICON[e.kind], key: ['goal', 'own_goal', 'penalty_goal', 'red', 'var', 'penalty_awarded'].includes(e.kind) }));
  else
    rows = triggers
      .filter((t) => t.matchId === m.id && seenAt(t, m) <= now)
      .reverse()
      .slice(0, 12)
      .map((t) => ({ id: t.id, clock: t.minute ? `${t.minute}'` : '', text: t.label, icon: MOMENT_ICON[t.kind], key: t.kind === 'goal' }));
  return (
    <section className={`rzv-panel feed ${scoreOnly ? 'short' : ''}`}>
      <h3>Play-by-play</h3>
      {rows.length > 0 && (
        <ul>
          {rows.map((r) => (
            <li key={r.id} className={r.key ? 'key' : ''}>
              <span className="clk tabular">{r.clock}</span>
              <span>
                {r.icon && <i aria-hidden>{r.icon} </i>}
                {r.text}
              </span>
            </li>
          ))}
        </ul>
      )}
      {!detail && <div className="muted">Loading…</div>}
      {scoreOnly && (
        <div className="muted note">
          Kicked off at {kickoffTime(m.kickoff)}. ESPN has no play-by-play for this match so far, so you get the score and clock, and RedZone still cuts here for goals.
        </div>
      )}
    </section>
  );
}

/** Fills the space on score-only matches with what just happened in the others. */
function Around({ m, matches, triggers, now }: { m: BoardMatch; matches: BoardMatch[]; triggers: Trigger[]; now: number }) {
  const byId = new Map(matches.map((o) => [o.id, o]));
  const rows = triggers
    .flatMap((t) => {
      const o = byId.get(t.matchId);
      return o && o.id !== m.id && isBigMoment(t.kind) && seenAt(t, o) <= now ? [{ t, o }] : [];
    })
    .reverse()
    .slice(0, 8);
  if (!rows.length) return null;
  return (
    <section className="rzv-panel around">
      <h3>Around the grounds</h3>
      {rows.map(({ t, o }) => (
        <div key={t.id}>
          <span>
            {MOMENT_ICON[t.kind]} {t.label}
          </span>
          <span className="muted tabular">
            {o.home.short} {o.home.score}–{o.away.score} {o.away.short}
          </span>
        </div>
      ))}
    </section>
  );
}

/** One data tile in the quad-box. */
export function RzTile({ m, triggers, now }: { m: BoardMatch; triggers: Trigger[]; now: number }) {
  const p = m.market?.probs;
  const big = recentBig(m, triggers, now);
  const others = triggers.filter((t) => t.matchId === m.id && t.kind !== 'late_close' && t !== big && seenAt(t, m) <= now).reverse();
  const recent = (big ? [big, ...others] : others).slice(0, 2);
  return (
    <div className="rzt">
      <div className="top">
        <span className="clk tabular">{statusText(m)}</span>
        <span className="lg">{m.leagueName}</span>
        {big && <MomentTag t={big} />}
      </div>
      {[m.home, m.away].map((t) => (
        <div className="row" key={t.id}>
          <Crest team={t} />
          <span className="nm">{t.short}</span>
          <b className="tabular">{t.score}</b>
        </div>
      ))}
      {p && (
        <div className="odds tabular" aria-label={`Win probability: ${m.home.short} ${pct(p.home)}, draw ${pct(p.draw)}, ${m.away.short} ${pct(p.away)}`}>
          <div className="bars">
            <i style={{ flexGrow: p.home, background: 'var(--series-home)' }} />
            <i style={{ flexGrow: p.draw, background: 'var(--series-draw)' }} />
            <i style={{ flexGrow: p.away, background: 'var(--series-away)' }} />
          </div>
          <div className="lab">
            <span>{pct(p.home)}</span>
            <span>Draw {pct(p.draw)}</span>
            <span>{pct(p.away)}</span>
          </div>
        </div>
      )}
      <ul>
        {recent.length > 0
          ? recent.map((t) => (
              <li key={t.id}>
                {MOMENT_ICON[t.kind]} {t.label}
              </li>
            ))
          : m.lastEvent && <li>{m.lastEvent}</li>}
      </ul>
    </div>
  );
}
