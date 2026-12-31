# navidrome-automatic-rating-plugin

**Rate your songs. Let your album and artist ratings follow.**

[![CI](https://img.shields.io/github/actions/workflow/status/JLS1996/navidrome-automatic-rating-plugin/build.yml?branch=main&style=plastic&logo=github&label=CI)](https://github.com/JLS1996/navidrome-automatic-rating-plugin/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=plastic)](LICENSE)
[![Version](https://img.shields.io/github/v/release/JLS1996/navidrome-automatic-rating-plugin?style=plastic&label=version&color=green)](https://github.com/JLS1996/navidrome-automatic-rating-plugin/releases/latest)
[![Tested with Navidrome 0.64.2 and 0.66.0](https://img.shields.io/badge/tested%20with-Navidrome%200.64.2%20%7C%200.66.0-orange?style=plastic)](docs/DEVELOPMENT.md#real-navidrome-integration)

A [Navidrome](https://www.navidrome.org/) plugin that calculates album and artist ratings from each user's song ratings. Your song ratings and music files are never changed.

![You rate songs, the plugin calculates a weighted average, and album and artist ratings appear](docs/images/how-it-works.svg)

## What it looks like

![The same album before and after a scan: unrated, then four stars](docs/images/before-after-album.png)

![Artist list with calculated ratings](docs/images/artists-rated.png)

*Real Navidrome screenshots of a fictional demo library.*

## Install

You need **Navidrome 0.64.2 or newer** with plugins enabled.

1. Download **[navidrome-automatic-rating-plugin.ndp](https://github.com/JLS1996/navidrome-automatic-rating-plugin/releases/latest/download/navidrome-automatic-rating-plugin.ndp)** into Navidrome's plugins folder.
2. In Navidrome, open **Plugins** and rescan, then open the plugin.
3. Choose which **users and libraries** it may use, enable it, and save.

Updating? Follow the [upgrade steps](docs/OPERATIONS.md#upgrade); Navidrome turns a plugin off whenever its file changes.

## First scan

> [!CAUTION]
> With **Preview only** turned off, this plugin changes and can clear album and artist ratings. Back up your Navidrome database first.

1. Leave **Preview only** on. Flip **Scan now** and press **Save**.
2. Look for `Rating scan` in the Navidrome log. It tells you what would change:

   ```text
   Rating scan: Preview finished for anna in 2 s. No ratings were changed.
   Rating scan: Albums: 1 would get a first rating, 2 would change, 4 already correct, 1 without enough rated songs.
   Rating scan: Artists: 5 already correct.
   Rating scan: Biggest changes: "Late Trains" 5★ → 2★, "Quiet Machines" 4★ → 3★.
   ```

3. Happy with the result? Turn **Preview only** off, flip **Scan now** again, and save.

<img src="docs/images/scan-now.png" alt="The Scan now switch" width="480">

After that, it runs every day at 03:00 UTC. Pick your own time zone and start time, or let it run every few hours:

<img src="docs/images/schedule.png" alt="Start time, time zone and how often to run" width="480">

## Settings worth knowing

| Setting | Default |
|---|---|
| Ratings you set yourself | Kept (`Preserve`). Remove the stars to have them calculated again |
| Songs that must be rated | 30%, and at least 1 per album or 3 per artist (all songs if the artist has fewer) |
| How songs count | Higher ratings count more. A simple average or your own weights are possible |
| Artist credits | Album artists |

[See every setting, with pictures →](docs/CONFIGURATION.md)

## More

- [Configuration](docs/CONFIGURATION.md): settings and examples
- [Operations](docs/OPERATIONS.md): upgrades, migration, logs, troubleshooting
- [Technical reference](docs/REFERENCE.md): exact rules, recovery, log fields
- [Development](docs/DEVELOPMENT.md): build and test
- [Audit](docs/AUDIT.md): known limits and what was checked
- [Release notes](RELEASE_NOTES.md) · [Report a problem](https://github.com/JLS1996/navidrome-automatic-rating-plugin/issues) (remove private details from logs)

This plugin was developed with AI assistance. Inspired by [mattnic/navidrome-album-ratings](https://github.com/mattnic/navidrome-album-ratings). [MIT License](LICENSE).
