# Technical reference

[README](../README.md) · [Configuration](CONFIGURATION.md) · [Operations guide](OPERATIONS.md)

This page covers calculation contracts, source validation, recovery, and event schemas. For building and testing, see [Development](DEVELOPMENT.md).

## Calculation contracts

The plugin requires Navidrome OpenSubsonic responses. Unrated songs and artists omit `userRating`; that omission means zero. Explicit nulls, strings, out-of-range ratings, or malformed source objects are errors. OpenSubsonic album ratings must be present, including zero.

`simple` and `favor_high` weighting use fixed weights; `custom` uses the configured ones. Audit logs contain the weights actually used.

Weights accept 0 through 10; at least one tier per output must be positive. Defaults are 1, 2, 3, 4, 5. Zero-weight tiers are excluded independently for albums and artists:

```text
excludedSongs = rated songs whose tier has zero weight
eligibleSongs = totalSongs - excludedSongs
contributingRatedSongs = ratedSongs - excludedSongs
minimum = minimum count                            (albums)
minimum = min(minimum count, max(1, eligibleSongs))  (artists)
requiredRatedSongs = max(minimum, ceil(eligibleSongs × percentage / 100))
```

Unrated songs remain in `eligibleSongs`. Both the percentage and minimum-count requirements must be met by contributing rated songs. Only those songs enter the weighted mean. If all rated songs are excluded, `skip_excluded` retains the current rating with reason `no_contributing_rated_songs`, null score/target, and an `empty` outcome. Genuinely all-unrated sources still follow clearing policy. No-source and incomplete sources never trigger clearing. Decimal weights, including scientific notation, use exact integer ratios for half-star comparisons; the logged score is a floating-point approximation.

## Source validation and recovery

For each user, the plugin intersects library grants with the user's accessible libraries. It inventories albums through paginated `getAlbumList2` requests, continuing to explicit empty pages even after short responses. Full scans read each album's song list, validate expected IDs/counts, reject duplicates, and build per-artist song histograms.

Before artist changes, it re-enumerates albums and compares source song IDs, rating values, and attributed artist IDs. An incomplete, unreadable, duplicated, or changed source defers all remaining artist writes for that user. Valid album updates remain independent. A failed album rating write does not invalidate otherwise valid artist source data. Blocked artist events cover known groups; artists absent from unreadable sources cannot be counted.

Before each batch and each rating write, the plugin checks that no library scan is active. If one is, it returns to its last checkpoint and continues when the scan ends; no item is counted as failed. Item failures retry on the next full run. An inventory/API failure returns to the last checkpoint and is retried on later ticks. After five consecutive failures the user is reported as `user_scan_failed`, and the next user is processed. Ratings represent individual source reads, not a whole-run transaction. Changes after verification can still be absent from a result.

Before a rating write, the plugin records its intent in KV, re-reads the target (and album source songs), then rechecks calculation settings, grants/access, and scan status before calling `setRating`. A change during intent storage therefore defers the write. It verifies the resulting rating before finalizing ownership. A lost response or failed finalization can be reconciled from the pending intent on a later scan. Attempted but unverified writes retain their intent. If no API write was attempted, the previous resolved ownership is restored; a failed restoration emits `write_intent_cleanup_failed`. The API does not provide an atomic compare-and-set or whole-run transaction; later edits can still occur between host calls. Ownership keys exceeding the host's 256-byte UTF-8 limit fail without a rating write.

Transient checkpoint-read errors leave saved progress intact for retry; only unreadable saved contents or invalid state trigger the corruption reset path. Metrics-save failures emit `snapshot_metrics_save_failed` and do not abort scans or capacity cancellation.

A user, library-grant, or library-access change cancels the run and starts a new one with the current access, provided the calculation settings are still the same. Changed settings cancel the run without restarting it.

**Scheduling.** Initialization creates the worker timer first; the worker repeats any later startup step that fails (`startup_step_failed`). The worker timer stays in place permanently. Each callback takes a lock by creating a second schedule, `automatic-ratings-lock`, which succeeds for only one caller, and removes it when done. Navidrome ends every plugin call after 30 seconds without running its cleanup. In that case the lock's own 60-second timer releases it (`worker_recovered`), and the next worker tick resumes from the checkpoint.

**Schedule.** Only the next run is scheduled, as a UTC cron expression with its exact date. The worker replaces it one minute after it fires. A repeating UTC expression would run twice, or not at all, on the day of a clock change. Time zone rules are built in because Navidrome gives plugins no time zone data, and its official container image does not install any.

**Checkpoints.** Batches share a callback budget of up to 20 seconds, which ends just before a worker tick. Progress is saved when at least 5 seconds, and at least ten times the duration of the last save, have passed; at each user boundary; and at the end of a callback. If loading or saving the snapshot is slow, the budget shrinks to leave time for the final save. Work after the last checkpoint is repeated after an interruption; ratings already written then count as `unchanged`.

**Requests.** Scheduled callbacks queue a request. Scan-switch changes are captured when a settings save reloads the plugin and checked again by the worker. The consumed position persists across reloads and restarts. An unreadable request or schedule record is discarded and reported as `record_reset`; it never starts a run by itself. Scheduled runs missed while offline are not replayed.

### Unrated-user precheck

The shortcut uses paginated `search3` song/artist reads, validates unique song IDs and per-album counts against the library inventory, and rechecks album IDs/counts/ratings/credits. Album-artist target IDs use the structured album inventory credits; performing targets use song credits. A positive song rating ends the precheck early.

Missing, malformed, or changing data falls back to full evaluation. Prefix-scoped KV ownership listing includes earlier releases' records. Usernames whose stored form contains a backslash (for example, names with quotes) cannot be listed by the host and always get a full evaluation. Any enabled-output ownership history also forces full evaluation so removed ratings and pending writes are observed. Eligible clears prevent skipping; unmanaged ratings may remain protected under preserve. The precheck changes neither ratings nor ownership.

## Logs and counters

Lines beginning `Rating scan: ` are plain sentences for people. Their wording can change; do not parse them. See [Read the result](OPERATIONS.md#read-the-result).

Every other plugin line begins `navidrome-automatic-rating-plugin: ` (formerly `Automatic Ratings: `) followed by JSON with `schemaVersion:1` and an `event` discriminator. Item events share these fields:

```text
action, kind, user, id, name, existingRating, proposedRating, score,
totalSongs, ratedSongs, unratedSongs, requiredRatedSongs, meetsThreshold,
excludedSongs, eligibleSongs, contributingRatedSongs,
dryRun, reason, error
```

Unavailable item values are null. `totalSongs`, `ratedSongs`, and `unratedSongs` retain the full source counts; use the three exclusion fields to reproduce coverage after filtering. Routine item records follow `detail_logging`; failed and blocked items remain at error level even when details are off. When album output is disabled, an unreadable album emits `source_album_failed` with its user/ID/name, reason, and `action:"defer_artist_writes"`, rather than an uncounted album item event. Audit mode promotes routine item records to info and also emits `audit_config` and `source_album` evidence.

`enabled`, `run_started`, `user_summary`, and `run_summary` expose `auditLogging` and `auditSourceFormat` (`structured_song_ratings_v1`, or null when disabled). These fields confirm whether independent evidence was requested; `detail_logging=info` alone never enables it.

`user_summary` and `run_summary` contain separate `albums` and `artists` counters. Primary outcomes are mutually exclusive:

```text
processed = updated + unchanged + preserved + belowQuota + empty + failed
updated = sum(ratingCounts[0..5])
cleared = ratingCounts[0]
```

- `updated`: proposed dry-run changes or verified writes, including clears.
- `unchanged`: calculated rating already matches; can include explicit adoption.
- `preserved`: unmanaged/manual rating protected by preserve policy.
- `belowQuota`: insufficient coverage with no change, because the item is already unrated or clearing is disabled.
- `empty`: no source songs, or every rated song was excluded; no rating write or adoption occurs.
- `failed`: read/write/validation failure, or an artist blocked by incomplete sources.

`quotaFailures` counts below-quota evaluations with source songs, including preserved ratings, clears, and failures, so it overlaps primary outcomes. Entirely excluded rated sources do not count as quota failures. `adopted` is a subset of unchanged. `manualOverrides` counts items protected by a detected manual rating. Failed writes do not enter `ratingCounts`. A recovered write may be reported as matching on retry; these summaries are evaluation counts, not a transactional change journal.

Skipped users have `skipped:true`, `skipReason:"no_rated_songs_or_eligible_clears"`, zero processed items/distributions, and no item events. `run_summary.users` includes them; `usersSkipped` counts them. `scannedSongs` and summary `ratedSongs` retain raw source counts, including zero-weight tiers. `preflightSongs` separately counts bulk song rows read, including preliminary rows discarded on fallback. Ordinary full scans of wholly unrated users emit `user_unrated` instead. A positive raw song rating still triggers full evaluation even when its tier has zero weight.

Audit evidence retains every source song, rating, and credit; exclusions do not weaken source validation. The independent verifier reconstructs the filtered counts and scores from this evidence. `audit_config` contains `calculationRules: 2` since v0.7.0 (artists with few songs); the verifier applies the earlier rule to logs without it. `structured_song_ratings_v1` is unchanged, and older positive-weight audit logs without exclusion fields remain supported.

### Progress scopes

`run_progress` reports the current user's phase, album/artist cursors and totals, plus the callback's `batches`, `units`, and `callbackMs`. Album and artist cursors reset at each user boundary. Bulk-read counters count **song rows returned**, not pages or unique songs across users:

| Field | Scope |
|---|---|
| `userPreflightSongs` | Rows read for the current user across precheck phases, or 0 between users. |
| `runPreflightSongs` | Completed users' rows plus the current user's rows; cumulative within the run, including after resume. |
| `preflightSongs` | Compatibility alias for `userPreflightSongs` in progress; `preflightSongsScope:"user"` makes this explicit. |

Summaries retain `preflightSongs`, labelled `preflightSongsScope:"user"` or `"run"`. These counters include early-fallback pages even though their ratings are discarded; they measure read cost, unlike `scannedSongs`.

### Read-time fields

`sourceReadMode` is `album`, `song_pages`, or (for a mixed run) `mixed`. Corresponding `ratingsAsOf` values are `per_album_read_time`, `per_song_page_read_time`, and `per_source_read_time`.

`sourceReadStartedAt` and `sourceReadCompletedAt` bound the source reads actually used; discarded preliminary reads are excluded. `sourceVerifiedAt` marks the end of a successful full verification sweep. Times are UTC Unix milliseconds, or null when unavailable. Run-level values are the earliest start, latest completion, and latest successful **user** verification; that final verification time does not apply to every user.

`sourceVerified` is false for skipped users, unnecessary second passes, or failed verification. `sourceComplete` means no source error was observed, not that the library stayed frozen until completion. Audit verification checks captured read-time calculations, not later database contents or ownership provenance.

### Independent artist explanations

Enable `audit_logging`, then capture one complete, uninterrupted run from `run_started` through `run_summary`. `source_album` events contain raw song/rating/performing-credit tuples and structured album artist IDs; the verifier independently deduplicates each song's selected credits. It uses every `getAlbum.artists` ID in album-artist mode, rather than the database's primary `media_file.album_artist_id`.

`python3 scripts/verify-audit.py LOG --explain-artist ARTIST_ID [--user USERNAME]` verifies **the entire run** before returning `artistExplanations`. Each explanation contains the selected attribution, histogram (0–5), counts, quota, approximate `score`, exact rational `scoreExact`, `calculatedRating`, logged action/existing/proposed ratings, and per-album song/credit evidence. `calculatedRating:0` means insufficient coverage; a preserved item's `proposedRating` remains null even when its calculated rating is positive. Omitting `--user` selects every matching user. Unknown selections fail; ordinary verification output is unchanged. Keep source logs and explanations local.

### Storage metrics

Metrics persistence is best-effort; warnings can mean persisted peaks are incomplete. The scan checkpoint is authoritative.

Snapshot capacity is 24 MiB and total KV permission is 64 MB. A conservative growth guard cancels before an uncheckpointable target write. Progress and summaries expose:

| Field | Meaning |
|---|---|
| `snapshotBytes` | Bytes in the latest saved checkpoint at event time. |
| `peakSnapshotBytes` | Largest measured checkpoint, including a save before discarding each user's source. |
| `peakReservedBytes` | Conservative growth bound used between checkpoints. |
| `snapshotLimitBytes` | Configured snapshot capacity. |

`snapshotMetricsScope:"run"` identifies the scope of the peaks. Sizes count decoded checkpoint bytes, not base64 or process memory. Peaks persist separately across callbacks. The final compact checkpoint is saved before `run_summary`; its size can be much smaller than the active peak. Full snapshot encoding still costs time, so runtime is not guaranteed to scale linearly with song count.

## Plugin interface

The plugin exports `nd_on_init`, `nd_scheduler_callback`, and `automatic_ratings_calculate` (input: `{histogram:[unrated,one,two,three,four,five],options:{...}}`; options are `minimumRatedPercent`, `minimumRatedSongs`, `weights`, and `allSongsSuffice` for the artist rule). Host permissions cover Subsonic API, users, library metadata, scheduler, and KV. No filesystem, direct database, or external HTTP permission is requested. See the [manifest](../manifest.json) and [source](../src/plugin.js).

Storage keys (`automatic-ratings:v1:`) and the `automatic_ratings_calculate` export keep their original names for compatibility.
