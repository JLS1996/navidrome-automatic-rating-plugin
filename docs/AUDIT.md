# Audit

[README](../README.md) · [Technical reference](REFERENCE.md) · [Development](DEVELOPMENT.md)

Full audit for v0.6.0, December 2026, starting from v0.5.1, with a [follow-up for v0.7.0](#changes-in-v070). It covered the whole runtime, settings, build, tests, and documentation, plus the plugin host source of Navidrome 0.64.2, 0.65.0, and 0.66.0. An earlier audit of v0.3.0 is in the [file history](https://github.com/JLS1996/navidrome-automatic-rating-plugin/commits/main/docs/AUDIT.md).

## Bugs found and fixed

Each was reproduced with a failing test before it was fixed.

| Severity | Problem in v0.5.1 | Now |
|---|---|---|
| High | Navidrome ends plugin calls after 30 seconds without running cleanup. The worker timer was removed during each call, so it was lost and scans stopped until the plugin was reloaded. | The worker timer is never removed. An abandoned lock expires and the run resumes from its checkpoint. |
| High | If one user's libraries could not be read, the run retried forever and later users were never processed. | Five attempts in a row, then the next user. |
| Medium | A library scan at the start of a run marked users as failed until the next run. | The run waits and continues. |
| Medium | A storage or scheduler error during startup could leave the plugin loaded without timers. | The worker starts first and repeats failed steps. |
| Medium | A damaged request or schedule record made every worker call fail. | The record is reset and reported; it does not start a run. |
| Medium | Adding a user, or changing library access, cancelled the run until the next request. | The run restarts with the new access. |
| Low | The ownership lookup missed users whose names contain quotes or backslashes, and gave up when two usernames differed only by letter case. | Such users get a full evaluation, or only their own records are used. |
| Low | `replace` rewrote every ownership record on every run. | Correct records are left alone. |
| Speed | Settings were read from the host about three times per work unit, and the full progress snapshot was saved after every batch. | Settings are read once per call; saves are at least 5 seconds apart. |

Documentation errors were corrected too, including a missing step: Navidrome turns a plugin off whenever its file changes, so it must be enabled again after an upgrade.

## Changes in v0.7.0

| Finding | Now |
|---|---|
| Most time per progress save was spent converting data in JavaScript, and settings were parsed again after every item. | Native conversion, fewer saves when they are expensive, and settings are parsed only when they change. |
| A call often ended just after a worker tick, so work paused until the following one. | Calls end just before a tick. |
| The time reserved for saving was estimated from the loading time. | The measured saving time is used as well. |

Side by side on a copy of a real library with Navidrome 0.66.0, one preview took 40 seconds instead of 58 with v0.6.0, with the same counters. This is a single measurement; other servers will differ.

Also checked: daily start times in every offered zone around the clock changes against an independent time zone database (in the source tests), and a scheduled local start on both Navidrome versions.

## What was checked

These checks were made for v0.6.0. The source tests, compiled plugin, integration tests, and settings page were repeated for v0.7.0. The check on a copy of a real library and the deliberately hung call were repeated too: after a scan with writes, with and without a hung call, all album and artist ratings matched the separately written calculation and song ratings were unchanged.

- Source tests, including 300 seeded random sequences of errors, lost responses, ended calls, and library scans. Every sequence must end with the same ratings as a run without failures.
- The compiled plugin against simulated host functions, and a synthetic benchmark.
- Official Navidrome 0.64.2 and 0.66.0 binaries: fresh installs on both, an upgrade from v0.4.1 on 0.64.2, and an upgrade from v0.5.1 on 0.66.0. For v0.7.0, also an upgrade from v0.6.0 on 0.66.0.
- Navidrome 0.66.0 ending a deliberately hung call after 30 seconds, followed by automatic recovery. This was a manual check and is not part of CI.
- The settings page in Chromium on both versions, including starting scans with the switch.
- A copy of a real library on Navidrome 0.66.0: all album and artist ratings matched a separately written calculation, and song ratings were unchanged.

These checks show the tested behaviour. They do not guarantee every Navidrome version, library, or combination of failures.

## Newer Navidrome plugin features

| Feature | Decision |
|---|---|
| Task queue with `maxTaskDuration` (0.65+) | Not used. It allows calls longer than 30 seconds, but declaring it would drop support for 0.64.2. Checkpointed 20-second calls also survive restarts. |
| SQLite storage (0.66+) | Not used. It would raise the minimum version and require migrating existing ownership records. Values are limited to 256 KB, so the snapshot would need a new format. |
| Buttons or custom pages | Not available to plugins in 0.66.0. The settings page supports form fields only, so **Scan now** is a switch. |

## Known limits

- Navidrome has no atomic "change only if unchanged" operation for ratings. An edit made in the instant between the final check and the write can be overwritten.
- Preserve mode cannot detect a manual edit to exactly the calculated value, or one changed back between scans.
- Removing the stars always means "calculate again", so an album or artist with enough rated songs cannot be kept unrated while its output is on.
- Time zone rules are built in. A change in law needs a plugin update.
- An album or artist with no remaining songs keeps its last rating. This avoids clearing ratings when a library is temporarily unavailable. Switching artist credits can therefore leave old ratings on artists that no longer have credited songs.
- Artist ratings are shared across libraries. Grant every library that should count.
- The progress snapshot is limited to 24 MiB. A run that exceeds it stops with `storage_limit`.
- A scheduled run missed while the server is offline is not made up.
- If storage fails at the moment a write is abandoned, `write_intent_cleanup_failed` is logged and that item's ownership record may need review.

## Ideas, not implemented

Preview of changes inside Navidrome, "why this rating?" explanations, explicit locks per album or artist, a status page with run and cancel buttons, rollback of a run, recalculating only what changed, and separate settings per user. Several of these need new plugin features in Navidrome.
