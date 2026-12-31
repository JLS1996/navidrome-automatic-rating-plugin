# Development

[README](../README.md) · [Technical reference](REFERENCE.md) · [Audit](AUDIT.md)

The runtime is one file, [src/plugin.js](../src/plugin.js). `test/resilience.test.js` covers failure handling, and `test/faults.test.js` replays hundreds of seeded random failure sequences and checks that the final ratings match a run without failures. `test/v07.test.js` covers schedules, time zones, weight choices, returned ratings, and the plain summary.

## Build

CI uses Node.js 22+, Python 3, `zip`, Binaryen v125, and Extism JS PDK v1.7.0. Compiler downloads are checksum-verified. Put `extism-js`, `wasm-merge`, and `wasm-opt` on PATH, or set `EXTISM_JS` to the compiler path.

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run build
npm run test:wasm
```

The build creates `dist/navidrome-automatic-rating-plugin.ndp` containing exactly `manifest.json`, `plugin.wasm`, and `LICENSE`, plus the adjacent `navidrome-automatic-rating-plugin.ndp.sha256` checksum. Run `sha256sum -c navidrome-automatic-rating-plugin.ndp.sha256` from `dist` to verify it. Compiled-WASM tests use simulated host functions and fictional data, including write/clear branches and fresh callback instances. The pinned npm SDK is a development dependency; the deployed plugin requires neither npm nor Python.

[CI](../.github/workflows/build.yml) tests, builds, verifies package contents, runs native scaling/write checks, and tests fresh installs on Navidrome 0.64.2 and 0.66.0 plus upgrades from v0.4.1 and v0.5.1. It then uploads the validated artifact/checksum. Matching version tags publish regular releases; tags with a SemVer suffix such as `-rc.1` publish prereleases.

## Real Navidrome integration

With `ffmpeg` and a checksum-verified official Navidrome 0.64.2 (10114574) or 0.66.0 (759695ae) binary available, run:

```bash
python3 scripts/test-navidrome.py --navidrome /path/to/navidrome
```

The script creates a new temporary library, generated music files, users, database, and plugin storage; it binds only to loopback and never accepts an existing server or data directory. Settings and repeated scan requests are saved through the authenticated native API without restarting the server. Unchanged saves and a later process restart must not replay consumed requests. It checks a custom-quota migration with matching and differing foreign ratings, then repeats it to verify zero writes, zero new adoptions, and unchanged annotation timestamps. Every run reconciles database rating/timestamp changes with summary write counts, including song isolation. It also checks manual ratings, ratings returned by removing their stars, the plain summary, and (on fresh installs) a start time in another time zone, preserve/replace, clears, performing attribution, independent zero-weight exclusions, and unchanged music files. Excluded-only rated sources retain their values; genuinely unrated outputs can still clear. A seeded pending intent checks recovery after lost ownership finalization. Success removes the fixture; failure retains it for diagnosis. This tests a controlled installation, not writes on a user's production library.

## Benchmark

For the native Extism benchmark:

```bash
python3 -m venv .venv
.venv/bin/pip install -r scripts/benchmark-requirements.txt
.venv/bin/python scripts/benchmark-wasm.py --albums 64 128 256
.venv/bin/python scripts/benchmark-wasm.py --albums 256 --write
.venv/bin/python scripts/benchmark-wasm.py --albums 256 --full-scan
```

Run these commands from the repository root. `--wasm /path/to/previous/plugin.wasm` compares builds; `--full-scan` disables skipping. The script reconciles fictional rated/unrated-user outcomes and compares reported peaks with observed checkpoints. Timing separates execution from instance compilation and excludes scheduler delays and real-server latency. `--write` affects only the in-memory fixture. Native Extism avoids the JavaScript development SDK's signed allocation-address limitation in long simulated callbacks.

## Notes

The audit verifier accepts both current and legacy log prefixes. The settings UI uses non-breaking-space Label elements as blank-line spacers. The JSON Forms 2.5.2 renderer in Navidrome 0.64.2 and 0.66.0 fixes vertical layout spacing at zero and ignores margin options; these supported elements give paragraphs and following controls a visible gap without changing configuration values.
