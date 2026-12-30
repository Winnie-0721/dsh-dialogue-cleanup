# Dialogue Cleanup

Delete DeepSeek Harness sessions completely from the running Web UI without a restart. Deletion goes through the official `workspaceRegistry.deleteSession` protocol: stop attached agents and tasks, cascade to subagent and side-conversation descendants, take cross-process write locks before removing history, and clean up registry references and derived projection caches. Single-session deletion is in the session row's `...` menu; the bulk management panel is at **Settings → Dialogue Cleanup**.

## Overview

- **Single delete**: choose **Delete this session** from the `...` menu of a sidebar session row and confirm. The Host's official deletion protocol removes the whole deletion set.
- **Bulk management**: open **Settings → Dialogue Cleanup** to filter by project, state, session kind, archived status and blank sessions, with search, sorting and paging. Select rows and delete them in one request; each row reports its own outcome.
- **Safety gates**: running sessions are refused first by default (`requireIdleSession`); otherwise the official protocol stops agents, schedules and jobs, checks origin and backend capability, reserves cross-process write locks and refuses on release timeout. The confirmation overlay closes only through **Cancel** or `Esc`.
- **Truthful reporting**: results separate success, failure, degradation and confirmed-deleted session IDs. A failed or incomplete official deletion is reported as such instead of claiming success.

## Filters and states

- Archived sessions are shown by default: archiving is not deleting, and archived sessions still occupy disk.
- Blank sessions (never received a user message) are hidden by default; switch the **Blank sessions** filter to show all or blank-only rows for bulk cleanup.
- Status badges distinguish idle, running, archived, subagent and unknown rows. Running rows cannot be selected, and subagent sessions are explicitly labelled.
- Title placeholders distinguish blank, untitled and title-unavailable rows, so it is clear when a refresh may help.

## What one deletion does

1. Optionally refuse running sessions first (`requireIdleSession`, on by default as a conservative guard).
2. Call `workspaceRegistry.deleteSession`: check origin and backend capability, dispatch `workspace/session-stop` to stop agents, schedules and jobs, reserve cross-process write locks, delete descendants before the root, and remove only confirmed-gone IDs from the registry.
3. Safely supplement derived projection cache cleanup.
4. Write an audit line to `<DSH_HOME>/logs/dialogue-cleanup.jsonl`.

## Good to know

- **Deletion is irreversible** — there is no recycle bin and no undo.
- With `requireIdleSession` on, running sessions are refused first. Turning it off lets the official protocol stop and release the agent; a release timeout or cross-process write-lock hold refuses the deletion without a partial delete.
- A subagent cannot be deleted alone while its creator exists; persistence backends without deletion support (such as SQLite) are refused explicitly instead of reporting a false success.
- A partially failed batch does not roll back successful items; the result lists per-item outcomes and the ids that need a retry.
- The audit log rotates by default and writes to `<DSH_HOME>/logs/dialogue-cleanup.jsonl` (`auditPath` may change the location, but it must stay inside `DSH_HOME`).
- Requires DSH `>=0.4.0-0 <0.5.0-0`; older Hosts without the official deletion protocol are not supported rather than falling back to private store manipulation or manual directory deletion.

## More information

Configuration keys (body limits, rate limit, cache TTLs, title budgets), the HTTP contract and development notes live in the [README](https://github.com/Winnie-0721/dsh-dialogue-cleanup/blob/main/README.md) and [README.zh.md](https://github.com/Winnie-0721/dsh-dialogue-cleanup/blob/main/README.zh.md).

[Report an issue](https://github.com/Winnie-0721/dsh-dialogue-cleanup/issues)
