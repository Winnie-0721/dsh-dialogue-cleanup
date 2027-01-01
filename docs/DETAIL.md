# Dialogue Cleanup

Delete DeepSeek Harness sessions completely from the running Web UI without a restart. Deletion goes through the official `workspaceRegistry.deleteSession` protocol: stop attached agents and tasks, cascade to subagent and side-conversation descendants, take cross-process write locks before removing history, and clean up registry references and derived projection caches. Single-session deletion is in the session row's `...` menu; the bulk management panel is at **Settings → Dialogue Cleanup**.

## Overview

- **Single delete**: choose **Delete this session** from the `...` menu of a sidebar session row and confirm. The Host's official deletion protocol removes the whole deletion set.
- **Bulk management**: open **Settings → Dialogue Cleanup** to filter by project, state, session kind, archived status, blank sessions and pinned state, with search, sorting and paging. Select rows and delete them in one request; each row reports its own outcome.
- **Cascade impact preview**: every confirmation dialog calls the read-only `POST /preview` first and shows the expected root count, cascade descendants, skipped items and non-cascade branches. Confirmation is disabled until the preview succeeds, and a failed preview offers a retry.
- **Pinned-session protection**: pinned rows show a badge and cannot be selected. Before deletion the Host re-reads `pinnedSessionIds` and refuses with `pinned`, or conservatively with `pinned-unavailable` when the pin state is unreadable (`protectPinned`, on by default). The preview excludes any ancestor whose deletion would remove a pinned subagent or side chat. Confirmation submits only the previewed root IDs.
- **Quick clean presets**: six one-click views — Blank sessions, Archived in project, Archived ≥30/≥90 days inactive, Inactive ≥30/≥90 days. Presets only switch the candidate view and never auto-select rows; switching a preset clears the selection, and running, pinned, unreadable-pin and unknown-identity sessions are excluded. **Archived in project** requires a chosen project.
- **Storage size view**: toggle **Show size** or sort by **Largest size** to read physical log sizes (`sizeBytes`) from official persistence. The default list reads no extra size metadata; sizes are cached for at most 15 seconds and invalidated after deletion. Unknown sizes show `—` (never a fake `0`) and sort last. Sizes cover persisted logs only — not projection caches or attachments — and are not a promise of freed bytes.
- **Truthful reporting**: results separate success, failure, degradation and confirmed-deleted session IDs. A failed or incomplete official deletion is reported as such instead of claiming success.

## Filters and states

- Archived sessions are shown by default: archiving is not deleting, and archived sessions still occupy disk.
- Blank sessions (never received a user message) are hidden by default; switch the **Blank sessions** filter to show all or blank-only rows for bulk cleanup.
- Status badges distinguish idle, running, archived, subagent and unknown rows. Running rows cannot be selected, and subagent sessions are explicitly labelled.
- Title placeholders distinguish blank, untitled and title-unavailable rows, so it is clear when a refresh may help.
- Pinned rows carry a pin badge and cannot be selected. A pinned/unreadable-pin/unknown-identity row is also excluded from preset candidates.

## What one deletion does

1. Optionally refuse running sessions first (`requireIdleSession`, on by default as a conservative guard); unknown running state refuses with `probe-unavailable` instead of assuming idle. Batch snapshots are shared for at most 2 seconds before re-probing.
2. Re-check pinned state (`protectPinned`) and refuse deletion when the root or a cascade descendant is pinned, or when pin state or required lineage cannot be verified.
3. Call `workspaceRegistry.deleteSession`: check origin and backend capability, dispatch `workspace/session-stop` to stop agents, schedules and jobs, reserve cross-process write locks, delete descendants before the root, and remove only confirmed-gone IDs from the registry. At execution the official protocol recomputes the deletion set; the preview is not atomic with it.
4. Safely supplement derived projection cache cleanup.
5. Write an audit line to `<DSH_HOME>/logs/dialogue-cleanup.jsonl` (realpath-guarded, serialized size check/rotation/append).

## Good to know

- **Deletion is irreversible** — there is no recycle bin and no undo.
- With `requireIdleSession` on, running sessions are refused first. Turning it off lets the official protocol stop and release the agent; a release timeout or cross-process write-lock hold refuses the deletion without a partial delete.
- A subagent cannot be deleted alone while its creator exists; persistence backends without deletion support (such as SQLite) are refused explicitly instead of reporting a false success.
- A partially failed batch does not roll back successful items; the result lists per-item outcomes and the ids that need a retry (classified as `complete`, `degraded`, `noop` or `retry[]`).
- The audit log rotates by default and writes to `<DSH_HOME>/logs/dialogue-cleanup.jsonl` (`auditPath` may change the location, but it must stay inside `DSH_HOME`).
- Requires DSH `>=0.4.0-0 <0.5.0-0`; older Hosts without the official deletion protocol are not supported rather than falling back to private store manipulation or manual directory deletion.

## More information

Configuration keys (body limits, rate limit, cache TTLs, title budgets, `protectPinned`), the HTTP contract and development notes live in the [README](https://github.com/Winnie-0721/dsh-dialogue-cleanup/blob/main/README.md) and [README.zh.md](https://github.com/Winnie-0721/dsh-dialogue-cleanup/blob/main/README.zh.md).

[Report an issue](https://github.com/Winnie-0721/dsh-dialogue-cleanup/issues)
