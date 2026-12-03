# goto-sms

Live: v0.4.0 (2026-12-02) — login hook (`createGoToSms({ allowLogin })`): decides which GoTo accounts may connect, before anything is stored; requires Node 22+ (published via tag workflow + trusted publishing, provenance)

## What This Is

`@oneofthegeeks/goto-sms`: an unofficial Node/TypeScript npm package for sending and receiving GoTo Connect SMS. Design: `docs/superpowers/specs/2026-10-27-goto-sms-design.md`.

## Stack

Node >= 22 (`engines`; CI matrix 22/24). TypeScript (strict, NodeNext), tsup (ESM+CJS+dts), tsx for tests, oxlint (type-aware) + prettier. npm workspaces: `setup-ui` (plain-TS setup page, esbuild-inlined to one HTML file) and `packages/node`. express is a peer dep (loaded lazily).

## Local Development

```sh
npm install
npm run typecheck && npm run lint && npm test && npm run build
```

## Testing

- Unit/contract suites: `npm test` (`node:test` via `tsx --test` in `packages/node/test`; builds setup-ui first). They run against an in-process fake GoTo (`test/helpers/fake-goto.ts`); nothing touches real GoTo.
- Browser e2e: `npm run e2e` (= `npx playwright test`) drives `examples/express-app` against the fake GoTo.
- C1-C23, C26-C31 (calls) and C32-C37 (login hook) map to test names in `contract/conformance.md`; keep it in sync when renaming tests.
- e2e runs the example app twice: `:4011` plain, `:4012` with `WATCH_CALLS=1` set up from env; the fake CLI's `POST /__calls/refuse` / `/__calls/allow` make GoTo refuse the call reports.

## Deployment

Library, no Docker/Poppy. Release: bump `packages/node/package.json` version + a `CHANGELOG.md` row (via PR), then push tag `vX.Y.Z` -> publish.yml waits for the maintainer's approval (GitHub environment `npm`) -> npm via trusted publishing (OIDC, provenance) + GitHub release with the setup-ui zip. publish.yml fails if the tag != package version and skips npm if that version already exists.

- `main` ruleset: changes only by PR with green `ci (22)`, `ci (24)` + `e2e` (squash-only; branches auto-delete); no force-push/deletion; 0 approvals (solo). Direct pushes to main are rejected — branch first.
- `v*` tags are immutable (no move/delete, no bypass) — a wrong tag means a new version, not a re-tag.
- Manual npm publish (only needed if trusted publishing breaks) uses passkey web-auth: run it in a real terminal pane, not Claude's `!` (no TTY).

## Key Files

- `packages/node/src/client.ts` - `createGoToSms` facade and options
- `packages/node/src/server/express.ts` - Express router; `handlers.ts` - framework-free `(req, res)` handlers for `contract/http.md`
- `packages/node/src/inbound/calls.ts` - `CallWatcher` (`watchCalls`): polls GoTo's call reports, emits `on('call')`; a port of aiogotoconnect's `sms/inbound/calls.py`
- `packages/node/src/login-gate.ts` - `LoginGate` (`allowLogin` hook: identity lookup, fail closed) + `tokenUserId`; used by `oauth.ts` in `finishConnect`, `seedFlight` and `checkStoredLogin` (startup, from `client.ts`), never on refresh
- `packages/node/src/types.ts` - shared types (`InboundCall`), `VERSION`; `errors.ts` - error classes; `index.ts` - public exports
- `packages/node/scripts/embed-setup.mjs` - embeds `setup-ui/dist` into the generated (gitignored) `setup-html.generated.ts`
- `packages/node/tsup.config.ts` - build; injects `__VERSION__`
- `setup-ui/` - the shared static setup page: `src/app.ts` (five-step stepper + manage view, plain TS), `index.html`, `styles.css`
- `contract/` - `http.md` (endpoint spec, "Calls" section), `conformance.md` (C1-C23, C26-C31, C32-C37 to tests)
- `e2e/` - Playwright test; `examples/express-app/` - runnable demo
- `.github/workflows/` - `ci.yml`, `publish.yml` (tag `v*`, `npm` environment)

## Gotchas

- Imports use `.js` extensions (NodeNext); tsx resolves them to `.ts`.
- `VERSION` is `'dev'` under tsx, the package.json version in built output.
- Lint needs `oxlint-tsgolint` alongside `oxlint`.
- `src/server/setup-html.generated.ts` is gitignored, written by `scripts/embed-setup.mjs` (pre
  typecheck/test/build): the real page if `setup-ui/dist` exists, else a stub. Run `npm run build`
  after changing setup-ui.
- The setup page must use relative URLs only (`api/status`); a test enforces it.
- Publish and `npm run build` must run from the repo root: it builds setup-ui before packages/node, otherwise the package embeds a stub page.
- `prelint`/`typecheck` run the embed step, so a fresh clone lints without a prior build.
- Package `LICENSE` is a copy of the root one (npm ships it from `packages/node`).
- Calls (`watchCalls`): `calls.ts` and aiogotoconnect's `calls.py` share constants, store keys (`calls:cursor|since|seen|error`) and store formats; change both or neither, and write any difference into `contract/http.md`.
- A look does nothing (no request, no state) until an `on('call')` handler is registered; `callPollIntervalMs` under 1000 or not finite resolves to 120000 (a bad value makes `setInterval` fire every 1 ms; `pollIntervalMs` is not guarded yet).
- `on('call')` handlers are awaited one at a time and the call is saved as seen only after they return (message handlers are not awaited); `close()` waits for a look in flight.
- Caller numbers and caller ID names never go in a log line at info or above, the status payload or the page (C31).
- With `watchCalls` off: no call-report request, no `calls` status key, `requiredScopes` unchanged (C26). The page shows its Calls row only when `status.calls` exists.
