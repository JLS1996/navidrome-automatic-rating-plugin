# navidrome-automatic-rating-plugin v0.7.0

Easier to schedule, easier to read, faster, and much more reliable. v0.6.0 was not published separately, so this release also contains its fixes.

## Changed behaviour

- **Removing the stars now means "calculate this again".** Previously, a rating you removed stayed empty for good under Preserve. The next scan now rates such albums and artists again if enough songs are rated. This includes ones you emptied before updating.
- **New default for artists: at least 3 rated songs**, or all of them if the artist has fewer. If you have ever saved the plugin's settings, Navidrome stored the old value 1 and keeps it. Set **Minimum rated songs (count)** on the Artists tab to 3 if you want the new default.

Try a scan with **Preview only** first if you are unsure what will change.

## New

- **Your time zone.** Choose a start time in local time; daylight saving is handled automatically. Existing schedules stay in UTC until you choose a zone.
- **Run more often:** every 12, 6, or 3 hours, or every hour.
- **How should songs count?** Choose *Simple average*, *Favour higher ratings*, or *Custom weights*, each with an example. Your existing weights stay as they are, under *Custom weights*.
- **A readable result.** After each scan, look for `Rating scan` in the Navidrome log: how many ratings changed, and the biggest changes.

## Fixed since v0.5.1

- **Scans could stop for good.** Navidrome ends any plugin call after 30 seconds. If that happened, the plugin lost its timer until it was reloaded. It now resumes from its last checkpoint by itself.
- **A Navidrome library scan could use up the day's run.** The plugin now waits and continues afterwards.
- **One failing user could block everyone else.** Failures are retried up to five times in a row; then the next user is processed.
- **Adding or removing a user or library cancelled the run.** It now restarts with the new access.
- **Damaged bookkeeping records or a brief storage error at startup could stop all runs.** The plugin now repairs or retries them.

## Improved

- **Faster again.** On a copy of a real library, one preview took 40 seconds instead of 58 with v0.6.0. Other servers will differ.
- **Scan now** is a clearly labelled switch.
- Tested with Navidrome 0.64.2 and 0.66.0.
- Calls keep more time in reserve below Navidrome's 30-second limit when saving progress is slow.

## Upgrade

1. Back up your Navidrome database, and check the download's [checksum](https://github.com/JLS1996/navidrome-automatic-rating-plugin/blob/main/docs/OPERATIONS.md#verify-a-download).
2. Replace the installed package. Keep its **current filename** (older installs use `automatic-ratings.ndp`) and do not install a second copy.
3. Restart Navidrome, then **enable the plugin again**: Navidrome turns a plugin off whenever its file changes.

Settings and ownership records are kept. Requires Navidrome 0.64.2 or newer.
