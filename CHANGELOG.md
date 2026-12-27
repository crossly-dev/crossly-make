# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- Output interfaces regenerated again from the current public OpenAPI spec (the CI spec-drift check was failing).

## [0.1.1] - 2026-11-30

### Fixed

- **Add tracking to an order**: `carrier` is required (the API refuses a request without one) and is a dropdown of common carriers that also takes a custom value; the `trackingUrl` field is gone (the API never stored it); new optional `labelCost` (dollars, counted in net profit); spaces are removed from the tracking number.
- **Create / Update an inventory item**: removed `defaultDescription` and `defaultPrice`. Inventory items have no description or price (migration 0196 dropped both and the API ignores them); set them on the listing.
- **Instant triggers**: removing a trigger no longer errors when its Crossly webhook was already deleted (a `404` on detach counts as success).

### Changed

- Output interfaces regenerated from the current public OpenAPI spec (the CI spec-drift check was failing).

## [0.1.0] - 2026-11-27

### Added

- Make custom app definition in the Make Apps Editor layout (`makecomapp.json` + `src/`).
- `crossly` connection: Personal Access Token, validated with `GET /v1/me`.
- 21 instant triggers, one per Crossly webhook event (sales, orders, refunds, returns, listings, stock, offers, messages, connections, automations), each registering and removing its own Crossly webhook.
- 18 action and search modules over listings, inventory, orders, sales, offers and the account, plus a universal "Make an API call" module.
- RPCs for listing, inventory item, order and pending offer pickers.
- `scripts/generate.mjs` (regenerates everything from the public OpenAPI spec) and `scripts/validate.mjs` (zero-dependency structural check), both run in CI.
