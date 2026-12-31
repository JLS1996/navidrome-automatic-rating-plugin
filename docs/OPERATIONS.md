# Operations guide

[README](../README.md) · [Configuration](CONFIGURATION.md) · [Technical reference](REFERENCE.md)

Upgrades, migration, manual scans, results, and troubleshooting. For first-time setup, start with the [README](../README.md#install).

## Verify a download

Download `navidrome-automatic-rating-plugin.ndp` and `navidrome-automatic-rating-plugin.ndp.sha256` from the same [release](https://github.com/JLS1996/navidrome-automatic-rating-plugin/releases/latest). In the download directory, run:

```bash
sha256sum -c navidrome-automatic-rating-plugin.ndp.sha256
```

The result should be `navidrome-automatic-rating-plugin.ndp: OK`.

## Apply settings and permissions

Grant the intended **users and libraries** in Navidrome's plugin page. Each user's inputs are limited to libraries allowed by both the plugin grant and their own access. Empty grants do not mean unrestricted access.

Save settings or permission changes in Navidrome. The enabled plugin reloads and applies them automatically; no server restart is needed.

If a save appears ineffective, check for an `enabled` event or a plugin initialization error in the logs and confirm the plugin is enabled with valid grants.

Changing calculation settings or `dry_run` cancels an active run. Save the new settings and [request another run](#schedule-and-manual-runs). Changing `dry_run` alone does not request a run. You can change settings and flip the scan switch in the same save.

## Upgrade

1. [Verify the download](#verify-a-download).
2. Replace the installed package and **keep its current filename**. The download has been named `navidrome-automatic-rating-plugin.ndp` since v0.5.0; older installations usually use `automatic-ratings.ndp`, so rename the download to that. Do not install both: Navidrome treats them as separate plugins with separate storage.
3. Restart Navidrome.
4. Open the plugin and **enable it again**. Navidrome turns a plugin off whenever its file changes.
5. Read the [release notes](../RELEASE_NOTES.md) for changed behaviour.

Settings, permissions, ownership records, and detected manual ratings are kept. Upgrading from 0.1.x resets a partial scan; request a new one.

## Migrating from another ratings plugin

Ratings from another plugin start as unmanaged, so **preserve** keeps them. To adopt or regenerate them, choose **replace for the selected output** and run it once with writes enabled. Return to **preserve** afterward if you want later manual edits protected. Adopted ratings continue updating under preserve. Clearing rules also apply during migration; see the [first-scan steps](../README.md#first-scan) before switching policies.

### Ownership

Remove the stars from an album or artist to hand it back to the plugin, whether you or the plugin rated it. Its next rating is then managed automatically.

Ownership is best-effort: edits to exactly the generated value, or edits away and back between scans, cannot be detected. Dry runs change neither ratings nor ownership records.

## Schedule and manual runs

Set the start time, time zone, and frequency in the [schedule settings](CONFIGURATION.md#schedule). Use **Scan now** for an extra scan without changing the schedule.

<img src="images/scan-now.png" alt="The Scan now switch" width="480">

Flip **Scan now** (`run_now`) and press **Save**. Each flip requests one scan, in either direction; the position itself means nothing. The scan normally starts within 10 seconds. Navidrome's plugin settings only support form fields, so this cannot be a real button.

The saved position is remembered: saving it unchanged or restarting Navidrome does not repeat a request. On a new installation, the default off position requests nothing.

What happens to a run that is already active:

| Event | Result |
|---|---|
| Another scan request | Joins the active run. |
| Navidrome scans the library | The run waits (`run_waiting`) and continues afterwards. |
| Server restart, or Navidrome ends a slow plugin call | The run resumes from its last checkpoint. |
| A user, library grant, or user's library access changes | The run is cancelled and restarts with the new access. |
| Calculation settings or `dry_run` change | The run is cancelled. Request a new one. |
| A user's data cannot be read | Five attempts in a row, then the next user. The failed user is retried in the next run. |

A scheduled run missed while the server is offline is not made up. The `enabled` and `schedule_updated` log events show the next scheduled start as `nextRun`, in UTC.

## Monitoring and results

### Read the result

After each user, the plugin writes a few plain sentences to the Navidrome log. Search for `Rating scan`:

```text
Rating scan: Preview finished for anna in 2 s. No ratings were changed.
Rating scan: Albums: 1 would get a first rating, 2 would change, 4 already correct, 1 without enough rated songs.
Rating scan: Artists: 5 already correct.
Rating scan: Biggest changes: "Late Trains" 5★ → 2★, "Quiet Machines" 4★ → 3★.
```

| Words | Meaning |
|---|---|
| got a first rating, changed, cleared | Ratings written by this scan. A preview says "would". |
| already correct | The calculated rating is already there. |
| protected | Your own rating, or one from another plugin, kept under **Preserve**. |
| without enough rated songs | The [coverage requirement](CONFIGURATION.md#set-the-coverage-requirement) is not met. |
| skipped | No songs, or every rated song has weight 0. |
| not updated because of errors | See the error lines above the summary. |

*Biggest changes* lists up to five ratings that moved the most. First ratings are not listed. If a scan is interrupted, ratings written after the last saved progress count as already correct.

### Detailed counters

For tools and troubleshooting, the same results are logged as JSON events. Summaries and `run_progress` stay at info level. Use them to watch a run; `runPreflightSongs` counts bulk song rows read across the run, while `userPreflightSongs` covers the current user. Temporarily use `detail_logging=info` for individual decisions; it can generate large logs.

In a dry run, `updated` counts proposed changes; with writes enabled, it counts verified rating writes. `unchanged` counts matching results; `adopted` is the subset newly taken into management. `preserved` counts protected ratings. `ratingCounts` describes changes from 0 through 5 (0 means clears), rather than all stored ratings. `usersSkipped` counts users with no item evaluations. See the [technical reference](REFERENCE.md#logs-and-counters) for storage metrics and counter identities.

Ratings reflect their **source read time**, not one frozen database state at run completion. An incomplete or changing source can defer updates; review failures and request a new run after the source is stable. After a retry or restart, ratings written since the last checkpoint count as `unchanged`. Include the full intended library scope when comparing artist totals.

When [zero weights](CONFIGURATION.md#exclude-a-star-level) are configured, item logs show `excludedSongs`, `eligibleSongs`, and `contributingRatedSongs` alongside the original source counts. `skip_excluded` means every rated song was excluded: the existing rating is retained and the item counts as `empty`, with no quota failure. Genuinely unrated items still follow the clearing policy; partially contributing items must still meet coverage.

### Check a repeat run

After a successful live run, request another with the same song/target ratings, catalogue, settings, and plugin storage. Expect `updated=0`, `adopted=0`, and all-zero `ratingCounts`; database ratings and `rated_at` timestamps should stay unchanged. Matching owned items count as `unchanged`; preserved and below-quota outcomes can remain. Flip `run_now` as described [above](#schedule-and-manual-runs).

### Independently verify a calculation

Set **`audit_logging=true`**, save settings, and request a fresh dry run. **`detail_logging=info` alone does not enable audits.** Startup and summaries show `auditLogging`. Audit mode bypasses the unrated-user precheck (`preflightSongs:0`) and fully scans every user. It logs settings, song ratings/structured credits, and outcomes at info level; runtime and log volume can grow substantially with users and songs. Keep it off for daily use.

Capture **one complete, uninterrupted run**, from `run_started` through `run_summary`, then run the verifier from the repository root:

```bash
python3 scripts/verify-audit.py /path/to/local-audit.log
# Explain one artist, using an ID and username from your log:
python3 scripts/verify-audit.py /path/to/local-audit.log --explain-artist ARTIST_ID --user USERNAME
```

The standard-library verifier checks the whole run using exact fractions, including zero-weight exclusions. Missing evidence or a mismatch fails with a nonzero exit code. Artist explanations list per-album song IDs, credits, raw histograms, filtered coverage counts, quotas, and scores; omit `--user` to explain all matching users. Excluded songs remain visible in the evidence. Checks use captured read-time data, not later database contents or ownership provenance.

Audit logs contain private user identifiers, song IDs, and credit relationships. Keep them local and turn audit logging off afterward.

## Troubleshooting

| What you see | What to do |
|---|---|
| No scans after an upgrade | Enable the plugin again; see [Upgrade](#upgrade). |
| Scans run, but ratings do not change | Turn **Preview only** off. Under **Preserve**, existing ratings are also kept; remove the stars to have one calculated again. |
| Stars you removed come back | That is intended: no stars means "calculate this again". |
| Scans start at the wrong hour | Choose your **Time zone** on the General tab. The default is UTC. |
| `missing_grants` or `run_skipped` | Select users and libraries on the plugin page and save. |
| `run_waiting` | Navidrome is scanning the library. The run continues by itself. |
| `user_scan_retry`, `user_scan_failed` | The `reason` field shows the error. The user is retried in the next run. |
| `worker_recovered` | Navidrome ended a call that took over 30 seconds. The run resumes; if this repeats, the server is overloaded or the library is very large. |
| `record_reset`, `startup_step_failed` | A stored record was damaged or storage was briefly unavailable. The plugin repairs or retries this itself; a scan request may need repeating. |
| `storage_limit` | The library exceeds the [snapshot capacity](CONFIGURATION.md#performance-controls). |
