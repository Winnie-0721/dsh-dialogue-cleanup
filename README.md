<h1 align="center">dsh-dialogue-cleanup</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-dialogue-cleanup"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-dialogue-cleanup?label=npm" /></a>
  <a href="https://www.npmjs.com/package/dsh-dialogue-cleanup"><img alt="npm downloads" src="https://img.shields.io/npm/dt/dsh-dialogue-cleanup" /></a>
  <a href="https://github.com/Winnie-0721/dsh-dialogue-cleanup/releases/latest"><img alt="GitHub release" src="https://img.shields.io/github/v/release/Winnie-0721/dsh-dialogue-cleanup" /></a>
  <a href="https://github.com/Winnie-0721/dsh-dialogue-cleanup/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/Winnie-0721/dsh-dialogue-cleanup" /></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/Winnie-0721/dsh-dialogue-cleanup?label=License&amp;color=yellow" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="DeepSeek Harness >=0.4.0-0 <0.5.0-0" src="https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.4.0--0%20%3C0.5.0--0-blue" /></a>
</p>

<p align="center">
  <a href="https://dsh-plugin.org/plugins/winnie-0721/dsh-dialogue-cleanup"><img alt="Listed on dsh-plugin.org" src="https://dsh-plugin.org/badges/listed.svg" /></a>
  <a href="https://awesome-dsh-plugin.com/p/Winnie-0721/dsh-dialogue-cleanup/"><img alt="awesome · DSH plugin" src="https://awesome-dsh-plugin.com/badge.svg" /></a>
  <a href="https://www.dsh.so/artifact/dsh-dialogue-cleanup/?ref=badge"><img alt="dsh.so risk" src="https://cdn.dsh.so/badge/dsh-dialogue-cleanup.svg" /></a>
</p>

<p align="center"><strong>English</strong> · <a href="./README.zh.md">简体中文</a> · <a href="./docs/README.md">Docs index</a></p>

<p align="center"><strong>Delete DeepSeek Harness sessions cleanly, safely, and from the window you are already in.</strong></p>
<p align="center">One item in the official session menu for single deletes, plus a refined bulk-cleanup page in Settings.</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/panel.png" alt="Dialogue Cleanup settings panel with quick presets, search, project selector and session list" width="820" />
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="#gallery"><strong>Gallery</strong></a> ·
  <a href="#features"><strong>Features</strong></a> ·
  <a href="#architecture"><strong>Architecture</strong></a> ·
  <a href="#http-contract"><strong>HTTP API</strong></a> ·
  <a href="#configuration"><strong>Config</strong></a> ·
  <a href="docs/README.md"><strong>Docs</strong></a> ·
  <a href="docs/RELEASING.md"><strong>Releasing</strong></a>
</p>

---

## Why it exists

Deleting a session should mean **actually deleting it** — not leaving a ghost row, a dangling workspace
reference, a lingering cache, or an undeleted folder on disk. DeepSeek Harness stores a conversation across
live memory, workspace records, registry state (pins / archive), and persisted logs.

`dsh-dialogue-cleanup` delegates every destructive step to the official
`workspaceRegistry.deleteSession(sessionId)` protocol, then cleans derived projection caches and records
an honest audit line. It never touches private live stores, never `rm`s session log directories by hand,
and never fakes `api-session/removed` broadcasts.

## Features

| Area | What it does |
|---|---|
| **Official deletion only** | Delegates lineage checks, write-lock reservation (`reserveDeletion`), descendant collection and `workspace/session-stop` to `workspaceRegistry.deleteSession`. Subagent and side-chat descendants (`origin: subagent` / `side`) are removed; ordinary forks are kept. |
| **Single & bulk share one path** | Sidebar `...` menu item and Settings panel both reach the exact same `service.deleteSession` on the Host. |
| **Cascade impact preview** | Every confirmation dialog calls read-only `POST /preview` first and shows expected root count, cascade descendants, skipped items and non-cascade branches before allowing confirmation. |
| **Pinned-session protection** | Pinned rows show a badge, cannot be checked, and are re-checked on the server before deletion (`pinned` / `pinned-unavailable` refusals; toggle `protectPinned`). |
| **Running-session guard** | Host probes running state fresh; single deletes never use stale caches, batch snapshots refresh after 2 seconds, and unknown running state refuses with `probe-unavailable` when `requireIdleSession` is on. |
| **Quick clean presets** | Six one-click views (Blank, Project archived, Archived ≥30d/≥90d, Inactive ≥30d/≥90d) filter candidates without auto-selecting anything. Switching presets clears your selection; normal filters or search exit presets explicitly. |
| **Compact filter toolbar** | Search by title / ID / path, project dropdown, and a collapsible **Filters** drawer (state, kind, archive, blank sessions with live hidden count, pins). Running, pinned and unknown-identity items are excluded from recommended presets. |
| **Storage size view** | Toggle **Show size** or sort by **Largest size** to see physical log sizes from official persistence (`sizeBytes`). Default list reads zero extra size metadata; unknown sizes show `—` (never fake `0`) and sort last. |
| **Sidebar stays in sync** | After deletion the client calls the official client `sessions.refresh()` and refreshes the panel, eliminating ghost rows under "Ungrouped". |
| **Honest results & audit** | Reports real `deletedIds` (including descendants), projection-cache entries cleaned and audit status. Batch results separate `complete`, `degraded`, `noop` and `retry[]`, never reporting partial failures as full success. |

## Gallery

> The screenshots use the plugin components and CSS rendered in Edge with sample sessions and a fixed light theme.
> The opening image uses a 920 CSS pixel panel. The settings example below uses a 560 CSS pixel content area at 150% scale.

### 1. Panel overview

Clean top-level layout: segmented quick presets, search + project selector + collapsible **Filters** button,
and a unified list card with tri-state **Select all deletable on this page** and sort selector in its header.
Badges distinguish `Idle`, `Running`, `Archived`, `Pinned`, `Subagent`, `Side chat` and `Unknown`.
Archived sessions are **shown by default** (archiving is not deleting); blank sessions are hidden by default
and the hidden count is shown inside the blank filter label.

At 520 CSS pixels and above, search, project selection, and filters share one row. Hover over an abbreviated preset to see its full label.

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/settings.png" alt="Settings at 560 CSS pixels with size statistics off by default" width="592" /></p>

### 2. Multi-select with instant bulk bar

Selected rows are highlighted, protected rows (running or pinned) keep their checkboxes disabled,
and the header exposes **Selected N · Clear selection · Delete selected** while selection is restricted to the current page.

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/selected.png" alt="Multiple sessions selected with bulk action bar visible" width="780" /></p>

### 3. Storage size view and largest-first sorting

**Show size** keeps the current page and sort order. The list header shows the known log sizes
for the page and selection, with separate counts for unknown sizes. Bars compare each log to the largest one on the page.
[See the compact settings view with sizes enabled](docs/assets/settings-sizes.png). **Largest size** sorts all matches before pagination.
Unknown values appear as `—` and sort after actual `0 B` logs.

The plugin reads metadata in bulk with `sessionPersistence.list()`. For missing sizes, it calls
`stat()` on the current page or, when sorting by size, on all matching sessions. Each snapshot
allows up to 16 concurrent lookups and expires after 15 seconds or on refresh or deletion.
Bulk reads, queueing and individual lookups share a 1.5-second budget. On timeout the list keeps measured sizes, marks the rest unknown and sets `sizes.timedOut` to `true`. The next size request starts a fresh lookup.

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/sizes.png" alt="Storage size column with largest-size sorting and measured/unknown summary" width="780" /></p>

### 4. Single-session confirmation with cascade preview

Triggered from the official `contextMenus` contribution. Rendered as a native `<dialog>` via `showModal()`
into the browser *top layer* (above Settings), with focus trap, busy `Esc` protection and non-dismissing scrim.

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/confirm.png" alt="Single-session confirmation with cascade preview" width="560" /></p>

### 5. Bulk confirmation

Confirmation submits only the preview’s `roots`. Skipped targets stay excluded even if their state changes. Descendants covered by a parent are handled once through the cascade. Disconnecting does not stop a batch already in progress.

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/bulk-confirm.png" alt="Bulk deletion confirmation" width="560" /></p>

### 6. Result receipt

Reports confirmed deleted count (including cascade), projection-cache cleanup count, audit path and sidebar sync status.

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/result.png" alt="Deletion result receipt" width="560" /></p>

## Quick start

```sh
dsh plugin --profile web add dsh-dialogue-cleanup
```

1. **Single session** — open a row's `...` menu in the sidebar and choose **Delete this session**.
   Review the cascade preview, then confirm.
2. **Bulk sessions** — open **Settings → Dialogue Cleanup**. Use quick presets or **Filters** to narrow down,
   select rows on the current page, review the preview dialog and confirm.

> **Compatibility**: DSH `>=0.4.0-0 <0.5.0-0` (verified on `0.4.1-alpha.1`; requires `workspaceRegistry.deleteSession`).
> Host-half changes take effect after restarting the DSH process; client-half changes do not.
> npm and GitHub Releases are published together (see [docs/RELEASING.md](docs/RELEASING.md)).

## Architecture

One npm package carries both halves:

- **Host half** — `lib/index.js` (Cordis function plugin exporting `name` / `inject` / `apply`) registers four
  exact routes on `ctx.webServer` and delegates to `createService` in `lib/service.js`.
- **Client half** — `client.js` single-file bundle loaded via `window.__ModuleLoader__.load({ id, factory })`,
  depending only on `require("react")`. It uses official slots only:
  - `ctx.contextMenus.register` (`target: "session"`, `order: 700`, `afterContent: true`, `separatorBefore: true`, `danger: true`) — after official Archive (`order: 600`).
  - `settings.section` (`id: "dialogue-cleanup"`, `order: 25`, after `agent-presets(20)`) — the Settings page itself.
  - `shell.overlay` — confirmation and result dialogs (no dependency on `layout` or sidebar DOM).

### Deletion pipeline

1. **Input & permission checks** — owner peer, same-origin, content type, JSON body shape, body size and rate limit.
2. **Running-state check** — with `requireIdleSession: true` (default), running sessions are refused (`refused`) and unknown running state refuses with `probe-unavailable`.
3. **Pinned protection** — the service checks pins again before each deletion. A pinned root or cascade descendant returns `pinned`. Unverifiable pins or required lineage return `pinned-unavailable`. Both prevent the official delete call.
4. **Official `workspaceRegistry.deleteSession(sessionId)`** — lineage & capability checks, descendant collection, `workspace/session-stop` release, cross-process `reserveDeletion` locks, descendant-before-root removal and registry cleanup.
5. **Projection-cache cleanup** — calls `deleteMany` on `storageDomain.get("session_projcache").table("sessions")` (or guarded file fallback when unavailable). Batch runs do one merged cleanup over the union of `deletedIds` **before** computing summary counts.
6. **Audit & sidebar refresh** — appends a minimised JSONL line to `<DSH_HOME>/logs/dialogue-cleanup.jsonl` (failure marks `partial`/`degraded`, never rolls back or misreports deletion), and the client calls official `sessions.refresh()`.

### Batch results and retry

| Field | Meaning |
|---|---|
| `requested` / `duplicates` / `total` | submitted count / duplicates removed / unique items processed |
| `ok` / `fail` | succeeded count (including `noop` and degraded) / failed count |
| `complete` / `degraded` / `noop` / `partial` | counts of clean items / degraded items / noop items (`partial` aliases `degraded`) |
| `allComplete` | `true` only when every processed item succeeded cleanly with no `noop` or degradation |
| `deletedCount` / `cacheFiles` | total confirmed deleted sessions (incl. descendants) / cleaned projection-cache entries |
| `outcomes[]` | per-item `outcome` (`deleted` / `noop` / `refused` / `blocked` / `failed`), `complete`, `retryable`, `error` |
| `retry[]` | only ids worth retrying — `noop`, already-deleted, pinned, `origin-refused`, `unsupported-backend` and `cleanup-unavailable` items are excluded |

## HTTP contract

Base prefix: `/api-ext/dialogue-cleanup`. All routes require `peer.principal.kind === "owner"` and pass `checkOrigin`.
Envelope: `{ ok: true, value }` or `{ ok: false, error: { code, message, hint? } }`.

| Method | Route | Request | Notes |
|---|---|---|---|
| `POST` | `/delete` | `{ sessionId }` or `{ sessionIds: [...] }` (1–200 ids) | Rate-limited per request; batch returns batch summary above. Single failures map via `STATUS` (`refused` / `origin-refused` / `unsupported-backend` / `release-timeout` / `session-owned` → 409, `bad-request` → 400, rate limit → 429, backend errors → 500; unlisted codes fall back to 500). Unknown session → idempotent `noop`. |
| `GET` / `POST` | `/list` | `query`, `project`, `running`, `archived`, `blank`, `kind`, `pinned`, `preset`, `lastActivityBefore`, `lastActivityAfter`, `page`, `pageSize`, `sort` (`activity` / `created` / `size`), `includeSize`, `refresh` | Returns rows with `deletable`, `blockedReason`, `pinned`, `origin`, `classification`, `titleState`, and `sizeBytes` plus filter totals and title stats. `sizes.knownTotalBytes` counts measured logs on the current page only. Non-object JSON bodies → 400. |
| `POST` | `/preview` | `{ sessionIds: [...] }` (1–200) or `{ sessionId }` | Read-only cascade preview. Does **not** rate-limit delete quota, write audit or call `deleteSession`. The dialog requires `corpusReady: true` for confirmation and offers a retry otherwise. Returns `roots`, `rootCount`, `descendantCount`, `totalCount`, `descendants`, `nonCascadeChildren`, `skipped`, `nonAtomic: true`. |
| `GET` | `/status` | — | Plugin version, capabilities, config, runtime paths and audit state. |

### `titleState` and cascade semantics

- `titleState` distinguishes `ready` / `blank` (never had a user message) / `empty` (host confirmed no title exists) / `unread` (not read due to budget or transient failure — retryable). Only `empty` and `unread` rows display the raw session ID.
- Cascade matching follows official `origin`: only `subagent` and `side` count as cascade descendants. Ordinary forks (`parentSession` set but no `subagent`/`side` origin) are classified as `main` with `forkLineage: true` and listed as non-cascade in previews.

## Configuration

`Config` is a native `@deepseek-ai/schemastery` schema with localised `{ zh, en }` descriptions; unknown keys fail loudly.
A patch override **replaces the whole `config` object** — write every key you want to set.

| Key | Default | Meaning |
|---|---|---|
| `maxBodyBytes` | `65536` | request-body byte ceiling |
| `readTimeoutMs` | `10000` | request-body read timeout (ms) |
| `audit` / `auditPath` | `true` / `""` | audit JSONL logging; path defaults to `<DSH_HOME>/logs/dialogue-cleanup.jsonl` (must stay inside `DSH_HOME`, symlink/junction escape guarded via `realpath`) |
| `auditMaxBytes` | `4194304` | rotation threshold in bytes (4 MiB); `0` disables rotation. Size check, rotation and append run on a serialized queue. |
| `auditRotateKeep` | `3` | rotated `.1` … `.N` files kept |
| `rateLimitPerMinute` | `60` | delete requests per minute (one batch = one request); `0` disables |
| `requireIdleSession` | `true` | local safety valve: refuse running sessions first; turn off to let official `workspace/session-stop` release them |
| `protectPinned` | `true` | protect pinned roots and cascade descendants, refusing deletion when protection cannot be verified |
| `matchAlternateIdSpelling` | `true` | also clean the other `session-` spelling in projection caches, guarded by known-session checks |
| `removeProjectionCache` | `true` | remove derived projection cache after official deletion |
| `titleCacheTtlMs` | `300000` | folded-title cache TTL (ms); `0` disables cross-request title caching |
| `titleFetchConcurrency` | `8` | shard concurrency for title folding |
| `titleLimit` | `100` | per-page budget for new title reads; cached titles are still filled for free (`0` skips new page reads) |
| `titleSearchLimit` | `40` | separate search title-read budget; uncached rows beyond it are counted in `titles.truncated` and shown in the footer |
| `runningProbeTtlMs` | `1000` | legacy name: `>0` shares a batch snapshot (max 2s freshness before re-probe); `0` probes each item |

Retired keys `confirmInUi` and `clearRegistryRecords` are stripped with a deprecation warning if present in old `cordis.patch.yml` files.

## Honest limitations

- **Requires the official delete protocol.** Hosts without `workspaceRegistry.deleteSession` return `cleanup-unavailable` instead of falling back to manual file deletion. SQLite shared-history backends that report `capabilities().delete === false` return `unsupported-backend`.
- **Preview is not atomic.** `/preview` reflects a point-in-time snapshot; official `deleteSession` recomputes its deletion set at execution time. The dialog states this explicitly.
- **Pin protection covers nested subagents and side chats.** Pins on separate fork or rewind branches do not block deletion of the parent. When `protectPinned` is disabled, the preview flags pinned descendants that would be deleted.
- **Size estimates are log-only, not freed space.** Size readings come from `sizeBytes` of persisted logs (physical JSONL size) and exclude projection caches or attachments. The plugin caches measurements for up to 15 seconds and clears them on refresh or deletion. Unmeasurable backends or unsaved sessions show `—` (unknown), never `0`.
- **No undo / trash bin.** Deletion is physical. Archiving (via official sidebar) remains reversible; the plugin deliberately does not build a private recycle bin.
- **Screenshots use a pinned light theme.** They render real components and real CSS with demo data, not photographs of a running GUI.

## Development and verification

```sh
npm ci --no-audit --no-fund

# Syntax check + full unit / contract / render / regression suite
npm run check
npm test

# Official deletion-protocol isolated verification
# (installs pinned official packages in a temp dir, runs under a temp DSH_HOME, cleans up)
npm run verify:official:ci

# Mutation testing (runs in isolated copies; CI requires survived === 0)
node test/mutate-tokens-official.mjs

# Release gate (local only, no version bump or publish)
pwsh -File scripts/release.ps1 -LocalOnly

# Check the settings layout and regenerate all eight screenshots
node scripts/render-shot.mjs
```

Local suite size at time of writing: **350 tests across 23 files**.
CI (`.github/workflows/ci.yml`) runs on Windows and Ubuntu with Node 22 and 24 and asserts
`MIN_TESTS=260`, `MIN_TEST_FILES=20`, pure-LF line endings (`test/eol.test.mjs`), plus dedicated
`mutation` and `official-protocol` jobs.

> Use `npm test` (`scripts/run-tests.mjs`) rather than `node --test "test/**/*.test.mjs"` — glob expansion
> requires Node 22+, while `engines.node` supports Node 20+.

## Repository layout

| Path | Purpose |
|---|---|
| `lib/index.js` | Cordis host entry: registers `/delete`, `/list`, `/preview`, `/status` |
| `lib/service.js` | `createService` — single deletion transaction, pin/running guards, audit and cache cleanup |
| `lib/preview.js` | `buildDeletionPreview` — pure cascade preview matching official `origin` rules |
| `lib/presets.js` | `expandPreset` / `matchesPresetRules` — quick-clean preset rules |
| `lib/session-list.js` | session corpus snapshots, filtering, presets, pagination, title cache |
| `lib/session-sizes.js` | log size snapshots, bounded lookups and page totals |
| `lib/batch.js` | batch dedup, shared running snapshot, merged cache cleanup and summary totals |
| `lib/host.js` | host service lookup, running-state probes, archive/pin readers, capabilities |
| `lib/artifacts.js` | guarded projection-cache fallback deletion and path containment helpers |
| `lib/http.js` | owner/origin checks, streaming JSON body limits and status mapping |
| `lib/config.js` | native Schemastery `Config` schema and defaults |
| `lib/audit.js` | serialized, rotation-safe, `realpath`-guarded JSONL audit writer |
| `client.js` | web client: contextMenus item, Settings section panel, `<dialog>` overlays and CSS |
| `scripts/render-shot.mjs` | renders real component trees and rasterises README screenshots |
| `scripts/release.ps1` | release versioning, local gate and CI release helper |
| `docs/README.md` | documentation index (current docs, marketplace detail pages, archive and assets) |
| `docs/RELEASING.md` | versioning rules and OIDC release pipeline |
| `docs/DETAIL.md` / `docs/DETAIL.zh.md` | short marketplace detail documents |
| `docs/archive/` | historical verification, remediation and performance reports (index in `docs/archive/README.md`); conclusions reflect their original versions only |
| `docs/assets/` | README screenshots rendered from real components via `npm run shots` |

## License

MIT