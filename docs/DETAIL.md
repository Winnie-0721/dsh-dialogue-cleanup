# Dialogue Cleanup

Delete DeepSeek Harness sessions completely from the running Web UI without a restart. Single-session deletion is in the session row's `...` menu; the bulk management panel is at **Settings → Dialogue Cleanup**.

## Overview

- **Single delete**: choose **Delete this session** from the `...` menu of a sidebar session row and confirm. The plugin detaches the live store entry, clears workspace records and registry leftovers, and removes the session directory and derived projection cache from disk.
- **Bulk management**: open **Settings → Dialogue Cleanup** to filter by project, state, session kind, archived status and blank sessions, with search, sorting and paging. Select rows and delete them in one request; each row reports its own outcome.
- **Safety gates**: running sessions are refused; a pre-delete recheck runs before each directory removal; the confirmation overlay closes only through **Cancel** or `Esc`.
- **Truthful reporting**: results separate success, failure, degradation and removed directory counts. When the live store entry cannot be detached, the result says so instead of claiming success.

## Filters and states

- Archived sessions are shown by default: archiving is not deleting, and archived sessions still occupy disk.
- Blank sessions (never received a user message) are hidden by default; switch the **Blank sessions** filter to show all or blank-only rows for bulk cleanup.
- Status badges distinguish idle, running, archived, subagent and unknown rows. Running rows cannot be selected, and subagent sessions are explicitly labelled.
- Title placeholders distinguish blank, untitled and title-unavailable rows, so it is clear when a refresh may help.

## What one deletion does

1. Refuse a running session.
2. Detach the live store entry.
3. Drop workspace records.
4. Clear registry leftovers such as pin / archive records.
5. Remove `<DSH_HOME>/sessions/<project>/<sessionId>` and the derived projection cache.
6. Write an audit line to `<DSH_HOME>/logs/dialogue-cleanup.jsonl`.

## Good to know

- **Deletion is irreversible** — there is no recycle bin and no undo.
- Running sessions, or sessions with an attached agent that cannot be stopped safely, are refused; stop the reply or close the session first.
- A partially failed batch does not roll back successful items; the result lists per-item outcomes and the ids that need a retry.
- The audit log rotates by default and writes to `<DSH_HOME>/logs/dialogue-cleanup.jsonl` (`auditPath` may change the location, but it must stay inside `DSH_HOME`).
- Refusing running sessions and detaching live entries rely on public Host interfaces; see the known limitations in the project README.

## More information

Configuration keys (body limits, rate limit, cache TTLs, title budgets), the HTTP contract and development notes live in the [README](https://github.com/Winnie-0721/dsh-dialogue-cleanup/blob/main/README.md) and [README.zh.md](https://github.com/Winnie-0721/dsh-dialogue-cleanup/blob/main/README.zh.md).

[Report an issue](https://github.com/Winnie-0721/dsh-dialogue-cleanup/issues)
