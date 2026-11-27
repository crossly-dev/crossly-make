# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-11-27

### Added

- Make custom app definition in the Make Apps Editor layout (`makecomapp.json` + `src/`).
- `crossly` connection: Personal Access Token, validated with `GET /v1/me`.
- 21 instant triggers, one per Crossly webhook event (sales, orders, refunds, returns, listings, stock, offers, messages, connections, automations), each registering and removing its own Crossly webhook.
- 18 action and search modules over listings, inventory, orders, sales, offers and the account, plus a universal "Make an API call" module.
- RPCs for listing, inventory item, order and pending offer pickers.
- `scripts/generate.mjs` (regenerates everything from the public OpenAPI spec) and `scripts/validate.mjs` (zero-dependency structural check), both run in CI.
