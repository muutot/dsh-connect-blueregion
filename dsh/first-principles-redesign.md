# First-principles redesign

## Essence

The plugin's job is to keep a secret-backed account pool usable as one OpenAI-compatible provider: pick a healthy key, stop at configured credit limits, expose usage and panel data without leaking keys, and stay understandable as features grow. The redesign separates facts (accounts, limits, usage payloads) from decisions (rotation, quota enforcement, presentation) so each can be tested and replaced independently.

## Module ownership

- `lib/pool.js`: durable API-key accounts, rotation state, masking and persistence. It is the only owner of raw key storage.
- `lib/quota.js`: per-account credit windows and proactive exhaustion decisions.
- `lib/gateway.js`, `lib/usage.js`: transport and per-key usage normalization/aggregation.
- `lib/usage-cache.js`: one reusable `CacheState` abstraction for TTL, generation-based invalidation, in-flight coalescing, version guards and stale-preserving refreshes. Generations and keys never contain raw API keys.
- `lib/index.js`: DSH wiring only; owns provider registration, commands, HTTP routes and composition of summary/panelData caches.
- `panel/js/*`: host-side rendering and user settings; consumes the HTTP contract instead of duplicating secrets.

## Data flow

1. Settings/pool changes update account or limit state; `lib/index.js` invalidates both usage caches.
2. `/summary` loads through the summary `CacheState`; incomplete credit data keeps the prior complete snapshot and marks it stale.
3. `/summary/refresh` forces a new load with a version guard, so late responses from a superseded refresh cannot overwrite current state.
4. `/panel-data` loads through a second `CacheState` instance with a key of `window + account id`; a missing account still fails explicitly.
5. The panel receives already aggregated, non-secret JSON. Raw keys leave the process only as Authorization headers on outbound gateway requests.

## Migration phases

- **P0 delivered**: external contract inventory and behavior baseline (38 smoke tests).
- **P1 delivered**: account pooling, quota guard, settings/sidebar slots and local panel routes.
- **P2 delivered**: server-aggregated panel data with per-account scoping.
- **P3 delivered**: unified summary/panelData caching in `lib/usage-cache.js`, secret-free cache generations, in-flight coalescing, version guards and stale preservation.
- **P4 delivered**: DSH command ownership in `lib/dsh-commands.js`, HTTP route ownership in `lib/http-router.js`, and frontend/backend alignment through `lib/chat-translate.js`.
- **P5 delivered**: the JavaScript config contract lives in `lib/config.js`; `lib/index.js` re-exports it and reads normalized config values from it.
