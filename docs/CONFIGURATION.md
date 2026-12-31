# Configuration

[README](../README.md) · [Operations guide](OPERATIONS.md) · [Technical reference](REFERENCE.md)

Change these settings in Navidrome's plugin UI. Follow the [operations guide](OPERATIONS.md#apply-settings-and-permissions) to apply changes. The [manifest](../manifest.json) contains the complete schema.

The settings have four tabs. The tables below use the configuration keys; Navidrome shows readable labels for the same settings.

| Tab | Contains |
|---|---|
| [General](images/settings-general.png) | Preview only, Scan now, schedule, artist credits |
| [Albums](images/settings-albums.png) | Album output, existing ratings, coverage, weights |
| [Artists](images/settings-artists.png) | The same options for artists |
| [Extra](images/settings-extra.png) | Performance and logging |

<details>
<summary>Show the General tab</summary>

![General tab with default settings](images/settings-general.png)

</details>

<details>
<summary>Show the Albums tab</summary>

![Albums tab with default settings](images/settings-albums.png)

</details>

## Choose what to rate

Album and artist settings are independent: choose either output or both, with separate policies, coverage requirements, and weights.

| Setting | Default | What you can change |
|---|---|---|
| `rate_albums` | `true` | Generate album ratings from all songs in each album, including multiple discs. |
| `rate_artists` | `true` | Generate artist ratings from attributed songs across the selected libraries. |
| `artist_attribution` | `album_artist` | Choose album artists or the performing artists credited on each song. |

Disabling an output leaves its ratings in place. Albums and separate editions follow Navidrome's IDs.

For artist attribution, choose:

- **`album_artist`:** every song contributes once to each artist in the album's structured `artists` credits. Use this to rate artists by their album catalogue.
- **`performing_artist`:** each song contributes once to each artist in its structured `artists` credits, including guest-only performers. Composer and instrumental-contributor credits are not automatically included.

Names are never split on punctuation. A four-song album shared by fictional **Aurora Ensemble** and **Cedar Quartet** contributes four songs to each artist's score and coverage denominator. External checks must use **all IDs in `getAlbum.artists`**; the database's single `media_file.album_artist_id` can omit collaborators. The [audit command](OPERATIONS.md#independently-verify-a-calculation) explains each artist's contributing songs.

Artist ratings belong globally to a user and artist; library grants select their inputs. Include the full intended catalogue before replacing an artist's rating.

## Set the coverage requirement

![An album with five of six songs rated and its calculated four-star rating](images/album-rated.png)

*Five of six songs are rated, so the default 30% (two songs) is met.*

An item qualifies only when **both** its percentage and minimum-count requirements are met. Unrated songs count toward coverage but stay out of the average. Rated songs with zero weight are excluded from both requirements.

| Setting | Default | Effect |
|---|---|---|
| `album_minimum_rated_percent` | `30` | Percentage of an album's eligible songs that must have a contributing rating, from 0 to 100. |
| `artist_minimum_rated_percent` | `30` | Percentage of an artist's eligible attributed songs that must have a contributing rating, from 0 to 100. |
| `album_minimum_rated_songs` | `1` | Minimum contributing rated songs for an album, from 1 to 1,000,000. |
| `artist_minimum_rated_songs` | `3` | The same for an artist. An artist with fewer eligible songs needs all of them rated instead. |

An artist with one or two songs can therefore still get a rating, while one rated song no longer decides the rating of an artist with ten. The album count has no such exception: raising it deliberately leaves short releases unrated.

> Before v0.7.0, the artist default was 1. Navidrome's settings page stores every value when you save, so installations that have saved their settings keep **1**. Change it to 3 yourself if you want the new behaviour.

The required count is `max(minimum count, ceil(eligible songs × percentage / 100))`. Eligible songs are all songs except rated songs with zero weight; contributing ratings have positive weight. With default weights, a ten-song album at 30% needs three rated songs, or five if you raise its minimum to five. A percentage of 0 still requires the minimum count.

For example, these changes generate only artist ratings, include credited guest performers, and require at least half the songs and at least five rated songs:

```json
{
  "rate_albums": false,
  "rate_artists": true,
  "artist_attribution": "performing_artist",
  "artist_minimum_rated_percent": 50,
  "artist_minimum_rated_songs": 5
}
```

Examples show only the settings to change; all other settings keep their configured values.

## Choose how much each star rating counts

<img src="images/song-weights.png" alt="Choosing how songs count" width="480">

**How should songs count?** is a separate choice for albums and artists:

| Choice | Weights for 1★ to 5★ | One 5★ song and four 1★ songs give |
|---|---|---|
| Simple average (`simple`) | 1, 1, 1, 1, 1 | 2 stars |
| Favour higher ratings (`favor_high`) | 1, 2, 3, 4, 5 | 3 stars |
| Custom weights (`custom`, default) | Your own five numbers | Depends on your numbers |

The custom numbers start at 1, 2, 3, 4, 5, so a new installation behaves exactly like *Favour higher ratings*. **Custom** is the default so that an update never replaces weights you chose earlier. The five number fields only appear, and only apply, while Custom is selected.

Each custom weight accepts a number from **0 to 10**, including decimals.

| Settings | Defaults |
|---|---|
| `album_weighting`, `artist_weighting` | `custom` |
| `album_one_star_weight` … `album_five_star_weight` | `1, 2, 3, 4, 5` |
| `artist_one_star_weight` … `artist_five_star_weight` | `1, 2, 3, 4, 5` |

The score is `sum(song stars × weight for those stars) / sum(weights)`, using contributing rated songs only. It rounds to the nearest star, with exact ties rounding up: **2.5 → 3**. One 5-star song and four 1-star songs give **3 stars** with default weights (`29/9`), or **2 stars** with equal weights (`9/5`). Longer albums contribute more songs.

### Exclude a star level

With **Custom weights**, set a weight to **0** to exclude that star level from scoring and coverage. For example, exclude 1-star songs from both outputs:

```json
{
  "album_one_star_weight": 0,
  "artist_one_star_weight": 0
}
```

Change either setting independently. At least one of each output's five weights must stay positive, even when that output is disabled. A positive decimal such as `0.1` reduces influence while retaining those songs in coverage.

With 1-star songs excluded, one 5-star song and four 1-star songs produce **5 stars**: one contributing rating out of one eligible song. To require more evidence, raise `*_minimum_rated_songs`. Unrated songs still count toward coverage: seven excluded 1-star songs, two 5-star songs, and three unrated songs need two contributing ratings at 30% (`ceil(5 × 0.30)`).

If every rated song is excluded, the item keeps its existing rating, including under replace with clearing enabled. An item whose songs are genuinely all unrated still follows the clearing policy. Song ratings themselves stay unchanged.

## Decide what happens to existing ratings

| Setting | Default | Choices |
|---|---|---|
| `album_rating_policy`, `artist_rating_policy` | `preserve` | Set `preserve` or `replace` independently for each output. |
| `album_clear_below_threshold`, `artist_clear_below_threshold` | `true` | Clear eligible ratings below coverage, or keep them with `false`. |
| `dry_run` | `true` | Preview decisions; set `false` to apply them. |

**Preserve** protects pre-existing nonzero ratings and detected manual overrides. It can rate an unrated item and continues to refresh ratings generated or adopted by this plugin. A rating you change by hand stays protected.

**To hand one album or artist back to the plugin, remove its stars** in Navidrome. The next scan calculates it again. This also means an item with enough rated songs cannot be kept permanently unrated.

**Replace** permits overwriting manual ratings and values from other plugins. With `dry_run=false`, matching calculated values are adopted without a rating write; eligible differences are overwritten. Later replace runs can overwrite manual edits too. Each change is validated before writing.

When clearing is enabled, an eligible item that no longer meets coverage is reset to **0 (unrated)**. Set the relevant `*_clear_below_threshold=false` to retain that value instead. Preserve still protects unmanaged/manual ratings. Empty, incomplete, or entirely excluded rated sources never trigger a clear; a partially contributing source below coverage can still clear.

For a first run after another ratings plugin, see [migration and ownership](OPERATIONS.md#migrating-from-another-ratings-plugin).

## Schedule

| Setting | Default | What you can change |
|---|---|---|
| `run_time_utc` | `03:00` | Start time as `HH:MM`, in the time zone below. (The key keeps its old name so that existing settings still work.) |
| `time_zone` | `UTC` | Your time zone. Daylight saving is handled automatically. |
| `run_frequency` | `daily` | `daily`, `every_12_hours`, `every_6_hours`, `every_3_hours`, or `hourly`, counted from the start time. |
| `run_now` | `false` | **Scan now**: flip either way and save to request one scan. It normally starts within 10 seconds. |

<img src="images/schedule.png" alt="Start time, time zone and how often to run" width="480">

With a start time of 04:15 and *Every 6 hours*, scans start at 04:15, 10:15, 16:15, and 22:15. If the clocks skip the start time, that day's scan starts an hour later; if the time occurs twice, the scan runs once.

The list covers common time zones. If your city is missing, choose one that always has the same time, or use UTC. The daylight saving rules are part of the plugin, so a future change in law needs a plugin update.

For switch behavior and repeated requests, see [manual runs](OPERATIONS.md#schedule-and-manual-runs).

## Performance controls

| Setting | Default | When to change it |
|---|---|---|
| `skip_unrated_users` | `true` | Set false if you want per-item results for every user, including users with no rated songs. |
| `batch_size` | `25` | Work units per batch, from 1 to 100. Access and the library scan status are checked before each batch. |
| `batch_interval_seconds` | `10` | How often the worker continues unfinished work or checks for requests, from 5 to 300 seconds. |

The unrated-user shortcut validates bulk data and existing ratings first. Ownership history, required clears, or uncertain data force a full scan. Skipped users receive `skipped:true` summaries with zero processed items.

Batches share a budget of up to **20 seconds per callback**. A callback stops just before the next worker tick, so work continues without a gap. Progress is saved at least 5 seconds apart, less often when saving is slow, and always when a callback ends. The budget shrinks when saving is slow, to stay below Navidrome's 30-second limit for plugin calls. Keep the defaults unless tuning a large library.

There is no verified maximum song count, and very large libraries take disproportionately longer. Snapshot capacity is **24 MiB**, with **64 MB** total plugin storage. Use the progress logs to assess runtime and storage use for your catalogue. A small checkpoint after completion is not the active storage peak.

## Logging settings

| Setting | Default | Choices |
|---|---|---|
| `detail_logging` | `debug` | `debug`: item records require server debug logging. `info`: show each item at info level. `off`: hide routine item records. Errors remain visible. |
| `audit_logging` | `false` | Set true to capture source evidence for independent calculation checks. |

The plain-language `Rating scan` lines always appear at info level.

Keep `audit_logging=false` for normal daily use. Audit mode forces full scans for every user, bypasses the unrated-user precheck, and can substantially increase runtime and private log volume. See [monitoring and verification](OPERATIONS.md#monitoring-and-results) for summary counters, repeat-run checks, and local audits.
