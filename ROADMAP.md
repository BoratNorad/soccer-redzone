# Later ideas

Not started. Saved so they aren't lost.

## Kalshi and Polymarket positions
- Show open positions, cost and live profit/loss on each match.
- Give matches with a position priority in RedZone; show what a goal did to the position.
- Kalshi and Polymarket prices side by side; order book depth; large trades; faster price moves as an early signal.
- Order: positions, then Kalshi prices, then RedZone priority.
- Polymarket (international): `GET https://data-api.polymarket.com/v2/positions?user=<wallet>`, documented as needing no key.
- Kalshi: `GET /portfolio/positions` with a signed API key. Polymarket US: separate API with its own key (seen in third-party docs only).
- Read only, never place orders. This site and repo are public: positions go behind a login, keys live only in Render's private settings, never in code.
- To confirm first: whether read-only Kalshi keys exist, which Polymarket product is used, and network access to both APIs. Neither positions API has been tested.

## SportsZone (several sports)
- Split the switching engine from the soccer-specific triggers.
- Score moments by win-probability change, game closeness and time left, so sports are comparable.
- Add one very different sport first (NFL or NBA), then others, with favorite sports and teams.
- `redzone-cfb` has a working whip-around and broadcaster links to reuse.
