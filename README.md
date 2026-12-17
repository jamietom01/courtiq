# COURTIQ

COURTIQ is a responsive basketball research dashboard and NBA player-statistics prototype. It runs on Node.js 20+ with `npm start`.

## Current data integrations

- ESPN public endpoints power NBA player search, player game logs, season statistics, scoreboard data, and injury data.
- ESPN responses are unofficial public-feed data and may change without notice; they are not a licensed or guaranteed-availability data contract.
- BALLDONTLIE remains an optional integration for supported directories and other plan-dependent endpoints. A BALLDONTLIE API key is not required for the ESPN player-search and game-log routes.
- The server includes short-lived caching and request sharing to reduce repeated upstream calls.

## Statistics and accuracy

- Player game logs and season averages are derived from provider responses. When official season averages are missing, the app may calculate averages from the available game-log rows.
- Missing or incomplete provider data must be labeled unavailable; the app must not invent player statistics or hit rates.
- Historical backtests, predictive accuracy, live odds, and player-prop market coverage must be independently validated before being represented as production-grade.
- Do not treat illustrative sample evaluations as real betting performance or guaranteed outcomes.

## Run locally

1. Install Node.js 20 or newer.
2. Run `npm start`.
3. Open the local address printed by the server.

No BALLDONTLIE key is required for the ESPN public-data routes. Add a BALLDONTLIE key only if you intend to use its optional endpoints and have the required provider plan.

## Deployment

The app can be deployed as a Node.js service with `npm start`. The production Railway environment is managed separately from this repository; a successful GitHub commit or CI run does not by itself confirm a production deployment.
