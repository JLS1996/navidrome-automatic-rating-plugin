"use strict";

const VERSION = "0.7.0";
const NAME = "navidrome-automatic-rating-plugin";
const AUDIT_SOURCE_FORMAT = "structured_song_ratings_v1";
// Keep the durable namespace and host export names compatible with existing installs.
const PREFIX = "automatic-ratings:v1:";
const STATE_KEY = PREFIX + "scan";
const MANUAL_KEY = PREFIX + "manual";
const DAILY_KEY = PREFIX + "daily";
const HANDLED_KEY = PREFIX + "daily-handled";
const SCHEDULE_KEY = PREFIX + "schedule";
const METRICS_KEY = PREFIX + "snapshot-metrics";
const WORKER_ID = "automatic-ratings-worker";
const LOCK_ID = "automatic-ratings-lock";
const DAILY_ID = "automatic-ratings-daily";
const BUDGET_MS = 20000;
// Navidrome terminates any plugin call after 30 seconds, without running its
// cleanup. A lock may only be considered abandoned well after that.
const HOST_LIMIT_MS = 30000, LOCK_SECONDS = 60;
// Encoding a checkpoint costs far more than reading an album. Batches within
// one callback share a checkpoint when they finish close together.
const CHECKPOINT_MS = 5000;
const MAX_USER_ATTEMPTS = 5;
const PAGE_SIZE = 500;
const MAX_STATE_BYTES = 24 * 1024 * 1024;
// Reserve more than the maximum growth of all mutable counters/timestamps in
// one unit. Collection growth is charged separately, without encoding the
// entire snapshot for every target. Checkpoints reset this conservative bound.
const UNIT_GROWTH_BYTES = 2048;
const STAR_NAMES = ["one", "two", "three", "four", "five"];
// The host offers no time zone data to plugins and its official container image
// does not install any, so local start times are calculated here:
// [standard offset from UTC in minutes, daylight saving rule].
const ZONES = {
  "UTC": [0], "Europe/London": [0, "eu"], "Europe/Lisbon": [0, "eu"], "Europe/Berlin": [60, "eu"], "Europe/Athens": [120, "eu"],
  "Europe/Istanbul": [180], "Europe/Moscow": [180],
  "Africa/Lagos": [60], "Africa/Johannesburg": [120], "Africa/Nairobi": [180],
  "Asia/Dubai": [240], "Asia/Karachi": [300], "Asia/Kolkata": [330], "Asia/Dhaka": [360], "Asia/Bangkok": [420],
  "Asia/Singapore": [480], "Asia/Tokyo": [540],
  "Australia/Perth": [480], "Australia/Darwin": [570], "Australia/Adelaide": [570, "au"], "Australia/Brisbane": [600],
  "Australia/Sydney": [600, "au"], "Pacific/Auckland": [720, "nz"],
  "America/St_Johns": [-210, "us"], "America/Halifax": [-240, "us"], "America/New_York": [-300, "us"], "America/Chicago": [-360, "us"],
  "America/Denver": [-420, "us"], "America/Phoenix": [-420], "America/Los_Angeles": [-480, "us"], "America/Anchorage": [-540, "us"],
  "Pacific/Honolulu": [-600], "America/Mexico_City": [-360], "America/Bogota": [-300], "America/Sao_Paulo": [-180],
};
const FREQUENCIES = { daily: 24, every_12_hours: 12, every_6_hours: 6, every_3_hours: 3, hourly: 1 };
const WEIGHTINGS = { simple: [1, 1, 1, 1, 1], favor_high: [1, 2, 3, 4, 5], custom: null };
const CHOICES = { artist_attribution: ["album_artist", "performing_artist"], detail_logging: ["debug", "info", "off"],
  album_rating_policy: ["preserve", "replace"], artist_rating_policy: ["preserve", "replace"],
  album_weighting: Object.keys(WEIGHTINGS), artist_weighting: Object.keys(WEIGHTINGS),
  time_zone: Object.keys(ZONES), run_frequency: Object.keys(FREQUENCIES) };
const MINUTE_MS = 60000, DAY_MS = 1440 * MINUTE_MS;
const DEFAULTS = {
  rate_albums: true, rate_artists: true, artist_attribution: "album_artist",
  album_rating_policy: "preserve", artist_rating_policy: "preserve",
  album_minimum_rated_percent: 30, artist_minimum_rated_percent: 30,
  album_minimum_rated_songs: 1, artist_minimum_rated_songs: 3,
  album_clear_below_threshold: true, artist_clear_below_threshold: true,
  dry_run: true, run_now: false, run_time_utc: "03:00", time_zone: "UTC", run_frequency: "daily",
  batch_size: 25, batch_interval_seconds: 10, detail_logging: "debug",
  skip_unrated_users: true, audit_logging: false,
  // Navidrome's settings page stores defaults as soon as it is saved. A preset
  // as default would silently replace weights chosen in an earlier version.
  album_weighting: "custom", artist_weighting: "custom",
};
for (const kind of ["album", "artist"]) {
  STAR_NAMES.forEach((star, i) => { DEFAULTS[`${kind}_${star}_star_weight`] = i + 1; });
}
Object.freeze(DEFAULTS);
const OUTCOMES = ["updated", "unchanged", "preserved", "belowQuota", "empty", "failed"];
const COUNTERS = ["processed", ...OUTCOMES, "quotaFailures", "cleared", "adopted", "manualOverrides"];

function readSettings(read) {
  const result = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    const raw = read(key);
    if (raw === undefined || raw === null || raw === "") { result[key] = fallback; continue; }
    if (typeof fallback === "boolean") {
      if (![true, false, "true", "false"].includes(raw)) throw Error(`${key} must be boolean`);
      result[key] = raw === true || raw === "true";
    } else if (typeof fallback === "number") {
      const value = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
      const [min, max] = key.endsWith("_weight") ? [0, 10] : key.endsWith("_percent") ? [0, 100] :
        key.endsWith("_songs") ? [1, 1000000] : key === "batch_size" ? [1, 100] : [5, 300];
      if (!Number.isFinite(value) || value < min || value > max || (!key.endsWith("_weight") && !Number.isInteger(value))) {
        throw Error(`${key} must be ${key.endsWith("_weight") ? "a number" : "an integer"} between ${min} and ${max}`);
      }
      result[key] = value;
    } else if (key === "run_time_utc") {
      if (typeof raw !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(raw)) throw Error("run_time_utc must be HH:MM");
      result[key] = raw;
    } else {
      const choices = CHOICES[key];
      if (!choices.includes(raw)) throw Error(`${key} must be one of ${choices.join(", ")}`);
      result[key] = raw;
    }
  }
  for (const kind of ["album", "artist"]) {
    // From here on, only the effective weights matter.
    WEIGHTINGS[result[`${kind}_weighting`]]?.forEach((weight, i) => { result[`${kind}_${STAR_NAMES[i]}_star_weight`] = weight; });
    if (!STAR_NAMES.some(star => result[`${kind}_${star}_star_weight`] > 0)) {
      throw Error(`${kind} weights must include at least one positive value`);
    }
  }
  return result;
}
function signature(settings) {
  return JSON.stringify(Object.entries(settings).filter(([key]) => ![
    "run_now", "run_time_utc", "time_zone", "run_frequency", "batch_size", "batch_interval_seconds", "detail_logging",
    "album_weighting", "artist_weighting", // The effective weights are compared instead.
  ].includes(key)).sort(([a], [b]) => compare(a, b)));
}
function sunday(year, month, nth) {
  // The nth Sunday of a month (from 0), or the last one for -1, at 00:00 UTC.
  const first = nth < 0 ? new Date(Date.UTC(year, month + 1, 0)) : new Date(Date.UTC(year, month, 1));
  return first.getTime() + (nth < 0 ? -first.getUTCDay() : (7 - first.getUTCDay()) % 7 + 7 * nth) * DAY_MS;
}
function daylightSaving(rule, standard, at) {
  if (!rule) return false;
  const year = new Date(at + standard * MINUTE_MS).getUTCFullYear();
  // Changes at a local hour are expressed in standard time.
  const local = (month, nth, hour) => sunday(year, month, nth) + (hour * 60 - standard) * MINUTE_MS;
  if (rule === "eu") return at >= sunday(year, 2, -1) + 60 * MINUTE_MS && at < sunday(year, 9, -1) + 60 * MINUTE_MS;
  if (rule === "us") return at >= local(2, 1, 2) && at < local(10, 0, 1);
  return at < local(3, 0, 2) || at >= (rule === "nz" ? local(8, -1, 2) : local(9, 0, 2));
}
function nextOccurrence(minuteOfDay, [standard, rule], after) {
  const today = Math.floor((after + standard * MINUTE_MS) / DAY_MS);
  for (let day = today - 1; ; day++) {
    let at = (day * 1440 + minuteOfDay - standard) * MINUTE_MS;
    // A time skipped by daylight saving runs an hour later on that day.
    if (daylightSaving(rule, standard, at) && daylightSaving(rule, standard, at - 60 * MINUTE_MS)) at -= 60 * MINUTE_MS;
    if (at > after) return at;
  }
}
function nextRun(settings, at) {
  const [hour, minute] = settings.run_time_utc.split(":").map(Number), every = FREQUENCIES[settings.run_frequency];
  // Do not replace a schedule in the moment it fires.
  const after = at - MINUTE_MS;
  let next = Infinity;
  for (let slot = 0; slot < 24; slot += every) {
    next = Math.min(next, nextOccurrence((hour + slot) % 24 * 60 + minute, ZONES[settings.time_zone], after));
  }
  return next;
}
// Only the next run is scheduled, by its exact date; the worker then schedules
// the following one. A repeating UTC time would run twice or not at all on the
// day of a daylight saving change.
function scheduleExpression(settings, at) {
  const next = new Date(nextRun(settings, at));
  return `CRON_TZ=UTC ${next.getUTCMinutes()} ${next.getUTCHours()} ${next.getUTCDate()} ${next.getUTCMonth() + 1} *`;
}
// A plugin instance's configuration cannot change: saving settings reloads the
// plugin. Each host read is slow enough to dominate a scan when repeated.
function cachedReader(read) {
  const values = new Map();
  return key => { if (!values.has(key)) values.set(key, read(key)); return values.get(key); };
}
function scannerActive() {
  const error = Error("Library scanner is active; the run continues after indexing finishes");
  error.scannerActive = true; return error;
}
function compare(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function validId(id) { return typeof id === "string" && id.length > 0 && id.length <= 1024; }
function starRating(value, omittedZero = false) {
  if (value === undefined && omittedZero) return 0;
  if (!Number.isInteger(value) || value < 0 || value > 5) throw Error("Invalid or missing userRating");
  return value;
}
function emptyHistogram() { return [0, 0, 0, 0, 0, 0]; }
function calculateRating(histogram, { minimumRatedPercent = 30, minimumRatedSongs = 1, weights = [1, 2, 3, 4, 5],
  allSongsSuffice = false } = {}) {
  if (!Array.isArray(histogram) || histogram.length !== 6 ||
      histogram.some(n => !Number.isSafeInteger(n) || n < 0)) throw Error("Invalid song histogram");
  if (!Number.isInteger(minimumRatedPercent) || minimumRatedPercent < 0 || minimumRatedPercent > 100 ||
      !Number.isSafeInteger(minimumRatedSongs) || minimumRatedSongs < 1) throw Error("Invalid quota");
  if (!Array.isArray(weights) || weights.length !== 5 || weights.some(w => !Number.isFinite(w) || w < 0 || w > 10) ||
      !weights.some(w => w > 0)) {
    throw Error("Invalid weights");
  }
  const totalSongs = histogram.reduce((sum, n) => sum + n, 0);
  if (!Number.isSafeInteger(totalSongs)) throw Error("Song count overflow");
  const unratedSongs = histogram[0], ratedSongs = totalSongs - unratedSongs;
  const excludedSongs = weights.reduce((sum, w, i) => sum + (w === 0 ? histogram[i + 1] : 0), 0);
  const eligibleSongs = totalSongs - excludedSongs, contributingRatedSongs = ratedSongs - excludedSongs;
  // Split before multiplying so even safe-integer song counts keep an exact
  // percentage ceiling (the intermediate count * percent can exceed 2^53).
  const minimum = allSongsSuffice ? Math.min(minimumRatedSongs, Math.max(1, eligibleSongs)) : minimumRatedSongs;
  const requiredRatedSongs = Math.max(minimum,
    Math.floor(eligibleSongs / 100) * minimumRatedPercent + Math.ceil((eligibleSongs % 100) * minimumRatedPercent / 100));
  const meetsThreshold = eligibleSongs > 0 && contributingRatedSongs >= requiredRatedSongs;
  let sum = 0, weight = 0;
  for (let stars = 1; stars <= 5; stars++) {
    sum += histogram[stars] * stars * weights[stars - 1];
    weight += histogram[stars] * weights[stars - 1];
  }
  let score = null, rating = 0;
  if (meetsThreshold) {
    if (weights.every(Number.isInteger) && Number.isSafeInteger(sum) && Number.isSafeInteger(weight)) {
      score = sum / weight;
      const remainder = sum % weight;
      rating = (sum - remainder) / weight + (remainder >= weight / 2 ? 1 : 0);
    } else {
      // Decimal settings must not turn an exact half-star tie into a value just
      // below it through binary floating-point arithmetic. Scale their decimal
      // representations to integers and compare the rational value exactly.
      // Values below 1 may use scientific notation, including subnormal values.
      const decimals = weights.map(w => {
        const [mantissa, exponent = "0"] = String(w).split("e");
        const [whole, fraction = ""] = mantissa.split(".");
        return { coefficient: BigInt(whole + fraction), exponent: Number(exponent) - fraction.length };
      });
      const exponent = Math.min(...decimals.map(value => value.exponent));
      const scaled = decimals.map(value => value.coefficient * 10n ** BigInt(value.exponent - exponent));
      let numerator = 0n, denominator = 0n;
      for (let stars = 1; stars <= 5; stars++) {
        const weightedCount = BigInt(histogram[stars]) * scaled[stars - 1];
        numerator += weightedCount * BigInt(stars); denominator += weightedCount;
      }
      // Keep the logged approximation finite even when the common decimal
      // scale exceeds Number's range. The star decision uses the exact ratio.
      const precision = 1n << 53n;
      score = Number(numerator / denominator) + Number((numerator % denominator) * precision / denominator) / Number(precision);
      rating = Number((2n * numerator + denominator) / (2n * denominator));
    }
  }
  return { score, rating, totalSongs, ratedSongs, unratedSongs, excludedSongs, eligibleSongs, contributingRatedSongs,
    requiredRatedSongs, meetsThreshold };
}
function calculateFor(kind, histogram, settings) {
  return calculateRating(histogram, { minimumRatedPercent: settings[`${kind}_minimum_rated_percent`],
    minimumRatedSongs: settings[`${kind}_minimum_rated_songs`], allSongsSuffice: kind === "artist",
    weights: STAR_NAMES.map(star => settings[`${kind}_${star}_star_weight`]) });
}
function credits(value) {
  if (!Array.isArray(value) || value.length === 0) throw Error("Structured artist credits are unavailable");
  const result = new Map();
  for (const artist of value) {
    if (!artist || !validId(artist.id) || typeof artist.name !== "string") throw Error("Invalid structured artist credit");
    result.set(artist.id, { id: artist.id, name: artist.name });
  }
  return [...result.values()].sort((a, b) => compare(a.id, b.id));
}
function validateAlbum(album, expected) {
  if (!album || album.id !== expected.id || !Number.isSafeInteger(album.songCount) || album.songCount < 0 ||
      album.songCount !== expected.songCount || !Array.isArray(album.song ?? []) ||
      (album.song ?? []).length !== album.songCount) throw Error("Invalid album or incomplete song list");
  starRating(album.userRating); // OpenSubsonic album ratings are explicit, including zero.
  const seen = new Set(), histogram = emptyHistogram();
  const songs = (album.song ?? []).map(song => {
    if (!song || !validId(song.id) || song.albumId !== album.id || seen.has(song.id) || song.isDir === true) {
      throw Error("Invalid, duplicate, or incorrectly grouped song");
    }
    seen.add(song.id);
    // Navidrome Child.userRating has omitempty: absent means unrated. The API
    // wrapper requires Navidrome + OpenSubsonic before accepting these objects.
    const rating = starRating(song.userRating, !Object.prototype.hasOwnProperty.call(song, "userRating"));
    histogram[rating]++;
    return { id: song.id, userRating: rating, artists: song.artists };
  }).sort((a, b) => compare(a.id, b.id));
  return { songs, histogram };
}
function attributedSongs(album, songs, settings) {
  if (!settings.rate_artists) return songs.map(song => ({ id: song.id, rating: song.userRating, artists: [] }));
  const albumArtists = settings.artist_attribution === "album_artist" && songs.length ? credits(album.artists) : null;
  return songs.map(song => ({ id: song.id, rating: song.userRating,
    artists: albumArtists || credits(song.artists) }));
}
function fingerprint(songs) {
  return JSON.stringify(songs.map(song => [song.id, song.rating, song.artists.map(artist => artist.id)]));
}
function emptyCounts() {
  return { ...Object.fromEntries(COUNTERS.map(key => [key, 0])), ratingCounts: emptyHistogram() };
}
function addCounts(target, source) {
  for (const key of COUNTERS) target[key] += source[key];
  source.ratingCounts.forEach((count, i) => { target.ratingCounts[i] += count; });
}
function validCounts(c) {
  return c && COUNTERS.every(key => Number.isSafeInteger(c[key]) && c[key] >= 0) &&
    Array.isArray(c.ratingCounts) && c.ratingCounts.length === 6 &&
    c.ratingCounts.every(n => Number.isSafeInteger(n) && n >= 0) &&
    c.processed === OUTCOMES.reduce((sum, key) => sum + c[key], 0) &&
    c.updated === c.ratingCounts.reduce((sum, n) => sum + n, 0) && c.cleared === c.ratingCounts[0];
}
function asciiJSON(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g,
    ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
// The runtime's btoa/atob are JavaScript loops, which took most of the time for
// large snapshots. Its native converters are used where they exist.
const NATIVE_BASE64 = typeof Host !== "undefined" && typeof Host.arrayBufferToBase64 === "function";
function toBase64(ascii) {
  return NATIVE_BASE64 && ascii ? Host.arrayBufferToBase64(new TextEncoder().encode(ascii).buffer) : btoa(ascii);
}
function fromBase64(value) {
  if (NATIVE_BASE64) {
    try { return new TextDecoder().decode(Host.base64ToArrayBuffer(value)); }
    catch { /* atob reports a useful reason for damaged data. */ }
  }
  return atob(value);
}
function encode(value) { return toBase64(asciiJSON(value)); }
function decode(value) { return JSON.parse(fromBase64(value)); }
function ownerKey(user, kind, id) {
  // Host keys are limited to 256 UTF-8 bytes. Encode identifiers without leaking
  // them to any external service; unusually long keys fail before a rating write.
  const key = PREFIX + "owner:" + JSON.stringify([user, kind, id]);
  if (unescape(encodeURIComponent(key)).length > 256) throw Error("Ownership key exceeds host limit");
  return key;
}
function validOwner(owner) {
  return owner && owner.version === 1 && typeof owner.manual === "boolean" &&
    (owner.rating === null || (Number.isInteger(owner.rating) && owner.rating >= 0 && owner.rating <= 5)) &&
    (owner.pending === null || (owner.pending && [owner.pending.before, owner.pending.target].every(v =>
      Number.isInteger(v) && v >= 0 && v <= 5)));
}
function resolveOwner(owner, current) {
  if (!owner) return { owner: null, recovered: false, manualOverride: false };
  if (!validOwner(owner)) throw Error("Corrupt ownership record; rating left untouched");
  let next = { ...owner }, recovered = false;
  if (owner.pending) {
    if (current === owner.pending.target) {
      next = { version: 1, rating: current, manual: false, pending: null };
      recovered = true;
    } else if (current === owner.pending.before) next.pending = null;
    else next = { version: 1, rating: null, manual: true, pending: null };
  }
  // No stars means "calculate this again", also after a manual rating.
  if (current === 0 && (next.manual || next.rating > 0)) {
    return { owner: { version: 1, rating: null, manual: false, pending: null }, recovered, manualOverride: false };
  }
  const manualOverride = next.manual || (next.rating !== null && current !== next.rating);
  if (manualOverride) next = { version: 1, rating: null, manual: true, pending: null };
  return { owner: next, recovered, manualOverride };
}
function allRatedSongsExcluded(result) {
  return result.excludedSongs > 0 && result.contributingRatedSongs === 0;
}
function decideRating(result, current, owner, policy, clear) {
  if (!result.totalSongs) return { outcome: "empty", action: "skip_empty", target: null, reason: "no_songs" };
  if (allRatedSongsExcluded(result)) return { outcome: "empty", action: "skip_excluded", target: null,
    reason: "no_contributing_rated_songs" };
  if (policy === "preserve" && (owner?.manual || (owner?.rating === null || !owner) && current > 0)) {
    return { outcome: "preserved", action: "preserve", target: null,
      reason: owner?.manual ? "manual_override" : "existing_unmanaged_rating" };
  }
  if (!result.meetsThreshold && (!clear || current === 0)) {
    return { outcome: "belowQuota", action: "keep_below_quota", target: null,
      reason: clear ? "already_unrated" : "clearing_disabled" };
  }
  if (current === result.rating) return { outcome: "unchanged", action: "match", target: current, reason: "rating_matches" };
  return { outcome: "updated", action: result.rating === 0 ? "clear" : "update", target: result.rating,
    reason: result.meetsThreshold ? "calculated_from_songs" : "below_quota" };
}

const REPORT_CHANGES = 5, REPORT_NAME = 80;
function emptyReport() { return { albums: [0, 0, 0], artists: [0, 0, 0], changes: [] }; } // [first, changed, cleared]
function validReport(report) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  return report && [report.albums, report.artists].every(x => Array.isArray(x) && x.length === 3 && x.every(count)) &&
    Array.isArray(report.changes) && report.changes.length <= REPORT_CHANGES && report.changes.every(x => Array.isArray(x) &&
      typeof x[0] === "string" && x[0].length <= REPORT_NAME && [x[1], x[2]].every(n => count(n) && n <= 5));
}
function recordChange(report, kind, name, from, to) {
  report[`${kind}s`][from === 0 ? 0 : to === 0 ? 2 : 1]++;
  if (from === 0) return;
  // One line per summary: no line breaks, and no half of an emoji at the cut.
  const text = name.replace(/[\u0000-\u001f\u007f]+/g, " ");
  report.changes.push([text.length > REPORT_NAME ? text.slice(0, REPORT_NAME - 1).replace(/[\ud800-\udbff]$/, "") + "…" : text, from, to]);
  report.changes.sort((a, b) => Math.abs(b[1] - b[2]) - Math.abs(a[1] - a[2]));
  report.changes.length = Math.min(report.changes.length, REPORT_CHANGES);
}
function plainSummary(c, settings, elapsedMs) {
  if (c.skipped) return [`No rated songs for ${c.user}, nothing to do.`];
  const preview = settings.dry_run, seconds = Math.round(elapsedMs / 1000);
  const time = seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  const lines = [`${preview ? "Preview" : "Scan"} finished for ${c.user} in ${time}.${preview ? " No ratings were changed." : ""}`];
  for (const kind of ["albums", "artists"]) if (settings[`rate_${kind}`]) {
    const counts = c[`${kind}Summary`], [first, changed, cleared] = c.report[kind];
    const parts = [[first, preview ? "would get a first rating" : "got a first rating"], [changed, preview ? "would change" : "changed"],
      [cleared, preview ? "would be cleared" : "cleared"], [counts.unchanged, "already correct"], [counts.preserved, "protected"],
      [counts.belowQuota, "without enough rated songs"], [counts.empty, "skipped"], [counts.failed, "not updated because of errors"]];
    lines.push(`${kind === "albums" ? "Albums" : "Artists"}: ${parts.filter(([n]) => n).map(([n, text]) => `${n} ${text}`).join(", ") || "none found"}.`);
  }
  const stars = n => n ? `${n}★` : "unrated";
  if (c.report.changes.length) lines.push(`Biggest changes: ${c.report.changes.map(([name, from, to]) =>
    `"${name}" ${stars(from)} → ${stars(to)}`).join(", ")}.`);
  if (!c.complete) lines.push(`Some songs could not be read${settings.rate_artists ? ", so artist ratings were left as they are" : ""}. The next scan tries again.`);
  return lines;
}

function createPlugin({ host, readConfig, log = () => {}, now = () => Date.now(), maxStateBytes = MAX_STATE_BYTES }) {
  let measuredState = null, reservedBytes = 0;
  let metricsState = null, metrics = null, checkpointAt = -Infinity, unsaved = false, saveMs = 0, configuration = null;
  // Settings are checked after every item, but parsed only when they changed.
  function currentConfiguration() {
    const keys = Object.keys(DEFAULTS), raw = keys.map(key => readConfig(key));
    if (!configuration || raw.some((value, i) => value !== configuration.raw[i])) {
      const settings = readSettings(key => raw[keys.indexOf(key)]);
      configuration = { raw, settings, signature: signature(settings) };
    }
    return configuration;
  }
  function call(name, input = {}) {
    const response = host(name, input);
    if (!response || typeof response !== "object" || Array.isArray(response)) throw Error(`${name}: invalid response`);
    if (response.error) throw Error(`${name}: ${response.error}`);
    return response;
  }
  function api(endpoint, user, params = {}) {
    const query = Object.entries({ ...params, u: user }).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
    const raw = call("subsonicapi_call", { uri: `${endpoint}?${query}` }).responseJson;
    if (typeof raw !== "string") throw Error(`${endpoint}: missing JSON`);
    const response = JSON.parse(raw)?.["subsonic-response"];
    if (!response || response.status !== "ok") throw Error(`${endpoint}: ${response?.error?.message || "API failure"}`);
    if (response.type !== "navidrome" || response.openSubsonic !== true) throw Error("Navidrome OpenSubsonic responses are required");
    return response;
  }
  function stored(key) {
    const r = call("kvstore_get", { key });
    // Navidrome's Go response omits both exists=false and an empty value.
    if (r.exists === undefined && r.value === undefined) return { exists: false };
    // An existing zero-byte value is saved-data corruption, not a read outage;
    // let the decoder handle it (and reset a corrupt scan checkpoint).
    if (r.exists === true && r.value === undefined) return { exists: true, value: "" };
    if (typeof r.exists !== "boolean" || (r.exists && typeof r.value !== "string")) throw Error("Invalid storage response");
    return r;
  }
  function get(key) { const r = stored(key); return r.exists ? decode(r.value) : null; }
  // Small bookkeeping records must never block the plugin. A failed read still
  // throws, so an outage is retried; only unreadable contents are discarded.
  function record(key, valid) {
    const r = stored(key);
    if (!r.exists) return { value: null, damaged: false };
    try {
      const value = decode(r.value);
      if (value === null || valid(value)) return { value, damaged: false };
    } catch (_) { /* Reported below. */ }
    event("error", "record_reset", { record: key.slice(PREFIX.length), action: "discard_damaged_value" });
    put(key, null);
    return { value: null, damaged: true };
  }
  function put(key, value) { call("kvstore_set", { key, value: encode(value) }); }
  function event(level, eventName, data = {}) {
    log(level, `${NAME}: ${JSON.stringify({ schemaVersion: 1, event: eventName, ...data })}`);
  }
  function assignedUsers() {
    const users = call("users_getusers").result ?? [];
    if (!Array.isArray(users) || users.some(u => !u || !validId(u.userName))) throw Error("Invalid assigned users");
    return [...new Set(users.map(u => u.userName))].sort(compare);
  }
  function grantedLibraries() {
    const libraries = call("library_getalllibraries").result ?? [];
    if (!Array.isArray(libraries) || libraries.some(l => !l || !Number.isSafeInteger(l.id) || l.id < 1)) throw Error("Invalid library grants");
    return [...new Set(libraries.map(l => l.id))].sort((a, b) => a - b);
  }
  function userScope(user, grants) {
    const folders = api("getMusicFolders", user).musicFolders;
    if (!folders || typeof folders !== "object" || !Array.isArray(folders.musicFolder ?? [])) throw Error("Invalid music folders response");
    const ids = (folders.musicFolder ?? []).map(f => {
      if (!f || !Number.isSafeInteger(f.id) || f.id < 1) throw Error("Invalid music folder");
      return f.id;
    });
    return [...new Set(ids.filter(id => grants.includes(id)))].sort((a, b) => a - b);
  }
  function assertNotScanning(user) {
    const status = api("getScanStatus", user).scanStatus;
    if (!status || typeof status.scanning !== "boolean") throw Error("Missing scan status");
    if (status.scanning) throw scannerActive();
  }
  function freshState() {
    return { version: 3, active: false, signature: "", startedAt: 0, completedAt: null,
      users: [], grants: [], userIndex: 0, current: null, usersCompleted: 0,
      sourceReadStartedAt: null, sourceReadCompletedAt: null, sourceVerifiedAt: null, sourceReadMode: "album",
      totals: { albums: emptyCounts(), artists: emptyCounts(), sourceErrors: 0, scannedSongs: 0, ratedSongs: 0,
        preflightSongs: 0, usersSkipped: 0 } };
  }
  function loadState() {
    // A failed read is not evidence of a corrupt checkpoint. Let the worker
    // retry without overwriting progress when the storage backend recovers.
    const saved = stored(STATE_KEY);
    let state;
    try {
      state = saved.exists ? decode(saved.value) : null;
      if (!state) return freshState();
      if (state.version === 1 || state.version === 2) {
        event("info", "checkpoint_upgraded", { action: "wait_for_new_request", previousRunActive: state.active === true,
          reason: "snapshot_format_changed_ownership_retained" });
        state = freshState(); put(STATE_KEY, state); return state;
      }
      // Checkpoints of earlier versions have no report yet.
      if (state.current && !validReport(state.current.report)) state.current.report = emptyReport();
      if (state.version !== 3 || typeof state.active !== "boolean" || typeof state.signature !== "string" ||
          !Array.isArray(state.users) || state.users.some(u => !validId(u)) || !Array.isArray(state.grants) ||
          state.grants.some(id => !Number.isSafeInteger(id) || id < 1) ||
          !["undefined", "boolean"].includes(typeof state.waiting) || !["undefined", "boolean"].includes(typeof state.restart) ||
          !(state.saveMs === undefined || Number.isSafeInteger(state.saveMs) && state.saveMs >= 0) ||
          !(state.attempts === undefined || Number.isSafeInteger(state.attempts) && state.attempts >= 0) ||
          !Number.isSafeInteger(state.userIndex) || state.userIndex < 0 || state.userIndex > state.users.length ||
          state.usersCompleted !== state.userIndex ||
          ![state.startedAt, state.totals?.sourceErrors, state.totals?.scannedSongs, state.totals?.ratedSongs,
            state.totals?.preflightSongs, state.totals?.usersSkipped].every(n => Number.isSafeInteger(n) && n >= 0) ||
          state.totals.usersSkipped > state.usersCompleted ||
          !["album", "song_pages", "mixed"].includes(state.sourceReadMode) ||
          state.totals.ratedSongs > state.totals.scannedSongs ||
          !validSourceTimes(state) ||
          (state.completedAt !== null && (!Number.isSafeInteger(state.completedAt) || state.completedAt < 0)) ||
          !validCounts(state.totals?.albums) || !validCounts(state.totals?.artists) ||
          (state.active && state.userIndex === state.users.length) ||
          (state.current !== null && (!validCurrent(state.current) || state.current.user !== state.users[state.userIndex]))) {
        throw Error("Invalid saved state");
      }
      return state;
    } catch (error) {
      event("error", "state_reset", { reason: error.message, action: "wait_for_new_request" });
      state = freshState();
      put(STATE_KEY, state);
      return state;
    }
  }
  function validSourceTimes(value) {
    return [value.sourceReadStartedAt, value.sourceReadCompletedAt, value.sourceVerifiedAt].every(n =>
      n === null || (Number.isSafeInteger(n) && n >= 0));
  }
  function validCurrent(c) {
    const validAlbums = albums => Array.isArray(albums) && new Set(albums.map(a => a?.id)).size === albums.length &&
      albums.every(a => a && validId(a.id) && typeof a.name === "string" && Number.isSafeInteger(a.songCount) &&
        a.songCount >= 0 && c.scope.includes(a.libraryId));
    return c && validId(c.user) && ["inventory", "preflight", "preflight_check", "preflight_targets",
      "scan", "check_inventory", "verify", "artists"].includes(c.phase) &&
      Array.isArray(c.scope) && Array.isArray(c.albums) && Array.isArray(c.checkAlbums) &&
      c.scope.every(id => Number.isSafeInteger(id) && id > 0) && validAlbums(c.albums) && validAlbums(c.checkAlbums) &&
      [c.startedAt, c.libraryIndex, c.offset, c.index, c.verifyIndex, c.artistIndex, c.sourceErrors, c.scannedSongs,
        c.ratedSongs, c.preflightSongs].every(n => Number.isSafeInteger(n) && n >= 0) &&
      c.ratedSongs <= c.scannedSongs && validSourceTimes(c) && typeof c.sourceVerified === "boolean" &&
      typeof c.skipped === "boolean" && (c.skipReason === null || typeof c.skipReason === "string") &&
      ["album", "song_pages"].includes(c.sourceReadMode) && validPreflight(c) &&
      c.libraryIndex <= c.scope.length && c.index <= c.albums.length && c.verifyIndex <= c.albums.length &&
      validCounts(c.albumsSummary) && validCounts(c.artistsSummary) &&
      c.groups && typeof c.groups === "object" && !Array.isArray(c.groups) &&
      Object.entries(c.groups).every(([key, group]) => group && validId(group.id) && key === "id:" + group.id &&
        typeof group.name === "string" && Array.isArray(group.histogram) && group.histogram.length === 6 &&
        group.histogram.every(n => Number.isSafeInteger(n) && n >= 0)) &&
      c.seenSongs && typeof c.seenSongs === "object" && !Array.isArray(c.seenSongs) &&
      Object.entries(c.seenSongs).every(([key, value]) => key.startsWith("id:") && value === true) &&
      Array.isArray(c.sources) && c.sources.length === c.index && c.sources.every(s => typeof s === "string" || s === null) &&
      Array.isArray(c.artistIds) && c.artistIndex <= c.artistIds.length && new Set(c.artistIds).size === c.artistIds.length &&
      c.artistIds.every(key => Object.prototype.hasOwnProperty.call(c.groups, key)) &&
      typeof c.complete === "boolean" && (!c.complete || c.sources.every(s => s !== null));
  }
  function validPreflight(c) {
    const f = c.preflight;
    if (f === null) return !c.phase.startsWith("preflight");
    const object = x => x && typeof x === "object" && !Array.isArray(x);
    const count = n => Number.isSafeInteger(n) && n >= 0;
    return object(f) && [f.libraryIndex, f.songOffset, f.artistOffset, f.targetIndex, f.scannedSongs].every(count) &&
      f.libraryIndex <= c.scope.length && typeof f.songsDone === "boolean" && typeof f.artistsDone === "boolean" &&
      typeof f.ownershipChecked === "boolean" &&
      [f.readStartedAt, f.readCompletedAt].every(n => n === null || count(n)) &&
      object(f.counts) && Object.entries(f.counts).every(([key, n]) => key.startsWith("id:") && count(n)) &&
      object(f.seenSongs) && Object.entries(f.seenSongs).every(([key, n]) => key.startsWith("id:") && n === true) &&
      object(f.seenArtists) && Object.entries(f.seenArtists).every(([key, n]) => key.startsWith("lib:") && n === true) &&
      object(f.artistRatings) && Object.entries(f.artistRatings).every(([key, n]) => key.startsWith("id:") && Number.isInteger(n) && n >= 0 && n <= 5) &&
      object(f.expectedArtists) && Object.entries(f.expectedArtists).every(([key, n]) => key.startsWith("id:") && n === true) &&
      Array.isArray(f.targets) && f.targetIndex <= f.targets.length && f.targets.every(t => t && validId(t.id) &&
        ["album", "artist"].includes(t.kind) && Number.isInteger(t.rating) && t.rating > 0 && t.rating <= 5);
  }
  function freshMetrics(state) {
    return { startedAt: state.startedAt, snapshotBytes: 0, peakSnapshotBytes: 0, peakReservedBytes: 0, snapshotLimitBytes: maxStateBytes };
  }
  function loadMetrics(state) {
    if (metricsState === state) return;
    metricsState = state; metrics = freshMetrics(state);
    try {
      const saved = get(METRICS_KEY);
      if (saved && saved.startedAt === state.startedAt && Object.keys(metrics).every(key =>
          Number.isSafeInteger(saved[key]) && saved[key] >= 0)) metrics = { ...saved, snapshotLimitBytes: maxStateBytes };
    } catch (error) { event("warn", "snapshot_metrics_reset", { reason: error.message }); }
  }
  function snapshotMetrics(state) {
    loadMetrics(state);
    const { startedAt, ...sizes } = metrics;
    return { ...sizes, snapshotMetricsScope: "run" };
  }
  function storageLimit(state) {
    loadMetrics(state); metrics.peakReservedBytes = Math.max(metrics.peakReservedBytes, reservedBytes);
    event("error", "storage_limit", { action: "cancel_scan", reason: "Scan state capacity exhausted; no further ratings will be written",
      ...snapshotMetrics(state) });
    // Retain completed-run totals but discard the oversized partial snapshot.
    state.active = false; state.current = null; state.completedAt = now();
    put(STATE_KEY, state); saveMetrics();
    throw Error("Scan state limit exceeded; scan cancelled");
  }
  function measureState(state) {
    loadMetrics(state);
    measuredState = state; reservedBytes = asciiJSON(state).length;
  }
  function reserveState(state, bytes) {
    if (measuredState !== state) measureState(state);
    reservedBytes += bytes;
    metrics.peakReservedBytes = Math.max(metrics.peakReservedBytes, reservedBytes);
    if (reservedBytes > maxStateBytes) storageLimit(state);
  }
  function saveState(state) {
    loadMetrics(state);
    const startedAt = now(), json = asciiJSON(state);
    if (json.length > maxStateBytes) storageLimit(state);
    call("kvstore_set", { key: STATE_KEY, value: toBase64(json) });
    checkpointAt = now(); saveMs = Math.max(0, checkpointAt - startedAt); state.saveMs = saveMs; unsaved = false;
    metrics.snapshotBytes = json.length; metrics.peakSnapshotBytes = Math.max(metrics.peakSnapshotBytes, json.length);
    metrics.peakReservedBytes = Math.max(metrics.peakReservedBytes, json.length);
    saveMetrics();
    measuredState = state; reservedBytes = json.length;
  }
  function saveMetrics() {
    // Telemetry must not discard a valid scan or prevent a capacity-limit
    // cancellation from being persisted. The checkpoint is authoritative.
    try { put(METRICS_KEY, metrics); }
    catch (error) { event("warn", "snapshot_metrics_save_failed", { reason: error.message }); }
  }
  function cancel(state, reason, restart = false) {
    state.active = false; state.current = null; state.completedAt = now();
    state.attempts = 0; state.waiting = false; state.restart = restart;
    saveState(state);
    event("warn", "run_cancelled", { reason, action: restart ? "restart_with_current_access" : "wait_for_new_request" });
  }
  // Access changed, not what the administrator asked for: start over with the
  // new access, but only while the settings are those of the cancelled run.
  function restartAfterAccessChange(state, settings) {
    if (state.active || !state.restart) return state;
    if (state.signature === signature(settings) && startRun().started) return loadState();
    state.restart = false; saveState(state);
    return state;
  }
  function startRun() {
    const { settings, signature: sig } = currentConfiguration();
    let state = loadState();
    if (state.active && state.signature === sig) return { alreadyRunning: true };
    if (state.active) cancel(state, "calculation_or_safety_settings_changed");
    const users = assignedUsers(), grants = grantedLibraries();
    if (!settings.rate_albums && !settings.rate_artists) {
      event("warn", "run_skipped", { reason: "both_outputs_disabled" }); return { disabled: true };
    }
    if (!users.length || !grants.length) {
      event("warn", "run_skipped", { reason: users.length ? "no_library_grants" : "no_user_grants" });
      return { noAccess: true };
    }
    state = freshState();
    Object.assign(state, { active: true, signature: sig, users, grants, startedAt: now() });
    metricsState = state; metrics = freshMetrics(state);
    saveState(state);
    event("info", "run_started", { users: users.length, libraries: grants.length,
      ...auditStatus(settings), dryRun: settings.dry_run });
    if (settings.audit_logging) event("info", "audit_config", { settings, sourceFormat: AUDIT_SOURCE_FORMAT, calculationRules: 2 });
    return { started: true };
  }
  function checkGrants(state, settings) {
    if (state.signature !== signature(settings)) { cancel(state, "calculation_or_safety_settings_changed"); return false; }
    if (JSON.stringify(assignedUsers()) !== JSON.stringify(state.users) || JSON.stringify(grantedLibraries()) !== JSON.stringify(state.grants)) {
      cancel(state, "user_or_library_grants_changed", true); return false;
    }
    return true;
  }
  function checkScope(state) {
    if (state.current && JSON.stringify(userScope(state.current.user, state.grants)) !== JSON.stringify(state.current.scope)) {
      cancel(state, "user_library_access_changed", true); return false;
    }
    return true;
  }
  function checkContext(state, settings) { return checkGrants(state, settings) && checkScope(state); }
  function newCurrent(user, scope) {
    return { user, scope, startedAt: now(), phase: "inventory", libraryIndex: 0, offset: 0,
      albums: [], checkAlbums: [], index: 0, verifyIndex: 0, artistIndex: 0,
      groups: {}, seenSongs: {}, sources: [], artistIds: [], complete: true,
      sourceErrors: 0, scannedSongs: 0, ratedSongs: 0, sourceVerified: false, preflightSongs: 0,
      preflight: null, skipped: false, skipReason: null, sourceReadMode: "album",
      sourceReadStartedAt: null, sourceReadCompletedAt: null, sourceVerifiedAt: null,
      albumsSummary: emptyCounts(), artistsSummary: emptyCounts(), report: emptyReport() };
  }
  function beginUser(state) {
    const user = state.users[state.userIndex];
    const scope = userScope(user, state.grants);
    state.current = newCurrent(user, scope);
    reserveState(state, asciiJSON(state.current).length);
    if (!scope.length) event("warn", "empty_scope", { user, reason: "no_accessible_granted_libraries" });
  }
  function finishUser(state, settings) {
    const c = state.current;
    // Measure/checkpoint the full working state before discarding it. The small
    // completed checkpoint must not be mistaken for the active snapshot peak.
    saveState(state);
    const elapsedMs = Math.max(0, now() - c.startedAt);
    // Plain sentences for people; the JSON events are for tools and support.
    for (const line of plainSummary(c, settings, elapsedMs)) log("info", `Rating scan: ${line}`);
    event("info", "user_summary", { user: c.user, albums: c.albumsSummary, artists: c.artistsSummary,
      sourceErrors: c.sourceErrors, sourceComplete: c.complete, scannedSongs: c.scannedSongs,
      ratedSongs: c.ratedSongs, sourceVerified: c.sourceVerified, ...sourceTimes(c),
      skipped: c.skipped, skipReason: c.skipReason, preflightSongs: c.preflightSongs, preflightSongsScope: "user",
      ...auditStatus(settings), ...snapshotMetrics(state),
      dryRun: settings.dry_run, elapsedMs });
    addCounts(state.totals.albums, c.albumsSummary); addCounts(state.totals.artists, c.artistsSummary);
    state.totals.sourceErrors += c.sourceErrors; state.totals.scannedSongs += c.scannedSongs;
    state.totals.ratedSongs += c.ratedSongs;
    state.totals.preflightSongs += c.preflightSongs;
    if (c.skipped) state.totals.usersSkipped++;
    state.usersCompleted++; state.userIndex++; state.current = null;
    if (state.userIndex === state.users.length) {
      state.active = false; state.completedAt = now();
      saveState(state);
      event("info", "run_summary", { users: state.usersCompleted, ...state.totals,
        preflightSongsScope: "run", ...auditStatus(settings), ...sourceTimes(state),
        ...snapshotMetrics(state),
        dryRun: settings.dry_run, elapsedMs: Math.max(0, state.completedAt - state.startedAt) });
    }
  }
  function auditStatus(settings) {
    return { auditLogging: settings.audit_logging,
      auditSourceFormat: settings.audit_logging ? AUDIT_SOURCE_FORMAT : null };
  }
  function sourceTimes(value) {
    return { ratingsAsOf: value.sourceReadMode === "album" ? "per_album_read_time" :
      value.sourceReadMode === "song_pages" ? "per_song_page_read_time" : "per_source_read_time",
      sourceReadMode: value.sourceReadMode, sourceReadStartedAt: value.sourceReadStartedAt,
      sourceReadCompletedAt: value.sourceReadCompletedAt, sourceVerifiedAt: value.sourceVerifiedAt };
  }
  function inventoryPage(state, checking, settings) {
    const c = state.current;
    const list = checking ? c.checkAlbums : c.albums;
    if (c.libraryIndex === c.scope.length) {
      list.sort((a, b) => compare(a.id, b.id));
      if (checking) {
        if (c.phase === "preflight_check") {
          if (preflightInventorySignature(c.albums, settings) !== preflightInventorySignature(list, settings)) {
            c.albums = list; fallbackPreflight(c, "inventory_or_target_ratings_changed");
          } else { c.checkAlbums = []; c.phase = "preflight_targets"; }
          return;
        }
        if (inventorySignature(list) !== inventorySignature(c.albums)) {
          c.complete = false; c.sourceErrors++;
          event("warn", "artist_source_incomplete", { user: c.user, reason: "album_inventory_changed", action: "defer_artist_writes" });
        }
        c.phase = c.complete ? "verify" : "artists";
      } else {
        c.phase = "scan";
        if (!list.length) event("warn", "empty_inventory", { user: c.user, reason: "no_visible_albums_check_grants_and_scan_status" });
        else if (settings.skip_unrated_users && !settings.audit_logging) beginPreflight(state, settings);
      }
      return;
    }
    const container = api("getAlbumList2", c.user, { type: "alphabeticalByName", size: PAGE_SIZE,
      offset: c.offset, musicFolderId: c.scope[c.libraryIndex] }).albumList2;
    if (!container || typeof container !== "object" || !Array.isArray(container.album ?? [])) throw Error("Invalid album inventory");
    const page = container.album ?? [];
    if (page.length > PAGE_SIZE) throw Error("Oversized album inventory page");
    const seen = new Set(list.map(a => a.id));
    for (const album of page) {
      if (!album || !validId(album.id) || seen.has(album.id) || !Number.isSafeInteger(album.songCount) || album.songCount < 0) {
        throw Error("Invalid or duplicate album in inventory; library may be changing");
      }
      seen.add(album.id);
      const entry = { id: album.id, name: typeof album.name === "string" ? album.name : album.id,
        songCount: album.songCount, libraryId: c.scope[c.libraryIndex] };
      if (c.phase === "preflight_check" || !checking && settings.skip_unrated_users && !settings.audit_logging) {
        entry.rating = Number.isInteger(album.userRating) && album.userRating >= 0 && album.userRating <= 5 ? album.userRating : null;
        try { entry.artistIds = album.songCount ? credits(album.artists).map(a => a.id) : []; }
        catch (_) { entry.artistIds = null; }
      }
      list.push(entry);
      reserveState(state, asciiJSON(list[list.length - 1]).length + 1);
    }
    c.offset += page.length;
    // Continue until an explicit empty page, including after short pages. This
    // also tolerates servers imposing a lower page-size cap.
    if (!page.length) { c.libraryIndex++; c.offset = 0; }
  }
  function inventorySignature(albums) { return JSON.stringify(albums.map(a => [a.id, a.songCount, a.libraryId])); }
  function preflightInventorySignature(albums, settings) {
    return JSON.stringify(albums.map(a => [a.id, a.songCount, a.libraryId,
      settings.rate_albums && settings.album_clear_below_threshold ? a.rating : null,
      settings.rate_artists && settings.artist_clear_below_threshold && settings.artist_attribution === "album_artist" ? a.artistIds : null]));
  }
  function fallbackPreflight(c, reason) {
    c.preflight = null; c.phase = "scan"; c.libraryIndex = 0; c.offset = 0; c.checkAlbums = [];
    for (const album of c.albums) { delete album.rating; delete album.artistIds; }
    event("debug", "preflight_fallback", { user: c.user, reason, action: "full_album_scan" });
  }
  function beginPreflight(state, settings) {
    const c = state.current;
    if (!c.albums.some(a => a.songCount > 0)) return;
    const needArtists = settings.rate_artists && settings.artist_clear_below_threshold;
    const f = { libraryIndex: 0, songOffset: 0, artistOffset: 0, songsDone: false, artistsDone: !needArtists,
      counts: {}, seenSongs: {}, seenArtists: {}, artistRatings: {}, expectedArtists: {},
      targets: [], targetIndex: 0, ownershipChecked: false, scannedSongs: 0, readStartedAt: null, readCompletedAt: null };
    try {
      for (const album of c.albums) {
        if (settings.rate_albums && settings.album_clear_below_threshold &&
            (!Number.isInteger(album.rating) || album.rating < 0 || album.rating > 5)) {
          throw Error("Album inventory ratings are unavailable");
        }
        f.counts["id:" + album.id] = 0;
        if (needArtists && album.songCount && settings.artist_attribution === "album_artist") {
          if (!Array.isArray(album.artistIds) || !album.artistIds.length || album.artistIds.some(id => !validId(id))) throw Error("Album inventory credits are unavailable");
          for (const id of album.artistIds) f.expectedArtists["id:" + id] = true;
        }
      }
    } catch (error) { fallbackPreflight(c, error.message); return; }
    c.preflight = f; c.phase = "preflight";
    reserveState(state, asciiJSON(f).length);
  }
  function preflightPage(state, settings) {
    const c = state.current, f = c.preflight;
    const needArtists = settings.rate_artists && settings.artist_clear_below_threshold;
    try {
      if (f.libraryIndex === c.scope.length) {
        const expected = c.albums.reduce((sum, a) => sum + a.songCount, 0);
        if (expected !== f.scannedSongs || Object.keys(f.seenSongs).length !== expected ||
            c.albums.some(a => f.counts["id:" + a.id] !== a.songCount)) throw Error("Bulk song inventory is incomplete");
        if (needArtists && Object.keys(f.expectedArtists).some(key => !Object.prototype.hasOwnProperty.call(f.artistRatings, key))) {
          throw Error("Bulk artist inventory is incomplete");
        }
        if (settings.rate_albums && settings.album_clear_below_threshold) for (const album of c.albums) {
          if (album.songCount && album.rating > 0) f.targets.push({ kind: "album", id: album.id, rating: album.rating });
        }
        if (needArtists) for (const key of Object.keys(f.expectedArtists)) {
          if (f.artistRatings[key] > 0) f.targets.push({ kind: "artist", id: key.slice(3), rating: f.artistRatings[key] });
        }
        reserveState(state, asciiJSON(f.targets).length);
        c.phase = "preflight_check"; c.libraryIndex = 0; c.offset = 0;
        return;
      }
      const libraryId = c.scope[f.libraryIndex];
      const startedAt = now();
      const result = api("search3", c.user, { query: '""', musicFolderId: libraryId,
        songCount: f.songsDone ? 0 : PAGE_SIZE, songOffset: f.songOffset,
        artistCount: f.artistsDone ? 0 : PAGE_SIZE, artistOffset: f.artistOffset, albumCount: 0 }).searchResult3;
      if (!result || typeof result !== "object" || Array.isArray(result) ||
          !Array.isArray(result.song ?? []) || !Array.isArray(result.artist ?? [])) throw Error("Invalid bulk search response");
      const songs = result.song ?? [], artists = result.artist ?? [];
      if (songs.length > PAGE_SIZE || artists.length > PAGE_SIZE || (f.songsDone && songs.length) ||
          (f.artistsDone && artists.length)) throw Error("Invalid bulk search pagination");
      c.preflightSongs += songs.length;
      if (f.readStartedAt === null) f.readStartedAt = startedAt;
      const scopedAlbums = new Map(c.albums.filter(a => a.libraryId === libraryId).map(a => [a.id, a]));
      let growth = 0;
      for (const song of songs) {
        if (!song || !validId(song.id) || !scopedAlbums.has(song.albumId) || song.isDir === true ||
            Object.prototype.hasOwnProperty.call(f.seenSongs, "id:" + song.id)) throw Error("Invalid, duplicate, or out-of-scope bulk song");
        const rating = starRating(song.userRating, !Object.prototype.hasOwnProperty.call(song, "userRating"));
        if (rating > 0) { fallbackPreflight(c, "rated_song_found"); return; }
        f.seenSongs["id:" + song.id] = true; f.counts["id:" + song.albumId]++; f.scannedSongs++;
        growth += asciiJSON("id:" + song.id).length + 22;
        if (needArtists && settings.artist_attribution === "performing_artist") for (const artist of credits(song.artists)) {
          const key = "id:" + artist.id;
          if (!Object.prototype.hasOwnProperty.call(f.expectedArtists, key)) {
            f.expectedArtists[key] = true; growth += asciiJSON(key).length + 6;
          }
        }
      }
      if (songs.length) f.readCompletedAt = now();
      for (const artist of artists) {
        if (!artist || !validId(artist.id)) throw Error("Invalid bulk artist");
        const rating = starRating(artist.userRating, !Object.prototype.hasOwnProperty.call(artist, "userRating"));
        const key = "id:" + artist.id, seenKey = `lib:${libraryId}:${key}`;
        if (Object.prototype.hasOwnProperty.call(f.seenArtists, seenKey) ||
            Object.prototype.hasOwnProperty.call(f.artistRatings, key) && f.artistRatings[key] !== rating) throw Error("Bulk artist inventory changed");
        f.seenArtists[seenKey] = true; growth += asciiJSON(seenKey).length + 6;
        if (!Object.prototype.hasOwnProperty.call(f.artistRatings, key)) growth += asciiJSON(key).length + 3;
        f.artistRatings[key] = rating;
      }
      reserveState(state, growth);
      f.songOffset += songs.length; f.artistOffset += artists.length;
      if (!songs.length) f.songsDone = true;
      if (!artists.length) f.artistsDone = true;
      if (f.songsDone && f.artistsDone) {
        f.libraryIndex++; f.songOffset = 0; f.artistOffset = 0; f.songsDone = false; f.artistsDone = !needArtists;
      }
    } catch (error) {
      if (!state.active) throw error;
      fallbackPreflight(c, error.message);
    }
  }
  function preflightTarget(state, settings) {
    const c = state.current, f = c.preflight;
    if (!f.ownershipChecked) {
      try {
        const prefix = PREFIX + "owner:" + JSON.stringify([c.user]).slice(0, -1) + ",";
        const listed = call("kvstore_list", { prefix });
        // Navidrome omits an empty keys slice, just like its other omitempty
        // collections. Explicit malformed values must still fall back.
        // The host matches prefixes with SQL LIKE, where a backslash (from a
        // JSON-escaped username) is the escape character and hides every key.
        if (prefix.includes("\\")) throw Error("Ownership inventory cannot be listed for this username");
        const keys = Object.prototype.hasOwnProperty.call(listed, "keys") ? listed.keys : [];
        if (!Array.isArray(keys)) throw Error("Ownership inventory is unavailable");
        for (const key of keys) {
          if (typeof key !== "string" || !key.toLowerCase().startsWith(prefix.toLowerCase())) throw Error("Invalid ownership inventory");
          if (!key.startsWith(prefix)) continue; // LIKE also ignores letter case.
          const tuple = JSON.parse(key.slice((PREFIX + "owner:").length));
          if (!Array.isArray(tuple) || tuple.length !== 3 || tuple[0] !== c.user ||
              !["album", "artist"].includes(tuple[1]) || !validId(tuple[2])) throw Error("Invalid ownership key");
          if (settings[`rate_${tuple[1]}s`]) {
            // Even a currently zero target may be a newly observed manual
            // override or an interrupted write. Do not skip that evidence.
            fallbackPreflight(c, "ownership_history_requires_full_evaluation"); return;
          }
        }
        f.ownershipChecked = true;
      } catch (error) { fallbackPreflight(c, error.message); }
      return;
    }
    if (f.targetIndex < f.targets.length) {
      const target = f.targets[f.targetIndex++];
      try {
        const owner = resolveOwner(get(ownerKey(c.user, target.kind, target.id)), target.rating).owner;
        if (settings[`${target.kind}_rating_policy`] === "replace" || owner && !owner.manual && owner.rating !== null) {
          fallbackPreflight(c, "existing_rating_requires_full_evaluation");
        }
      } catch (error) { fallbackPreflight(c, error.message); }
      return;
    }
    if (!checkContext(state, currentConfiguration().settings)) return;
    assertNotScanning(c.user);
    c.skipped = true; c.skipReason = "no_rated_songs_or_eligible_clears"; c.scannedSongs = f.scannedSongs;
    c.sourceReadMode = "song_pages"; c.sourceReadStartedAt = f.readStartedAt; c.sourceReadCompletedAt = f.readCompletedAt;
    state.sourceReadMode = state.sourceReadStartedAt === null || state.sourceReadMode === "song_pages" ? "song_pages" : "mixed";
    state.sourceReadStartedAt = state.sourceReadStartedAt === null ? f.readStartedAt : Math.min(state.sourceReadStartedAt, f.readStartedAt);
    state.sourceReadCompletedAt = Math.max(state.sourceReadCompletedAt ?? 0, f.readCompletedAt ?? 0);
    event("warn", "user_skipped", { user: c.user, reason: c.skipReason, scannedSongs: c.scannedSongs,
      action: "skip_item_evaluations", sourceReadMode: c.sourceReadMode });
    finishUser(state, settings);
  }
  function itemEvent(kind, item, c, result, current, decision, settings, error = null) {
    const data = { action: decision.action, kind, user: c.user, id: item.id, name: item.name,
      existingRating: current, proposedRating: decision.target, score: result?.score ?? null,
      totalSongs: result?.totalSongs ?? null, ratedSongs: result?.ratedSongs ?? null,
      unratedSongs: result?.unratedSongs ?? null, requiredRatedSongs: result?.requiredRatedSongs ?? null,
      excludedSongs: result?.excludedSongs ?? null, eligibleSongs: result?.eligibleSongs ?? null,
      contributingRatedSongs: result?.contributingRatedSongs ?? null,
      meetsThreshold: result?.meetsThreshold ?? null, dryRun: settings.dry_run,
      reason: decision.reason, error };
    const level = decision.outcome === "failed" ? "error" : settings.audit_logging ? "info" : settings.detail_logging;
    if (level !== "off") event(level, "item", data);
  }
  function countOutcome(summary, result, decision, manualOverride, adopted) {
    summary.processed++; summary[decision.outcome]++;
    if (result?.totalSongs > 0 && !result.meetsThreshold && !allRatedSongsExcluded(result)) summary.quotaFailures++;
    if (manualOverride) summary.manualOverrides++;
    if (adopted) summary.adopted++;
    if (decision.outcome === "updated") {
      summary.ratingCounts[decision.target]++;
      if (decision.target === 0) summary.cleared++;
    }
  }
  function processTarget(state, kind, item, histogram, current, settings, fresh) {
    const c = state.current, summary = c[`${kind}sSummary`];
    const result = calculateFor(kind, histogram, settings);
    let decision, manualOverride = false, adopted = false;
    let intentKey = null, restoreOwner = null, writeAttempted = false;
    try {
      const key = ownerKey(c.user, kind, item.id), storedOwner = get(key);
      const resolved = resolveOwner(storedOwner, current);
      let owner = resolved.owner;
      manualOverride = resolved.manualOverride;
      decision = decideRating(result, current, owner, settings[`${kind}_rating_policy`], settings[`${kind}_clear_below_threshold`]);
      // A wholly unrated source needs no second pass for no-op decisions. An
      // eligible clear/adoption still requires full inventory/source validation.
      if (kind === "artist" && !c.sourceVerified && decision.target !== null &&
          (decision.outcome === "updated" || settings.artist_rating_policy === "replace")) return { needsVerification: true };
      if (!settings.dry_run && storedOwner && JSON.stringify(owner) !== JSON.stringify(storedOwner)) put(key, owner);
      const settled = decision.outcome === "unchanged" && owner && !owner.manual && owner.rating === current;
      adopted = decision.outcome === "unchanged" && settings[`${kind}_rating_policy`] === "replace" && !settled;
      if (!settings.dry_run && (decision.outcome === "updated" || adopted)) {
        const before = fresh();
        if (before !== current) throw Error("Rating changed concurrently; deferred");
        if (decision.outcome === "updated") {
          // Persist intent before the final safety checks. Access, settings, or
          // scan status can change while storage is being written, too.
          intentKey = key;
          restoreOwner = owner || { version: 1, rating: null, manual: false, pending: null };
          put(key, { version: 1, rating: owner?.rating ?? null, manual: owner?.manual ?? false,
            pending: { before: current, target: decision.target } });
        }
        // Intent persistence can take time. Re-read the target (and album
        // source) afterward, then keep context/scanner checks closest to writes.
        if (intentKey && fresh() !== current) throw Error("Rating changed concurrently; deferred");
        if (!checkContext(state, currentConfiguration().settings)) throw Error("Scan context changed; deferred");
        assertNotScanning(c.user);
        if (decision.outcome === "updated") {
          writeAttempted = true;
          api("setRating", c.user, { id: item.id, rating: decision.target });
          const endpoint = kind === "album" ? "getAlbum" : "getArtist";
          const verified = api(endpoint, c.user, { id: item.id })[kind];
          if (!verified || verified.id !== item.id || starRating(verified.userRating, kind === "artist") !== decision.target) {
            throw Error("Rating write could not be verified; intent retained for recovery");
          }
        }
        put(key, { version: 1, rating: decision.target, manual: false, pending: null });
      }
      if (settings.dry_run && decision.outcome === "updated") decision.action = decision.target === 0 ? "preview_clear" : "preview_update";
      if (adopted) decision.action = settings.dry_run ? "preview_adopt" : "adopt";
    } catch (error) {
      // No API write was attempted: this intent cannot represent a successful
      // write. Remove it so a later matching manual edit is not adopted as ours.
      // After an attempted call, retain intent because its response may be lost.
      if (intentKey && !writeAttempted) {
        try { put(intentKey, restoreOwner); }
        catch (cleanupError) { event("error", "write_intent_cleanup_failed", { kind, user: c.user, id: item.id, reason: cleanupError.message }); }
      }
      if (error.scannerActive) throw error; // Nothing was written; the item is evaluated again.
      decision = { outcome: "failed", action: "failed", target: null, reason: "target_failed" };
      itemEvent(kind, item, c, result, current, decision, settings, error.message);
      countOutcome(summary, result, decision, manualOverride, false);
      return;
    }
    countOutcome(summary, result, decision, manualOverride, adopted);
    if (decision.outcome === "updated") recordChange(c.report, kind, item.name, current, decision.target);
    itemEvent(kind, item, c, result, current, decision, settings);
  }
  function scanAlbum(state, settings) {
    const c = state.current;
    if (c.index === c.albums.length) {
      c.artistIds = Object.keys(c.groups).sort(compare);
      reserveState(state, asciiJSON(c.artistIds).length);
      c.phase = settings.rate_artists && c.ratedSongs > 0 ? "check_inventory" : "artists";
      c.libraryIndex = 0; c.offset = 0;
      if (c.complete && c.scannedSongs > 0 && c.ratedSongs === 0) event("warn", "user_unrated", {
        user: c.user, reason: "no_rated_songs_in_scope", action: "skip_unused_artist_source_verification" });
      return;
    }
    const item = c.albums[c.index++];
    const readStartedAt = now();
    if (c.sourceReadStartedAt === null) c.sourceReadStartedAt = readStartedAt;
    if (state.sourceReadStartedAt === null) { state.sourceReadStartedAt = readStartedAt; state.sourceReadMode = "album"; }
    else if (state.sourceReadMode !== "album") state.sourceReadMode = "mixed";
    let album, validated;
    try {
      album = api("getAlbum", c.user, { id: item.id }).album;
      validated = validateAlbum(album, item);
      for (const song of validated.songs) if (Object.prototype.hasOwnProperty.call(c.seenSongs, "id:" + song.id)) {
        throw Error("Song appears in multiple albums; source is inconsistent");
      }
      for (const song of validated.songs) {
        reserveState(state, asciiJSON("id:" + song.id).length + 6);
        c.seenSongs["id:" + song.id] = true;
      }
      c.scannedSongs += validated.songs.length;
      c.ratedSongs += validated.songs.length - validated.histogram[0];
      c.sourceReadCompletedAt = now(); state.sourceReadCompletedAt = c.sourceReadCompletedAt;
    } catch (error) {
      if (!state.active) throw error;
      c.complete = false; c.sourceErrors++; c.sources[c.index - 1] = null;
      const decision = { outcome: "failed", action: "failed", target: null, reason: "source_album_failed" };
      if (settings.rate_albums) {
        countOutcome(c.albumsSummary, null, decision, false, false);
        itemEvent("album", item, c, null, null, decision, settings, error.message);
      } else event("error", "source_album_failed", { user: c.user, id: item.id, name: item.name,
        reason: error.message, action: "defer_artist_writes" });
      return;
    }
    let growth = 5, attributed = null;
    try {
      attributed = attributedSongs(album, validated.songs, settings);
      c.sources[c.index - 1] = fingerprint(attributed);
      growth += asciiJSON(c.sources[c.index - 1]).length + 1;
      for (const song of attributed) for (const artist of song.artists) {
        const key = "id:" + artist.id;
        if (!Object.prototype.hasOwnProperty.call(c.groups, key)) {
          c.groups[key] = { ...artist, histogram: emptyHistogram() };
          growth += asciiJSON(key).length + asciiJSON(c.groups[key]).length + 2;
        }
        growth += 16; // Worst-case decimal digit growth of a safe-integer bin.
        c.groups[key].histogram[song.rating]++;
      }
    } catch (error) {
      c.complete = false; c.sourceErrors++; c.sources[c.index - 1] = null;
      event("error", "artist_source_incomplete", { user: c.user, id: item.id, reason: error.message, action: "defer_artist_writes" });
    }
    reserveState(state, growth);
    if (settings.audit_logging) event("info", "source_album", { user: c.user, albumId: item.id,
      attribution: settings.artist_attribution, artistSourceComplete: attributed !== null,
      readStartedAt, readCompletedAt: c.sourceReadCompletedAt,
      albumArtistIds: Array.isArray(album.artists) ? album.artists.map(a => a?.id ?? null) : null,
      songs: validated.songs.map(song => [song.id, song.userRating,
        Array.isArray(song.artists) ? song.artists.map(a => a?.id ?? null) : null]) });
    if (settings.rate_albums) {
      const original = JSON.stringify(validated.songs.map(song => [song.id, song.userRating]));
      processTarget(state, "album", item, validated.histogram, album.userRating, settings, () => {
        const latest = api("getAlbum", c.user, { id: item.id }).album;
        const data = validateAlbum(latest, item);
        if (JSON.stringify(data.songs.map(song => [song.id, song.userRating])) !== original) throw Error("Source songs changed before album write");
        return latest.userRating;
      });
    }
  }
  function verifySource(state, settings) {
    const c = state.current;
    if (c.verifyIndex === c.albums.length) {
      c.phase = "artists"; c.sourceVerified = true; c.sourceVerifiedAt = now();
      state.sourceVerifiedAt = c.sourceVerifiedAt; return;
    }
    const i = c.verifyIndex++, item = c.albums[i];
    try {
      const album = api("getAlbum", c.user, { id: item.id }).album;
      const data = validateAlbum(album, item);
      if (fingerprint(attributedSongs(album, data.songs, settings)) !== c.sources[i]) throw Error("Source songs or attribution changed during the scan");
    } catch (error) {
      c.complete = false; c.sourceErrors++; c.phase = "artists";
      event("warn", "artist_source_incomplete", { user: c.user, reason: error.message, action: "defer_artist_writes" });
    }
  }
  function processArtist(state, settings) {
    const c = state.current;
    if (!settings.rate_artists || c.artistIndex === c.artistIds.length) { finishUser(state, settings); return; }
    const item = c.groups[c.artistIds[c.artistIndex++]];
    const result = calculateFor("artist", item.histogram, settings);
    if (!c.complete) {
      const decision = { outcome: "failed", action: "blocked", target: null, reason: "incomplete_artist_source" };
      countOutcome(c.artistsSummary, result, decision, false, false);
      itemEvent("artist", item, c, result, null, decision, settings);
      return;
    }
    try {
      const current = api("getArtist", c.user, { id: item.id }).artist;
      if (!current || current.id !== item.id) throw Error("Invalid artist response");
      const rating = starRating(current.userRating, !Object.prototype.hasOwnProperty.call(current, "userRating"));
      const outcome = processTarget(state, "artist", item, item.histogram, rating, settings, () => {
        const latest = api("getArtist", c.user, { id: item.id }).artist;
        if (!latest || latest.id !== item.id) throw Error("Invalid fresh artist response");
        return starRating(latest.userRating, !Object.prototype.hasOwnProperty.call(latest, "userRating"));
      });
      if (outcome?.needsVerification) {
        c.artistIndex--; c.phase = "check_inventory"; c.libraryIndex = 0; c.offset = 0;
      }
    } catch (error) {
      if (error.scannerActive) throw error;
      const decision = { outcome: "failed", action: "failed", target: null, reason: "artist_read_failed" };
      countOutcome(c.artistsSummary, result, decision, false, false);
      itemEvent("artist", item, c, result, null, decision, settings, error.message);
    }
  }
  // Discard uncheckpointed work and continue from the last saved position.
  // Ratings written since then are found matching when evaluated again.
  function rewind(state, change) {
    const saved = loadState();
    if (!saved.active || saved.startedAt !== state.startedAt) throw Error("Saved scan is no longer active");
    if (change(saved) !== false) saveState(saved);
  }
  function waitForScanner(state) {
    rewind(state, saved => {
      if (saved.waiting) return false; // Already recorded; do not rewrite the snapshot on every tick.
      event("info", "run_waiting", { reason: "library_scan_active", action: "continue_after_scan" });
      saved.waiting = true; return true;
    });
    return { paused: true, active: true };
  }
  function userFailed(state, settings, error) {
    const user = state.users[state.userIndex], attempt = (state.attempts ?? 0) + 1;
    if (attempt < MAX_USER_ATTEMPTS) {
      rewind(state, saved => { saved.attempts = attempt; });
      event("warn", "user_scan_retry", { user, reason: error.message, attempt, maximumAttempts: MAX_USER_ATTEMPTS });
      return;
    }
    // A source/inventory failure must not later turn into a partial artist
    // calculation. End this user's scan so the remaining users are processed.
    if (!state.current) state.current = newCurrent(user, []);
    state.current.complete = false; state.current.sourceErrors++; state.attempts = 0;
    event("error", "user_scan_failed", { user, reason: error.message, action: "retry_next_run" });
    finishUser(state, settings);
    saveState(state);
  }
  function refresh(deadline = now() + BUDGET_MS, state = loadState(), chained = false) {
    const settings = currentConfiguration().settings;
    if (!state.active) return { waiting: true };
    if (!checkGrants(state, settings)) return { cancelled: true };
    if (measuredState !== state) measureState(state);
    let units = 0;
    const completed = state.usersCompleted;
    unsaved = true;
    try {
      if (!checkScope(state)) return { cancelled: true };
      assertNotScanning(state.current?.user ?? state.users[state.userIndex]);
      state.waiting = false;
      while (state.active && units < settings.batch_size && (units === 0 || now() < deadline)) {
        reserveState(state, UNIT_GROWTH_BYTES);
        if (!state.current) beginUser(state);
        const c = state.current;
        if (!c.scope.length) finishUser(state, settings);
        else if (c.phase === "inventory") inventoryPage(state, false, settings);
        else if (c.phase === "preflight") preflightPage(state, settings);
        else if (c.phase === "preflight_check") inventoryPage(state, true, settings);
        else if (c.phase === "preflight_targets") preflightTarget(state, settings);
        else if (c.phase === "scan") scanAlbum(state, settings);
        else if (c.phase === "check_inventory") inventoryPage(state, true, settings);
        else if (c.phase === "verify") verifySource(state, settings);
        else processArtist(state, settings);
        units++;
        if (state.active && state.signature !== currentConfiguration().signature) {
          cancel(state, "calculation_or_safety_settings_changed"); break;
        }
      }
      // After a failure, save progress at once so that attempts count failures
      // at the same position rather than over the whole run.
      const retried = state.attempts > 0;
      state.attempts = 0;
      if (!chained || retried || !state.active || state.usersCompleted !== completed ||
          now() >= deadline || now() - checkpointAt >= Math.max(CHECKPOINT_MS, 10 * saveMs)) saveState(state);
    } catch (error) {
      if (!state.active) throw error;
      if (error.scannerActive) return waitForScanner(state);
      userFailed(state, settings, error);
      throw error;
    }
    return { units, active: state.active };
  }
  function unschedule(scheduleId) {
    try { call("scheduler_cancelschedule", { scheduleId }); return true; }
    catch (error) { if (/schedule ID .* not found/.test(error.message)) return false; throw error; }
  }
  function addSchedule(scheduleId, cronExpression, payload) {
    try { call("scheduler_schedulerecurring", { cronExpression, payload, scheduleId }); return true; }
    catch (error) { if (/schedule ID .* already exists/.test(error.message)) return false; throw error; }
  }
  function replaceSchedule(scheduleId, cronExpression, payload) {
    if (addSchedule(scheduleId, cronExpression, payload)) return;
    unschedule(scheduleId); addSchedule(scheduleId, cronExpression, payload);
  }
  function scheduleInfo(settings) {
    return { runTime: settings.run_time_utc, timeZone: settings.time_zone, frequency: settings.run_frequency,
      nextRun: new Date(nextRun(settings, now())).toISOString() };
  }
  function scheduleDaily(settings) {
    const expression = scheduleExpression(settings, now());
    replaceSchedule(DAILY_ID, expression, "daily");
    put(SCHEDULE_KEY, expression);
  }
  function initialize() {
    const settings = currentConfiguration().settings;
    // The worker comes first: it repeats every other step that fails here.
    replaceSchedule(WORKER_ID, `@every ${settings.batch_interval_seconds}s`, "worker");
    const step = (name, action) => {
      try { action(); return true; }
      catch (error) { event("error", "startup_step_failed", { step: name, reason: error.message, action: "worker_retries" }); return false; }
    };
    if (!step("daily_schedule", () => scheduleDaily(settings))) step("daily_schedule_marker", () => put(SCHEDULE_KEY, null));
    event("info", "enabled", { version: VERSION, ...scheduleInfo(settings),
      dryRun: settings.dry_run, attribution: settings.artist_attribution, ...auditStatus(settings), callbackBudgetMs: BUDGET_MS });
    step("grants", () => {
      if (!assignedUsers().length || !grantedLibraries().length) event("warn", "missing_grants", { action: "grant_users_and_libraries_then_save" });
    });
    // A settings save reloads the plugin. Capture the switch immediately so two
    // saves before the next worker tick cannot hide a round-trip change.
    step("manual_request", () => manualTrigger(settings));
  }
  function manualTrigger(settings) {
    const saved = record(MANUAL_KEY, value => typeof value === "boolean");
    // The previous switch position is unknown: accept the current one as
    // consumed instead of guessing that a scan was requested.
    if (saved.damaged) { put(MANUAL_KEY, settings.run_now); return; }
    if ((saved.value === true) !== settings.run_now) {
      // Both switch positions request work. Retain the consumed position across
      // reloads so saving unrelated settings or restarting cannot replay it.
      event("info", "manual_request", { ...startRun(), action: "consume_once", switchValue: settings.run_now });
      put(MANUAL_KEY, settings.run_now);
    }
  }
  function triggers(settings) {
    manualTrigger(settings);
    const validRequest = value => Number.isSafeInteger(value?.at) && value.at >= 0 && typeof value.signature === "string";
    const request = record(DAILY_KEY, validRequest).value, handled = record(HANDLED_KEY, validRequest).value;
    if (request && JSON.stringify(request) !== JSON.stringify(handled)) {
      const state = loadState();
      if (request.signature !== signature(settings)) event("warn", "daily_request_cancelled", { reason: "settings_changed" });
      else if (state.completedAt === null || state.completedAt < request.at) startRun();
      put(HANDLED_KEY, request);
    }
  }
  function onSchedule(input) {
    const settings = currentConfiguration().settings;
    if (input?.payload === "daily") {
      put(DAILY_KEY, { at: now(), signature: signature(settings) });
      return { requested: true };
    }
    if (input?.payload === "recover") {
      // Still present long after any call must have ended: its owner was
      // terminated. Release the lock; the next worker tick resumes the run.
      unschedule(LOCK_ID);
      event("warn", "worker_recovered", { reason: "previous_callback_did_not_finish", action: "resume_from_checkpoint" });
      return { released: true };
    }
    if (input?.payload !== "worker") throw Error("Unknown scheduler payload");
    // Creating a schedule succeeds for exactly one caller, which makes it the
    // lock between callbacks. The worker timer itself is never removed, so no
    // failure or termination can leave the plugin without a timer.
    if (!addSchedule(LOCK_ID, `@every ${LOCK_SECONDS}s`, "recover")) return { busy: true };
    try { return work(settings); }
    finally { unschedule(LOCK_ID); }
  }
  function work(settings) {
    const callbackStartedAt = now();
    if (record(SCHEDULE_KEY, value => typeof value === "string").value !== scheduleExpression(settings, callbackStartedAt)) {
      scheduleDaily(settings);
      event("info", "schedule_updated", scheduleInfo(settings));
    }
    triggers(settings);
    // Navidrome creates a fresh WASM instance per callback. Load/validate the
    // persisted snapshot once, then reuse it across chained checkpoints.
    const loadStartedAt = now(), loaded = loadState(), loadMs = Math.max(0, now() - loadStartedAt);
    const state = restartAfterAccessChange(loaded, settings);
    saveMs = state.saveMs ?? 0;
    // Finish, including the final save, just before a worker tick, so that the
    // next call starts right away instead of a whole interval later. For very
    // large libraries, stop early enough to save within the host's time limit.
    const interval = settings.batch_interval_seconds * 1000, ticks = Math.floor(BUDGET_MS / interval) * interval;
    const deadline = () => {
      const cost = Math.max(loadMs, saveMs);
      return callbackStartedAt + Math.min(ticks ? ticks - 1000 - cost : BUDGET_MS, HOST_LIMIT_MS - 5000 - 2 * cost);
    };
    checkpointAt = now();
    let batches = 0, units = 0;
    do {
      const result = refresh(deadline(), state, true);
      if (result.waiting || result.cancelled || result.paused) return { ...result, batches, units };
      batches++; units += result.units;
      if (!result.active) return { batches, units, active: false };
    } while (now() < deadline());
    if (unsaved) saveState(state);
    const userPreflightSongs = state.current?.preflightSongs ?? 0;
    event("info", "run_progress", { usersCompleted: state.usersCompleted, users: state.users.length,
      user: state.current?.user ?? null, phase: state.current?.phase ?? "next_user",
      scannedAlbums: state.current?.index ?? 0, verifiedAlbums: state.current?.verifyIndex ?? 0,
      totalAlbums: state.current?.albums.length ?? 0, evaluatedArtists: state.current?.artistIndex ?? 0,
      totalArtists: state.current?.artistIds.length ?? 0, batches, units,
      preflightSongs: userPreflightSongs, preflightSongsScope: "user", userPreflightSongs,
      runPreflightSongs: state.totals.preflightSongs + userPreflightSongs, ...snapshotMetrics(state),
      callbackMs: Math.max(0, now() - callbackStartedAt) });
    return { batches, units, active: true };
  }
  return { initialize, startRun, refresh, onSchedule };
}

function invokeHost(name, request) {
  const input = Memory.fromString(JSON.stringify(request));
  let output;
  try {
    const offset = Host.getFunctions()[name](input.offset);
    output = Memory.find(offset);
    return JSON.parse(output.readString());
  } finally { if (output) output.free(); input.free(); }
}
function runtimePlugin() {
  return createPlugin({ host: invokeHost, readConfig: cachedReader(key => Config.get(key)), log: (level, message) => console[level](message) });
}
function nd_on_init() { runtimePlugin().initialize(); return 0; }
function nd_scheduler_callback() { runtimePlugin().onSchedule(JSON.parse(Host.inputString())); return 0; }
function automatic_ratings_calculate() {
  const input = JSON.parse(Host.inputString());
  Host.outputString(JSON.stringify(calculateRating(input.histogram, input.options))); return 0;
}
module.exports = typeof Host === "undefined" ? { DEFAULTS, VERSION, NAME, readSettings, signature, calculateRating,
  validateAlbum, attributedSongs, fingerprint, emptyCounts, validCounts, decideRating, resolveOwner,
  ownerKey, encode, decode, cachedReader, calculateFor, ZONES, FREQUENCIES, scheduleExpression, createPlugin } : { nd_on_init, nd_scheduler_callback, automatic_ratings_calculate };
