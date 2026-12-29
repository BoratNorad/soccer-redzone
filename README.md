# Soccer RedZone

A live soccer command center:

- **Board**: today's live matches, then upcoming ones, ranked by **Polymarket 24h volume**. Each card shows score, clock, live win/draw/win odds, a sparkline of the home-win probability during the match, and a 🔥 **HOT** badge when the odds swing more than 10 points in 5 minutes.
- **Gamecast** (`/match/:id`): scoreboard, a Polymarket probability chart over match time with goals and red cards marked, a key-event timeline, play-by-play, stats, lineups and formations, and a stream player.
- **RedZone** (`/redzone`): one full-screen player that cuts between matches when big moments happen. It shows a broadcast lower-third, a 2×2 quad-box when several matches are hot, and controls for pin, skip, mute and quad, plus a list of recent switches.
- **Simulation** (`?sim=1` on any page): replays recorded match fixtures, so you can test RedZone with no live games.

One Node 20 + TypeScript service: Express serves the API, Server-Sent Events, and the built React/Vite app. The server does all polling and caching; browsers never call third-party APIs.

## Data sources (verified against live responses)

| Source | Endpoint | Used for | Default poll |
|---|---|---|---|
| Polymarket Gamma | `GET /sports` → series id per league code (`epl`, `lal`, `sea`, `bun`, `fl1`, `mls`, `ucl`, `uel`) | finding soccer leagues | 6h |
| Polymarket Gamma | `GET /events?series_id=…&closed=false&end_date_min=…&end_date_max=…` | `volume24hr`, moneyline markets (`outcomePrices` of the home / draw / away "Yes" outcomes), `teams[]` with `ordering` and `alias` | 60s |
| Polymarket CLOB | `POST /midpoints` | fresher 1X2 prices for live matches (drives the swing trigger) | 15s |
| ESPN | `/apis/site/v2/sports/soccer/all/scoreboard?dates=YYYYMMDD` | fixtures, scores, clocks, US broadcasts: every league in one request | 15s while matches are on, 60s idle, 5 min for other days |
| ESPN | `/apis/site/v2/sports/soccer/{league}/summary?event={id}` | `keyEvents`, `commentary`, `boxscore` stats, `rosters` (lineups and formation) | 12s for the top 10 live matches by volume and any being watched, 30s for the rest |

Things the live APIs taught us (handled in code):

- ESPN's scoreboard without `dates` returns each league's *nearest matchday* (weeks old or days ahead), and date ranges return 400, so the server asks for explicit days. A day is a **US Eastern** calendar day. The league of each event comes from its `uid` (`~l:700~`).
- ESPN gives postponed matches state `post` and a 0-0 score; use `phase` (`postponed`, `abandoned`, …) to tell them from results.
- Gamma caps a page of `/events` at 100 whatever the `limit`.
- One match on Polymarket is several events sharing a `gameId`: the base event plus `-more-markets`, `-exact-score`, `-player-props` and so on. **24h volume is summed across the whole group.**
- Gamma's `/events` refuses `limit > 50` without `Accept-Encoding: gzip`.
- The CLOB `prices-history` endpoint is retired (410), so probability history is built in memory from polling. It starts when the server sees a match go live.
- ESPN has no "penalty awarded" play type. It shows up in commentary text ("Penalty conceded by…" / "Penalty Celtic. X draws a foul…") and is detected there. VAR is detected from `var---*` / `deleted-after-review` types and "VAR checking" text.
- ESPN restarts the 2nd-half clock at 2700s while 1st-half stoppage time runs past it, so plays are ordered by commentary sequence, not clock.
- ESPN doesn't provide xG for most matches. The stats panel shows it only when a stat like `expectedGoals` is present.

### Match linking

Polymarket games and ESPN fixtures are linked by **normalized team names + kickoff time (±3h)**. Normalization strips accents (including ø/ß/ł), punctuation, "FC/CF/AFC/SV/…", and founding years. On top of that there is an alias map (`shared/aliases.ts`: "Man City" = "Manchester City", "Inter" = "Internazionale", "FC Cologne" = "1. FC Köln", "Racing Santander" = "Real Racing Club", …) plus Polymarket's own `alias` field. Swapped home/away is accepted.

Anything that doesn't link is listed at **`/debug/unmatched`**, with the normalized names the matcher compared. Add aliases on the admin page; they are stored in `DATA_DIR/aliases.json` and take effect immediately.

### What's on the board

Live matches always (up to 8h after kickoff), upcoming ones kicking off in the next 27h, and finished ones that kicked off in the last 14h (`server/window.ts`). A match missing from one response is kept for a few minutes.

Default leagues: Premier League, Championship, League One, La Liga, Serie A, Bundesliga, Ligue 1, Primeira Liga, Scottish Premiership, MLS, A-League, Champions League, Europa League. Many more are built in (`LEAGUES` in `server/config.ts`); switch them on with e.g. `EXTRA_LEAGUES=eng.4,eng.fa`.

### Scores and disallowed goals

The scoreboard and summary endpoints can disagree for a few seconds. A higher score is accepted at once. A lower one counts only after no reading has contradicted it for 25s; then the board drops the goal and a "Goal ruled out" VAR trigger fires (`server/score.ts`). After a restart, or an outage of more than 4 minutes, goals already scored are treated as history and don't fire.

## RedZone logic

Code: `shared/moments.ts`, `shared/redzone.ts` (pure functions, unit-tested; the engine runs in the browser so pin, skip and mute are per viewer).

**Moment score** per live match = Σ trigger weight × decay(age), with a 75s half-life, × a volume-rank multiplier (×1.5 for the biggest market down to ×1.0; ×0.9 with no market).

| Trigger | Weight | Source |
|---|---|---|
| Goal | 100 | goal play, or a score change on the scoreboard (relabelled with the scorer when the play arrives) |
| Penalty awarded | 70 | commentary text |
| VAR review | 60 | VAR play types/text |
| Red card | 50 | `red-card` or second yellow |
| Polymarket swing > 8 pts within 2 min | 40 | CLOB midpoints (catches moments ESPN reports late) |
| Shot on target / woodwork / big chance | 15 | commentary |
| 85'+ in a one-goal game or a draw | +10 | sustained while true |

**Switching rules**

- A trigger only counts once `detectedAt + stream delay` has passed, so RedZone never cuts to a moment that has not yet played out on screen. The sidebar shows what is coming and when.
- Stay at least **45s** on a match, unless a **goal** or a **penalty award** happens elsewhere; those cut immediately. Goals that land together are shown one after the other, 12s each.
- After a penalty award, stay up to 150s for the kick (recorded kicks came 79-113s after the award). Only a goal elsewhere interrupts that.
- A challenger must reach the switch threshold (25), beat the current match by 15%, and have something new since it was last shown.
- Quiet spells rotate: 75s per match, 180s with a stream. Big markets and tight finishes come up more often, half-time matches are avoided.
- **Quad-box**: a 2×2 grid when 2+ matches had a goal, penalty, VAR check or red card in the last minute. Click a tile to make it main.
- Pin (P), Skip (S / →; ignored for 2 min), Mute (M), Quad (Q), Alert sound (A, off by default). A pin is released when its match ends.

Thresholds, dwell, half-life and the goal-override window are editable on the admin page (`DATA_DIR/settings.json`).

## Whip-around and watch buttons

Code: `shared/watch.ts`, `shared/whip.ts`, `web/src/lib/player.ts`, `web/src/components/{WhipBar,WatchButton}.tsx`.

- **Watch buttons** open the official broadcaster's page, where the viewer signs in with their own subscription. Channels come from ESPN's US listings; without one, a league default is used and labelled "Usually on" or "May be on".
- **Whip-around** opens one player window from a click and then changes its address to the match that matters. On phones it shows a link to tap instead.
- **Early switching** works only when the stream runs behind our data. "I just saw it" after a goal sets a service's delay; switches then happen about 10s before the moment shows. Without a delay set, switches are late. Penalties and VAR checks switch at once and hold. It does not predict open-play goals.
- **Spoilers**: while whip-around is on, `web/src/lib/spoilers.ts` holds back scores, odds, events and details on every page until the viewer's stream has shown them.
- Peacock and Paramount+ open on a service page, so the viewer selects the match there. A broadcaster's site may disconnect the player window; the bar then offers a one-click reopen.
- Settings are kept in the viewer's browser only.

## Streams

On `/admin` (password = `ADMIN_PASSWORD`), map any match to one or more URLs you have the rights to embed:

- **YouTube**: `watch?v=`, `youtu.be/`, `/live/ID`, `/embed/ID`, `/channel/UC…/live`. These become `youtube.com/embed/…`, and mute/unmute uses the IFrame API.
- **Twitch**: `twitch.tv/<channel>` or `/videos/<id>`. These become `player.twitch.tv/?channel=…&parent=<your host>`.
- **Anything else** is loaded as a raw iframe.

Each stream has a **delay (seconds)**: how far it runs behind the data feed. To calibrate, note when a goal pops up on the board and when you see it on the stream. Mappings are stored in `DATA_DIR/streams.json`. Matches without a stream show a live data card in the RedZone player.

## Run locally

Requirements: Node **20.19+** (Vite 7 needs it) and npm.

```bash
npm install
cp .env.example .env          # set ADMIN_PASSWORD
npm run dev                   # API on :3000 (tsx watch) + Vite on :5173 (proxies /api)
# open http://localhost:5173  ·  RedZone sim: http://localhost:5173/redzone?sim=1
```

Production-style:

```bash
npm run build && npm start    # serves UI + API on :3000
```

Other scripts: `npm test` (vitest), `npm run typecheck`, and `npm run build:fixture -- out.json "Name" summary1.json …`, which builds a new simulation fixture from saved ESPN `summary` responses (see `scripts/build-sim-fixture.ts`).

Simulation notes: `fixtures/sim/europa-league-night.json` holds five real Europa League matches (recorded ESPN plays: goals, saved, missed and scored penalties, VAR-disallowed goals, a red card, late winners). They are staggered and replayed at `SIM_SPEED`× (default 15). Polymarket prices weren't recorded (that API is retired), so the sim **synthesizes** win probabilities from score, clock, red cards and pending penalties with a Poisson model. Sim matches have pretend stream delays (0–15s) so you can watch the delayed-cut logic.

## Deploy on Render

`render.yaml` defines one web service on the **free** plan: build `npm ci --include=dev && npm run build`, start `npm start`, health check `/healthz`, and `ADMIN_PASSWORD` prompted at setup.

1. Push this repo to GitHub.
2. In Render: **New → Blueprint**, pick the repo, and Render reads `render.yaml`.
3. Enter `ADMIN_PASSWORD` when prompted, then **Apply**.
4. When the deploy is live, open `https://<service>.onrender.com/healthz`, then `/`, `/redzone`, `/admin`.

Free-plan caveats: the service sleeps after 15 idle minutes (open board/RedZone tabs keep it awake, and probability history restarts on wake), and there is no persistent disk, so stream mappings, settings and aliases reset on each deploy or restart. For always-on with persistence, switch to `plan: starter`, set `DATA_DIR=/var/data`, and add a 1 GB disk mounted at `/var/data` (the commented lines in `render.yaml`).

## Environment variables

See `.env.example`. Summary: `ADMIN_PASSWORD`, `DATA_DIR`, `LEAGUES` (ESPN slugs, optional `:polymarketCode`), `EXTRA_LEAGUES`, `POLL_POLYMARKET_MS`, `POLL_PRICES_MS`, `POLL_SCOREBOARD_MS`, `POLL_SUMMARY_MS`, `SIM_SPEED`, `DISABLE_LIVE_POLLING`, `PORT`.

## Resilience

Each feed (ESPN scores, ESPN gamecast, Polymarket, Polymarket prices) has exponential backoff, capped at 5 min and respecting `Retry-After`. It applies per league or match, so one that fails doesn't stop the others; 429s, 403s and widespread failures pause the whole feed. If ESPN's all-leagues scoreboard keeps failing, the server asks league by league. The last good data is kept. When a feed misses about 3 polls, the header shows **DATA DELAYED**; hover it to see which feed and why. `/healthz` reports the same.

## Layout

```
server/   index.ts (Express, static, sim lifecycle)  config.ts  http.ts (fetch + backoff)
          hub.ts (state, linking, history, trigger detection)  score.ts (goals vs. feed lag)  window.ts (board dates)  poller.ts  sim.ts  store.ts (JSON files)
          plays.ts (ESPN play classification)  sources/{espn,polymarket}.ts  routes/{api,debug}.ts
shared/   types.ts  teams.ts + aliases.ts  moments.ts  redzone.ts  embed.ts
web/src/  pages/{Home,Gamecast,RedZone,Admin}.tsx  components/*  lib/{feed,format}.ts
fixtures/sim/   test/   scripts/
```
