<h1 align="center">dsh-dialogue-cleanup</h1>

<p align="center"><strong>English</strong> · <a href="./README.zh.md">简体中文</a></p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-dialogue-cleanup"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-dialogue-cleanup?label=npm" /></a>
  <a href="https://www.npmjs.com/package/dsh-dialogue-cleanup"><img alt="npm downloads" src="https://img.shields.io/npm/dt/dsh-dialogue-cleanup?label=downloads%20total" /></a>
  <a href="https://github.com/Winnie-0721/dsh-dialogue-cleanup/releases/latest"><img alt="GitHub release" src="https://img.shields.io/github/v/release/Winnie-0721/dsh-dialogue-cleanup" /></a>
  <a href="https://github.com/Winnie-0721/dsh-dialogue-cleanup/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/Winnie-0721/dsh-dialogue-cleanup" /></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="DeepSeek Harness >=0.4.0-0 <0.5.0-0" src="https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.4.0--0%20%3C0.5.0--0-blue" /></a>
  <a href="https://dsh-plugin.org/plugins/winnie-0721/dsh-dialogue-cleanup"><img alt="Listed on dsh-plugin.org" src="https://dsh-plugin.org/badges/listed.svg" /></a>
  <a href="https://awesome-dsh-plugin.com/p/Winnie-0721/dsh-dialogue-cleanup/"><img alt="awesome · DSH plugin" src="https://awesome-dsh-plugin.com/badge.svg" /></a>
</p>

<p align="center"><strong>Delete DeepSeek Harness sessions from the running Web GUI — without restarting, without leaving the window.</strong></p>
<p align="center">One row in the session <code>...</code> menu for a single delete, plus a bulk management page inside Settings.</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/panel.png" alt="Bulk management panel in Settings: search, project/state/kind/archive/blank filters, per-row status badges and 10 session rows" width="760" />
</p>

<p align="center">
  <a href="#quick-start"><strong>Install</strong></a> ·
  <a href="#ui-at-a-glance">Gallery</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="docs/RELEASING.md">Releasing</a> ·
  <a href="https://github.com/Winnie-0721/dsh-dialogue-cleanup/releases/latest">Releases</a>
</p>

## Why it exists

**One-line positioning: deleting a session should actually delete it.** DeepSeek Harness keeps a session
in four places at once — the live store, the workspace records, the registry leftovers
(pin / archive), and the files on disk. Removing one of them leaves a ghost row, a stale
workspace, or a directory that silently keeps occupying disk. Everything below is that
positioning made concrete:

- **One irreversible operation, implemented once.** `deleteSession` lives in the Host
  (`lib/service.js`) and is reached through two thin adapters — the HTTP contract and the slot UI —
  so the single-delete path and the bulk path **cannot drift apart**.
- **A running session is refused, not guessed at.** The Host decides `deletable` and the UI simply
  does not offer what the Host would reject. The panel never decides by itself whether something is
  safe to delete.
- **Archived sessions are still shown by default.** Archiving is *not* deleting: an archived session
  still occupies disk, so hiding it by default would hide exactly the files you came to clean up.
  (The official sidebar hides them; here it is a tri-state filter — `hide archived` / `all` /
  `archived only` — and **archived are shown by default**.)
- **Blank sessions are hidden by default** (matching the official sidebar). A blank session never
  received a message: its log holds only five initialization events (~588 bytes) with no
  `user/message` and no `session/title`, so it never had a title to show. They usually far outnumber
  real sessions (199 of 254 on one host), and listing them one-per-row is what used to fill the
  panel with `(no title)`. The official sidebar's `sessionVisible()` does
  `if (session.blank && session.id !== current) return false;`. Here it is a tri-state filter —
  `hide blank` / `all` / `blank only` — **default `hide`**; the two explicit settings exist because
  cleaning disk is this plugin's job, so blank sessions stay reachable for bulk deletion. The list
  reports `blank: { filter, total, hiddenInView }` — `total` is the whole-corpus count (like
  `archived.total`), `hiddenInView` is how many *this view* actually hid after the other filters
  ran. The count is rendered **inside the filter's own selected label**
  (`Hide blank sessions (7)`), so the number always describes the list you are looking at, and the
  state is stated in exactly one place — there is no separate notice bar repeating what the dropdown
  already says. One click switches the filter, so nothing ever looks silently lost.
- **Subagent rows are labelled.** The official sidebar hides `origin: 'subagent'` rows entirely, so
  whenever those rows do appear (kind = subagent / all) each one is explicitly badged — a subagent
  session must never look like an ordinary conversation.
- **It says what it actually did.** The result dialog reports the confirmed `deletedIds` count
  (including descendants), the number of projection-cache entries cleaned, and the audit log path
  (or an explicit `audit.ok=false` warning). Failures from the official deletion protocol keep their
  own reason verbatim.
- **Errors are semantically truthful.** HTTP 400 / 403 / 404 / 405 / 429 / 500 are used for transport
  and request errors (403 non-owner, 429 rate limit, 400 bad body). Domain-level refusals from the
  safety valve or official protocol inside a valid `/delete` call return HTTP 200 with
  `{ ok: false, error: { code, message, hint? } }` (or per-item outcomes in batch mode), never fake success.

## UI at a glance

**The bulk panel (Settings → Dialogue Cleanup)** — search by title, session id or project path, plus
project / state / session-kind / archive / blank-session filters, sort, paging and per-row badges
(`Idle` / `Running` / `Archived` / `Subagent` / `Unknown`). Running rows are not selectable. Archived
sessions are **shown by default**, while blank sessions are hidden by default (the hidden count is
rendered right inside the blank-filter selector).

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/panel.png" alt="Bulk management panel in Settings" width="760" />
</p>

**Single-session confirmation (sidebar context menu)** — triggered through the official `contextMenus`
data contribution. The overlay is a **native `<dialog>` driven by `showModal()`**, so it enters the
browser's *top layer* above Settings, with focus management and `Esc` handling that refuses to close
while busy. Clicking the scrim deliberately does **not** dismiss it.

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/confirm.png" alt="Single-session delete confirmation dialog" width="520" />
</p>

**Bulk confirmation** — selected rows are submitted as **one** `POST /delete` request (`sessionIds`).
The dialog warns that the batch continues on the server even if the browser disconnects, and never
invents a fake per-item progress bar.

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/bulk-confirm.png" alt="Bulk delete confirmation for three selected sessions" width="520" />
</p>

**Result dialog** — reports real figures from the official deletion result: sessions removed (including
cascaded descendants), projection-cache entries cleaned via the official storage domain, and the audit
log path (or an explicit audit failure warning).

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/result.png" alt="Delete result dialog showing deleted count, cache entries cleaned and audit path" width="520" />
</p>

> All four screenshots are generated from the **actual component tree and the actual CSS** by
> `scripts/render-shot.mjs` (driving the real `contextMenus` callback, row checkboxes and confirm button)
> and rasterised with headless Edge. They are not hand-drawn mockups; they are also not a photograph
> of a live GUI — see [Honest limitations](#honest-limitations).

## Quick Start

```sh
dsh plugin --profile web add dsh-dialogue-cleanup
```

1. **Single delete** — hover a session row in the sidebar, open the `...` menu and pick
   **Delete this session**. Confirming calls the official `workspaceRegistry.deleteSession` protocol
   to delete the session together with its subagent and side-conversation descendants.
2. **Bulk delete** — open **Settings → Dialogue Cleanup**. Tick rows (or *Select all deletable*),
   then delete them in one request.
3. Host-side changes need a **restart** of the DSH process; client-side changes do not (see the table
   in [docs/RELEASING.md](docs/RELEASING.md)).

> Compatible with DSH **>=0.4.0-0 <0.5.0-0** (verified on **0.4.1-alpha.1**; requires `workspaceRegistry.deleteSession`). The npm package and the GitHub Release are published together;
> versioning rules and the release chain live in [docs/RELEASING.md](docs/RELEASING.md).

## How it works

One npm package carries both halves, installed into the host per the official plugin spec:

- **Host half (repo process)** — `lib/index.js` is a Cordis function plugin exporting only
  `name` / `inject` / `apply`. It registers a single `ctx.webServer` prefix route and keeps the
  entire deletion implementation in `lib/service.js`. Filesystem removal and path containment live in
  `lib/artifacts.js`; the audit trail in `lib/audit.js`.
- **Client half (browser)** — `client.js`, a single-file bundle registered through
  `window.__ModuleLoader__.load({ id, factory })`, with **zero dependencies beyond `require("react")`**.
- **Entry points use official extension slots and data contributions:**
  - `ctx.contextMenus.register` (`id: "session.dialogue-cleanup.delete"`, `target: "session"`, `order: 700`, `afterContent: true`, `separatorBefore: true`, `danger: true`) → data contribution to the official session context menu, placed after Archive (`order: 600`); its `run` callback opens the confirmation dialog. `contextMenus` is in the client `inject` list and is required.
  - `settings.section` (`id: dialogue-cleanup`, `order: 25`, after the shipped
    `account(-10) / general(0) / models(10) / plugins(15) / agent-presets(20)`) → entry **and** panel.
    One registration is one Settings page, whose content renders in the panel's content column.
- **Because the panel lives in Settings it needs no `layout` service** and does not compete for space
  in `main` or the sidebar — one fewer optional dependency and one fewer degradation branch.
- **Overlay lives in `shell.overlay` and the stylesheet travels with the component.** The
  confirmation / result dialog registers through `ctx.slots.inject("shell.overlay", ...)` and
  renders its own `<style>` next to itself, so it works without the Settings page being open.

### The deletion sequence (official `workspaceRegistry.deleteSession`)

The plugin no longer detaches private live-store entries, runs `rm` on session history directories, or
fakes `api-session/removed` broadcasts. Deletion delegates to the Host's public
`workspaceRegistry.deleteSession(sessionId)`:

1. **Optional local safety valve** — with `requireIdleSession: true` (default), running sessions are refused first (409 `refused`); turn it off to let the official release mechanism stop them.
2. **Official deletion protocol** — checks the root and subagent lineage (`WorkspaceSessionDeleteOriginError`) and persistence capability (`WorkspaceSessionDeleteUnsupportedError`); collects subagent/side-conversation descendants; dispatches `workspace/session-stop` (stopping agents, schedule tasks and jobs, with `WorkspaceSessionReleaseTimeoutError` on timeout); reserves cross-process write locks via `reserveDeletion` (`SessionAlreadyOwnedError` if held by another process); deletes descendants before the root; removes only confirmed-gone IDs from registry/workspace state; and emits `workspace/session-deleted`.
3. **Projection-cache cleanup** — borrows the already-open official storage domain `storageDomain.get('session_projcache').table('sessions')` and calls `deleteMany` on all confirmed `deletedIds` (including cascaded descendants), removing both in-memory table rows and on-disk JSON files. It never opens or closes the domain of the host. Only when the domain is unavailable does it fall back to guarded file deletion (covering all `deletedIds`, with alternate-spelling guards and symlink/real-path checks). In a batch, cache cleanup runs once over the de-duplicated `deletedIds` union after the loop.
4. **Write an audit line** — `<DSH_HOME>/logs/dialogue-cleanup.jsonl`.

**Error mapping**: official error classes map to `origin-refused` (409), `unsupported-backend` (409), `release-timeout` (409), `session-owned` (409), `delete-failed` (500); an unknown session maps to an idempotent `noop` (`nothingDeleted: true`). The plugin never emits `api-session/removed` manually. Deleting a session that is not resident in memory does not make the host emit `api-session/removed` (only its workspace membership is removed), which otherwise leaves the row in the client's session catalog under "Ungrouped". After a successful delete, the client therefore calls the host's official client `sessions.refresh()` to pull a fresh session baseline and remove ghost rows, and force-refreshes this plugin's panel list.

**Permissions & origin**: all three routes (`delete`, `list`, `status`) require `peer.principal.kind === 'owner'` in addition to origin checks (non-owner gets 403 `forbidden`), and `POST /list` parses its JSON body.

### Batch results and retry

Batch deletion is per-item and never rolls back the whole batch. Fields in the response:

| Field | Meaning |
|---|---|
| `requested` / `duplicates` / `total` | submitted count / duplicate ids removed / items actually processed |
| `ok` / `fail` | items that succeeded (including `noop` and degraded) / items that failed |
| `complete` / `degraded` / `noop` / `partial` | **counts** (not booleans) of fully clean items / degraded items / noop items (`partial` is an alias of `degraded`) |
| `allComplete` | boolean: `true` only when every submitted item succeeded with zero degradations and zero noops |
| `deletedCount` / `cacheFiles` | total sessions deleted across the batch (including descendants) / projection-cache entries removed by batch cleanup |
| `outcomes[]` | per-item `outcome` (`deleted` / `noop` / `refused` / `blocked` / `failed`), `complete`, `retryable`, `error` |
| `retry[]` | **only the ids worth retrying**; already-deleted, `noop`, `origin-refused`, `unsupported-backend` and `cleanup-unavailable` ids are excluded |

**How to retry**: submit `retry` verbatim as the next `sessionIds`. Running-session refusals should be
retried only after stopping the session. For `origin-refused` (a subagent whose parent still exists),
deleting the parent resolves the lineage constraint.

Legacy keys `confirmInUi` and `clearRegistryRecords` were retired (neither affected behavior). Old `cordis.patch.yml` files still containing them are stripped on load with a deprecation warning instead of failing startup; the settings form no longer shows them.

## HTTP contract

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api-ext/dialogue-cleanup/delete` | `{ "sessionId": "..." }` → delete one; `{ "sessionIds": [...] }` → delete many (the Host runs the same `deleteSession` per id and returns a per-id result) |
| `POST`/`GET` | `/api-ext/dialogue-cleanup/list` | session rows with `deletable` / `blockedReason` / `classification` / `titleState` (`POST` accepts a JSON filter body with `query` / `project` / `running` / `archived` / `blank` / `kind` / `page` / `pageSize` / `sort`) |
| `GET` | `/api-ext/dialogue-cleanup/status` | capabilities, config, runtime paths |

Envelope: `{ ok: true, value }` / `{ ok: false, error: { code, message, hint? } }`.

Each `/list` row carries `titleState`, which distinguishes the four reasons `title` can be
empty. Collapsing them into one "untitled" label is what made a whole screen look broken:

| `titleState` | Meaning | Retry helps? |
|---|---|---|
| `ready` | the title is present | — |
| `blank` | `blank: true` — the session never received a user message (init events only) | no, it should never have had one |
| `empty` | the session has content, but the host answered that there is genuinely no title (e.g. a subagent session that only ran `turn/start` → `turn/end`) | no |
| `unread` | the session has content, but the title was not read this time (outside `titleLimit`, or the read failed) | yes |

`empty` is backed by a `titleConfirmed` set that only accepts ids the host **answered for**
successfully, so a budget miss or a failed batch can never masquerade as "there is no title".
The client renders three distinct placeholders from this, and prints the session id for both
`empty` and `unread` rows (both are real sessions, and deletion is irreversible) while staying
silent for `blank` rows (199 of 254 on a measured profile — a wall of UUIDs would bury the real ones).

## Configuration

All tunables live in the plugin `Config` (`lib/config.js`), so a user's patch layer survives
upgrades. A matching override **replaces the whole `config`** — write every field you care about.
`Config` is a native `@deepseek-ai/schemastery` `Schema.object` (a real dependency in
`package.json`), because DSH 0.3's `dsh-client-modules` introspects it as a Schemastery node
(`type` / `dict` / `meta`) on every activation — a hand-written schema look-alike crashes the Host
with `client-modules: object schema has no dict`. All fields are plain (non-volatile) config.

| Key | Default | Meaning |
|---|---|---|
| `maxBodyBytes` | `65536` | request-body ceiling (upstream: 1 MiB) |
| `readTimeoutMs` | `10000` | body-read timeout (upstream: none) |
| `audit` / `auditPath` | `true` / `null` | audit log; `null` → `<DSH_HOME>/logs/...` |
| `auditMaxBytes` | `4194304` | audit rotation threshold (4 MiB); `0` disables rotation |
| `auditRotateKeep` | `3` | rotated files kept (excluding the current one) |
| `rateLimitPerMinute` | `60` | per-minute delete **request** budget (a batch counts once); `0` disables |
| `requireIdleSession` | `true` | safety valve refusing running sessions first; turn off to let the official protocol stop/release them |
| `matchAlternateIdSpelling` | `true` | probe the other `session-` spelling, guarded |
| `removeProjectionCache` | `true` | also drop the derived projection cache |
| `protectPinned` | `true` | pinned-session protection: pinned roots refuse deletion and cannot be checked in the panel; pin state unreadable also refuses (fail-closed) |
| `titleCacheTtlMs` | `300000` | title-fold cache TTL; `0` disables |
| `titleFetchConcurrency` | `8` | shard concurrency when folding titles |
| `titleLimit` | `100` | read budget per page for uncached/stale titles; already-cached titles are still filled at zero IO (`0` skips disk reads while cached titles still show) |
| `titleSearchLimit` | `40` | separate title-read budget for keyword search (independent of `titleLimit`); uncached rows beyond it are reported in `titles.truncated` and shown in the footer |
| `runningProbeTtlMs` | `1000` | Legacy setting. Positive values share a batch snapshot for at most 2 seconds (re-probed once stale). `0` probes each item. Single deletes always probe fresh state. |

## Honest limitations

These are **measured** against the live runtime and differ from what the upstream package assumes.
They are reported truthfully rather than papered over:

- **Requires the official deletion protocol.** `engines.dsh` is `>=0.4.0-0 <0.5.0-0` and `workspaceRegistry.deleteSession` must exist. If missing, the plugin refuses with `cleanup-unavailable` instead of touching private stores or deleting directories manually.
- **Default running-session guard.** `requireIdleSession` defaults to `true`. When turned off, the official `workspace/session-stop` flow stops agents, schedule tasks and jobs. Cross-process write locks are reserved by the official `sessionPersistence.reserveDeletion`; if another process (e.g. another CLI) holds the lock, `SessionAlreadyOwnedError` is thrown before any state changes.
- **Persistence backend support.** Backends that report `capabilities().delete === false` (such as SQLite with shared history segments) are refused with `unsupported-backend` (409) rather than reporting a false success.
- **Projection-cache cleanup guards.** In domain-table mode, `deleteMany` removes confirmed `deletedIds` plus only those alternate `session-` spellings that exist in the table and are not persisted sessions. In file-fallback mode, alternate spellings are skipped when the session corpus cannot be read. Symlinks and out-of-root real paths are never deleted.
- **Quick-clean presets (CLEAN-01).** Six chips above the filter bar (Blank, Archived ≥30d/≥90d, Project archived, Inactive ≥30d/≥90d) switch the candidate view only — never auto-select, and always clear the current selection when switched or exited. Editing any normal filter/search exits the preset explicitly. Presets exclude running, pinned (or pin-unknown), and unknown-identity rows; age thresholds treat missing activity timestamps as ineligible and never fall back to 'old'; Project-archived requires a selected project. The delete endpoints themselves are unchanged.
- **Pinned protection & cascade preview.** Pinned rows show a badge and cannot be checked; the server re-reads `pinnedSessionIds` before deleting (`pinned` / `pinned-unavailable` errors without calling the official API). Confirmation dialogs call read-only `POST /preview`, which computes expected descendants strictly by official `origin: subagent | side` rules (regular forks are listed as non-cascade and never counted as deleted), collapses parent+child double-selection into maximal roots, and disables confirmation until preview succeeds with at least one valid root. Preview never writes audit or deletes anything.
- **Fresh running probes for deletion.** Single deletes probe fresh state. A batch snapshot is reused for at most 2 seconds before being re-fetched (`runningProbeTtlMs: 0` re-probes every item). With `requireIdleSession` enabled, if running state is unknown (`sessionController.list` and `agents.get` both unavailable), deletion refuses with `probe-unavailable` (retryable batch failure) rather than assuming idle. Audit writes verify ancestor `realpath` containment and reject symlinks (preventing `DSH_HOME` escape via junctions), and serialize size-check + rotation + append on one queue.
- **The screenshots are real render output, not a live-GUI photograph.** They come from the actual
  component tree + actual CSS, rasterised headless; the theme tokens are pinned to a light theme and
  the row data is a demo fixture. What the panel looks like inside a running GUI with the real theme
  has not been captured here.

## Development and acceptance

```sh
# Install the one runtime dependency (@deepseek-ai/schemastery, pinned by package-lock.json)
npm ci --no-audit --no-fund

# Full gate: node --check + migration/contract/render/release regression suites
node scripts/run-tests.mjs

# Official deletion-protocol isolated verification (temp npm deps + temp DSH_HOME)
npm run verify:official:ci

# Release gate only (no version change, no packing, no publishing)
pwsh -File scripts/release.ps1 -LocalOnly

# Regenerate the four documentation screenshots from the real component tree
node scripts/render-shot.mjs

# Manual helper scripts (not in default CI)
npm run bench:list          # synthetic list benchmark
npm run bench:real          # benchmark against a running host (DC_BASE)
npm run verify:official     # isolated official-host acceptance (requires local DSH install)
```

> Do not use `node --test "test/**/*.test.mjs"`: **glob expansion needs Node 22+**, while
> `engines.node` declares `>=20`. On Node 20 that command fails outright with
> `Could not find '.../test/**/*.test.mjs'`. `scripts/run-tests.mjs` enumerates
> `test/*.test.mjs` itself and hands the list to `node --test`, so all three Node versions
> and both platforms behave identically (covered by CI).

The suites are currently **288 tests across 20 files** (some platform-specific symlink cases may skip without privileges; counts above the CI floor `MIN_TESTS=260` / `MIN_TEST_FILES=20` are asserted in CI):

| Suite | Covers |
|---|---|
| `contract.test.mjs` | the host ↔ client contract and slot declarations (largest suite) |
| `service.test.mjs` | `deleteSession` end-to-end behaviour and refusals |
| `fault-injection.test.mjs` | **per-step fault injection**: disk / memory / workspace / audit / announce each failing must not be reported as complete success; includes the §4.1 pre-delete re-check race, §4.2 observable identity-query failure, §4.3 observable link skipping, the alternate-spelling red line, and junction escape (static + race) |
| `isolated-integration.test.mjs` | **destructive integration in isolation**: full side-effect cleanup, running sessions untouched, a real child process SIGKILLed mid-run then re-run, batch partial success then retry |
| `batch-semantics.test.mjs` | batch semantics: de-duplication, distinguishable `deleted`/`noop`/`refused`/`blocked`, exact `retry` list, `allComplete` |
| `audit.test.mjs` | audit log: field minimisation, truncation, rotation (without truncating the log being written), concurrency, unwritable/out-of-root paths, disabled, config bounds |
| `perf-regression.test.mjs` | query-performance semantic guards: cold vs warm results identical field by field, no duplicate title reads within one request, N concurrent requests read once, failures recoverable, metrics never leak titles or `cwd` |
| `client.test.mjs` | registration surface, `contextMenus` contributions, ids, no-cross-package requires |
| `http-integration.test.mjs` | **real `node:http` end-to-end**: `POST /list` body filtering, limit/timeout JSON 400 (no `ECONNRESET`), non-owner peer 403 |
| `render.test.mjs` | components **actually rendered** through a React stand-in; the four `titleState` placeholders must be pairwise distinguishable, `empty` must not reuse `unread`'s wording, every defaulted filter value (`archived` / `kind` / `blank`) must actually reach the request URL — a dropdown that only changes local state looks perfectly fine and filters nothing — and the blank-session count must live **inside the dropdown's own label** (one place, `hiddenInView`, no duplicate notice bar) |
| `artifacts.test.mjs` | path containment, symlink refusal, alternate-spelling guards, `isRealPathInside` positive and negative |
| `session-id.test.mjs` | id validation (no separators or dots) |
| `eol.test.mjs` | line endings, and that every tracked file is git-declared `eol=lf` |
| `release-workflow.test.mjs` | the OIDC publishing structure (**reverse assertion**: `pack-release.yml` must not contain its own publish steps) |
| `ps-script.test.mjs` | PowerShell 5.1 BOM / encoding pitfalls |
| `project-identity.test.mjs` | a row's project identity is **one field**: display, filtering and the dropdown are all derived from it (cwd when present, else the workspace path); case/separator variants collapse into one option |
| `transaction-boundary.test.mjs` | delete × concurrency boundaries: a title read in flight, a batch with one refused and one malformed id, audit in flight / failing, and the three projection-cache states (normal / symlink fail-closed / root path anomaly) |
| `regression-audit-round2.test.mjs` | **round-2 audit and cache/title guards**: body-read timeout without `unref`, domain-table `deleteMany` covering all `deletedIds` and batch-merged cleanup, `noop` audit receipt, cache-first title budget and `titleLimit: 0` search budget, `runningProbeTtlMs: 0` strict re-probe, in-flight request coalescing, fail-closed owner peer check and non-retryable `cleanup-unavailable` / `origin-refused` |
| `classification.test.mjs` | session **classification** is three-state: a row seen only in the summary path must come back as `unknown`, never as `main`; evidence only accumulates (a missing field is not a counter-proof); plus a handler-level case pinning `GET /list?kind=unknown` through the HTTP whitelist |
| `host-client-modules-compat.test.mjs` | `Config` must be a native Schemastery node: mirrors `dsh-client-modules`' `topFields` / `hasSyncedFields` and `dsh-settings`' `new Schema(toJSON())` round trip, and keeps a negative control proving the old hand-written schema shape still throws `object schema has no dict` |

Two of these exist because the corresponding bug actually shipped and was caught afterwards:

- **`eol.test.mjs`** — the first release produced *different bytes* from CI (`pnpm pack`) and from
  local (`npm pack`): `icon.svg` and `LICENSE` were CRLF in CI, because `.gitattributes` declared
  only `* text=auto` and the GitHub Windows runner defaults to `core.autocrlf=true`. The first
  version of this test **missed it** (it scanned a hardcoded extension list, so `*.svg` and the
  extension-less `LICENSE` were invisible); it now sweeps every **git-tracked** file and reads the
  **effective** attribute via `git check-attr`. Fixing it also caught `.gitignore`.
- **`release-workflow.test.mjs`** — the OIDC trust is bound to a **workflow filename**, and writing
  the publish steps a second time is exactly the bug that broke that other repository's releases
  twice. See [docs/RELEASING.md](docs/RELEASING.md).

## Repository layout

| Path | Contents |
|---|---|
| `lib/index.js` | `apply(ctx, config)` — assembles and registers the host routes |
| `lib/service.js` | `deleteSession` — the single deletion implementation |
| `lib/presets.js` | `expandPreset` / `matchesPresetRules` — quick-clean preset expansion & safety rules |
| `lib/host.js` | Host capabilities, running state and archive metadata |
| `lib/session-list.js` | Session snapshots, filters, pagination and title caching |
| `lib/batch.js` | Batch deduplication, shared projection cleanup and outcome totals |
| `lib/artifacts.js` | guarded projection-cache fallback removal + path/symlink containment |
| `lib/http.js` | same-origin checks, body limits, status codes |
| `lib/config.js` | `Config` schema + defaults |
| `lib/audit.js` | JSONL audit trail |
| `client.js` | the web client half: slot registrations (menu row + confirm overlay + settings section) |
| `cordis.patch.yml` | inserts the host half, `inject: [webServer]` |
| `.github/workflows/` | `pack-release.yml` (tag → gate → pack → GitHub Release) and `publish-npm.yml` (**the only** npm-publish implementation, triggered by the same tag push in parallel — never invoked via `workflow_call`) |
| `docs/RELEASING.md` | version rules and the release chain |
| `scripts/release.ps1` | version bump + gate (+ CI pack/release) |
| `scripts/render-shot.mjs` | regenerates the documentation screenshots |
| `test/` | the regression suite |
| `docs/archive/CHANGELOG-historical.md` | older changelog entries (excluded from npm package) |

## License

MIT
