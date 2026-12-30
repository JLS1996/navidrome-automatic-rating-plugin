# navidrome-automatic-rating-plugin v0.6.0

A reliability and speed release. Rating calculations, defaults, permissions, and stored ownership records are unchanged.

## Fixed

- **Scans could stop for good.** Navidrome ends any plugin call after 30 seconds. If that happened, the plugin lost its timer until it was reloaded. It now resumes from its last checkpoint by itself.
- **A Navidrome library scan could use up the day's run.** The plugin now waits and continues afterwards.
- **One failing user could block everyone else.** Failures are retried up to five times in a row; then the next user is processed.
- **Adding or removing a user or library cancelled the run.** It now restarts with the new access.
- **Damaged bookkeeping records or a brief storage error at startup could stop all runs.** The plugin now repairs or retries them.
- Users whose names contain quotes or backslashes, or differ only in upper/lower case, are handled correctly by the unrated-user shortcut.

## Improved

- **Much faster.** In the simulated 1,200-album benchmark, execution fell from 59 to 3 seconds. Real servers gain less, because Navidrome's own response time is unchanged.
- Repeat runs no longer rewrite ownership records that are already correct.
- **Scan now** is a clearly labelled switch. Navidrome does not offer plugins a button.
- Tested with Navidrome 0.64.2 and 0.66.0.
- Shorter README, new pictures, and corrected documentation.

## Upgrade

1. Check the download's [checksum](https://github.com/JLS1996/navidrome-automatic-rating-plugin/blob/main/docs/OPERATIONS.md#verify-a-download).
2. Replace the installed package. Keep its **current filename** (older installs use `automatic-ratings.ndp`) and do not install a second copy.
3. Restart Navidrome, then **enable the plugin again**: Navidrome turns a plugin off whenever its file changes.

Settings and ownership records are kept. Requires Navidrome 0.64.2 or newer.
