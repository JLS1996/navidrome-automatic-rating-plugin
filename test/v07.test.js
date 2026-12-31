"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { fixture } = require("./helpers");
const { DEFAULTS, ownerKey, encode, decode, readSettings, signature, calculateFor, resolveOwner, ZONES, FREQUENCIES,
  scheduleExpression } = require("../src/plugin");
const manifest = require("../manifest.json");
const user = "example-reader", DAILY = "automatic-ratings-daily";
const settings = (config = {}) => readSettings(key => config[key]);
function again(h, config) {
  h.clock += 1000; const p = h.make(config); p.startRun();
  while (p.onSchedule({ payload: "worker" }).active) {}
}
const plain = h => h.logs.filter(([, line]) => line.startsWith("Rating scan: ")).map(([, line]) => line.slice(13));

test("removing the stars hands an album or artist back to automatic rating", () => {
  for (const [kind, id, rating] of [["album", "album-a", 5], ["artist", "album-artist", 3]]) {
    const h = fixture({ users: [user] }), config = { dry_run: false, artist_minimum_rated_songs: 1 }, key = ownerKey(user, kind, id);
    h.run(config); assert.equal(h.getRating(user, kind, id), rating);
    // Removing a calculated rating.
    h.setRating(user, kind, id, 0); again(h, config); assert.equal(h.getRating(user, kind, id), rating);
    // A manual rating stays, until its stars are removed.
    h.setRating(user, kind, id, 1); again(h, config); again(h, config);
    assert.equal(h.getRating(user, kind, id), 1); assert.equal(decode(h.storage.get(key)).manual, true);
    h.setRating(user, kind, id, 0); again(h, config); assert.equal(h.getRating(user, kind, id), rating);
    assert.equal(decode(h.storage.get(key)).manual, false);
  }
});
test("a preview of returned ratings changes neither ratings nor records", () => {
  const h = fixture({ users: [user] }), key = ownerKey(user, "album", "album-a");
  const value = encode({ version: 1, rating: null, manual: true, pending: null }); h.storage.set(key, value);
  h.run({ dry_run: true });
  assert.equal(h.events("user_summary")[0].albums.manualOverrides, 0);
  assert.equal(h.storage.get(key), value); assert.deepEqual(h.writes, []);
});
test("an interrupted write whose stars were removed is evaluated again", () => {
  const { owner, manualOverride } = resolveOwner({ version: 1, rating: 2, manual: false, pending: { before: 2, target: 5 } }, 0);
  assert.equal(manualOverride, false); assert.deepEqual(owner, { version: 1, rating: null, manual: false, pending: null });
});

test("artists need three rated songs, or all of them when they have fewer", () => {
  assert.equal(DEFAULTS.artist_minimum_rated_songs, 3);
  const artist = (histogram, config) => calculateFor("artist", histogram, settings(config));
  assert.equal(artist([2, 0, 0, 0, 0, 1]).meetsThreshold, false);
  assert.equal(artist([1, 0, 0, 0, 0, 2]).meetsThreshold, false);
  assert.equal(artist([1, 0, 0, 0, 0, 3]).rating, 5);
  assert.equal(artist([0, 0, 0, 0, 0, 1]).rating, 5); assert.equal(artist([0, 0, 0, 0, 2, 0]).rating, 4);
  assert.equal(artist([1, 0, 0, 0, 0, 1]).requiredRatedSongs, 2);
  assert.equal(artist([1, 4, 0, 0, 0, 1], { artist_weighting: "custom", artist_one_star_weight: 0 }).requiredRatedSongs, 2);
  // The album limit is unchanged: it can deliberately exclude short releases.
  assert.equal(calculateFor("album", [0, 0, 0, 0, 0, 1], settings({ album_minimum_rated_songs: 3 })).meetsThreshold, false);
});

test("weight presets apply their own weights and custom keeps the saved numbers", () => {
  const own = { album_one_star_weight: 0.5, album_five_star_weight: 9 };
  const weights = s => ["one", "two", "three", "four", "five"].map(star => s[`album_${star}_star_weight`]);
  // The settings page stores defaults when opened, so the default must keep weights saved by earlier versions.
  assert.equal(DEFAULTS.album_weighting, "custom");
  assert.deepEqual(weights(settings(own)), [0.5, 2, 3, 4, 9]);
  assert.deepEqual(weights(settings({ ...own, album_weighting: "simple" })), [1, 1, 1, 1, 1]);
  assert.deepEqual(weights(settings({ ...own, album_weighting: "favor_high" })), [1, 2, 3, 4, 5]);
  assert.deepEqual([settings({ album_weighting: "simple" }).artist_five_star_weight], [5]);
  assert.equal(calculateFor("album", [0, 4, 0, 0, 0, 1], settings({ album_weighting: "simple" })).rating, 2);
  assert.equal(calculateFor("album", [0, 4, 0, 0, 0, 1], settings({ album_weighting: "favor_high" })).rating, 3);
  assert.throws(() => settings({ album_weighting: "other" }));
  // Choosing the preset that equals the current numbers does not cancel a run.
  assert.equal(signature(settings()), signature(settings({ album_weighting: "favor_high" })));
  assert.notEqual(signature(settings()), signature(settings({ album_weighting: "simple" })));
});

const offsetOf = (zone, at) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric",
    day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(new Date(at)).map(x => [x.type, Number(x.value)]));
  return { hour: p.hour, minute: p.minute, day: p.day };
};
// The times at which an expression that is re-evaluated by the worker fires.
function firings(config, from, to) {
  const s = settings(config), times = []; let expression = scheduleExpression(s, from);
  for (let at = from; at < to; at += 60000) {
    const fields = /^CRON_TZ=UTC (\d+) (\d+) (\d+) (\d+) \*$/.exec(expression).slice(1).map(Number), d = new Date(at);
    if (JSON.stringify(fields) === JSON.stringify([d.getUTCMinutes(), d.getUTCHours(), d.getUTCDate(), d.getUTCMonth() + 1])) times.push(at);
    expression = scheduleExpression(s, at + 5000);
  }
  return times;
}
test("daily runs keep their local time all year in every offered time zone", () => {
  assert.ok(Object.keys(ZONES).length > 25);
  for (const zone of Object.keys(ZONES)) {
    // Weeks around every transition used by the offered rules.
    for (const start of [Date.UTC(2027, 2, 10), Date.UTC(2027, 2, 24), Date.UTC(2027, 8, 22), Date.UTC(2027, 9, 28), Date.UTC(2026, 11, 28)]) {
      const noon = start + 43200000 - ZONES[zone][0] * 60000;
      const times = firings({ time_zone: zone, run_time_utc: "03:00" }, noon, noon + 11 * 86400000);
      assert.equal(times.length, 11, zone);
      for (const at of times) {
        const { hour, minute } = offsetOf(zone, at);
        // In Athens, 03:00 does not exist on the day the clocks go forward.
        const skipped = hour === 4 && offsetOf(zone, at - 60000).hour === 2;
        assert.ok(minute === 0 && (hour === 3 || skipped), `${zone} ${new Date(at).toISOString()}`);
      }
    }
  }
});
test("a start time skipped or repeated by daylight saving runs once that day", () => {
  for (const [zone, at] of [["Europe/Berlin", Date.UTC(2027, 2, 26)], ["Europe/Berlin", Date.UTC(2027, 9, 29)],
    ["America/New_York", Date.UTC(2027, 2, 12)], ["America/New_York", Date.UTC(2027, 10, 5)]]) {
    assert.equal(firings({ time_zone: zone, run_time_utc: "02:30" }, at + 43200000, at + 43200000 + 4 * 86400000).length, 4, zone);
  }
});
test("frequencies spread runs over the day from the start time", () => {
  const at = Date.UTC(2027, 0, 5, 12), day = config => firings(config, at, at + 86400000).map(t => new Date(t).toISOString().slice(11, 16)).sort();
  assert.deepEqual(Object.keys(FREQUENCIES), ["daily", "every_12_hours", "every_6_hours", "every_3_hours", "hourly"]);
  assert.deepEqual(day({}), ["03:00"]);
  assert.equal(scheduleExpression(settings(), at), "CRON_TZ=UTC 0 3 6 1 *");
  assert.deepEqual(day({ run_frequency: "every_6_hours", run_time_utc: "04:15" }), ["04:15", "10:15", "16:15", "22:15"]);
  assert.deepEqual(day({ run_frequency: "every_12_hours", time_zone: "Asia/Kolkata", run_time_utc: "03:00" }), ["09:30", "21:30"]);
  assert.equal(day({ run_frequency: "hourly" }).length, 24);
  for (const bad of [{ time_zone: "Mars" }, { run_frequency: "never" }]) assert.throws(() => settings(bad));
});
test("the worker moves the schedule before a clock change", () => {
  const h = fixture({ clock: Date.UTC(2027, 2, 27, 1, 0) }), config = { time_zone: "Europe/Berlin" };
  h.make(config).initialize(); assert.equal(h.schedules.get(DAILY).cronExpression, "CRON_TZ=UTC 0 2 27 3 *");
  h.clock = Date.UTC(2027, 2, 27, 2, 0, 5); h.make(config).onSchedule({ payload: "worker" });
  assert.equal(h.schedules.get(DAILY).cronExpression, "CRON_TZ=UTC 0 2 27 3 *", "a run that is just starting is not cancelled");
  h.clock = Date.UTC(2027, 2, 27, 3); h.make(config).onSchedule({ payload: "worker" });
  assert.equal(h.schedules.get(DAILY).cronExpression, "CRON_TZ=UTC 0 1 28 3 *");
});

test("a plain summary explains the result without technical terms", () => {
  const h = fixture({ users: [user], clock: 1000 }), config = { album_rating_policy: "replace", artist_minimum_rated_songs: 1 };
  h.setRating(user, "album", "album-b", 5); h.setRating(user, "album", "album-low", 2);
  h.before = name => { if (name === "subsonicapi_call") h.clock += 1000; };
  h.run({ ...config, dry_run: true });
  const lines = plain(h);
  assert.match(lines[0], /^Preview finished for example-reader in \d+ s\. No ratings were changed\.$/);
  assert.equal(lines[1], "Albums: 1 would get a first rating, 1 would change, 1 would be cleared, 1 skipped.");
  assert.equal(lines[2], "Artists: 1 would get a first rating, 1 without enough rated songs.");
  assert.equal(lines[3], 'Biggest changes: "Example album-b" 5★ → 1★, "Example album-low" 2★ → unrated.');
  h.logs.length = 0; h.make({ ...config, dry_run: false }).startRun(); while (h.make({ ...config, dry_run: false }).onSchedule({ payload: "worker" }).active) {}
  assert.match(plain(h)[0], /^Scan finished for example-reader in \d+ s\.$/);
  assert.equal(plain(h)[1], "Albums: 1 got a first rating, 1 changed, 1 cleared, 1 skipped.");
  h.logs.length = 0; again(h, { ...config, dry_run: false });
  assert.equal(plain(h)[1], "Albums: 2 already correct, 1 without enough rated songs, 1 skipped.");
  assert.equal(plain(h).length, 3);
});
test("the plain summary covers skipped users, disabled outputs, protected ratings and unreadable data", () => {
  const h = fixture(); h.setRating(user, "album", "album-a", 2); h.run({ rate_artists: false });
  assert.ok(plain(h).includes("No rated songs for example-unrated, nothing to do."));
  assert.ok(plain(h).some(line => /^Albums: .*1 protected/.test(line))); assert.ok(!plain(h).some(line => line.startsWith("Artists")));
  const broken = fixture({ users: [user] });
  broken.before = (name, request) => request.uri?.startsWith("getAlbum?") && request.uri.includes("album-a&") ? { error: "x" } : undefined;
  broken.run(); assert.ok(plain(broken).includes("Some songs could not be read, so artist ratings were left as they are. The next scan tries again."));
});
test("the largest changes survive interruptions and stay few", () => {
  const h = fixture({ users: [user] }), config = { album_rating_policy: "replace", batch_size: 1 };
  h.albums = Array.from({ length: 30 }, (_, i) => ({ id: `a${i}`, name: "N".repeat(i === 20 ? 5000 : 3) + i, libraryId: 1, artists: [{ id: "x", name: "X" }],
    songs: [{ id: `s${i}`, albumId: `a${i}`, userRating: i === 20 ? 5 : 4, artists: [{ id: "x", name: "X" }] }] }));
  for (const a of h.albums) h.setRating(user, "album", a.id, a.id === "a20" ? 1 : 3);
  h.before = (name, request) => { if (request.uri?.startsWith("getAlbum?")) h.clock += 3000; };
  h.run(config);
  const line = plain(h).find(l => l.startsWith("Biggest"));
  assert.match(line, /^Biggest changes: "N{79}…" 1★ → 5★, /); assert.equal(line.split("→").length - 1, 5);
});

test("names cannot break a summary line", () => {
  const h = fixture({ users: [user] }); h.setRating(user, "album", "album-b", 5);
  h.albums[1].name = "One\nTwo\u0000" + "x".repeat(71) + "😀 tail"; h.run({ album_rating_policy: "replace" });
  const line = plain(h).find(l => l.startsWith("Biggest"));
  assert.equal(line, `Biggest changes: "One Two ${"x".repeat(71)}…" 5★ → 1★.`);
});

test("a callback ends just before the next worker tick", () => {
  for (const [interval, limit] of [[10, 20000], [15, 15000], [60, 21000]]) {
    const h = fixture({ users: [user] }), config = { batch_size: 1, batch_interval_seconds: interval, run_now: true };
    h.make(config).initialize(); h.before = name => { if (name === "subsonicapi_call") h.clock += 200; };
    h.albums = Array.from({ length: 200 }, (_, i) => ({ ...h.albums[0], id: `a${i}`, songs: [{ ...h.albums[0].songs[0], id: `s${i}`, albumId: `a${i}` }] }));
    const started = h.clock; assert.equal(h.make(config).onSchedule({ payload: "worker" }).active, true);
    const used = h.clock - started; assert.ok(used <= limit && used > limit - 3000, `${interval}: ${used}`);
  }
});

const large = (h, count) => { h.albums = Array.from({ length: count }, (_, i) => ({ ...h.albums[0], id: `a${i}`,
  songs: [{ ...h.albums[0].songs[0], id: `s${i}`, albumId: `a${i}` }] })); };
// Encoding a snapshot is far slower than decoding it.
function slowSaves(h, saveMs) {
  h.saves = [];
  h.before = (name, request) => {
    if (name === "subsonicapi_call") h.clock += 15;
    if (name === "kvstore_set" && request.key.endsWith(":scan")) { h.clock += saveMs(); h.saves.push(h.clock); }
  };
}
test("expensive progress saves happen less often", () => {
  const counts = [0, 1500].map(cost => {
    const h = fixture({ users: [user] }), config = { run_now: true }; large(h, 4000); h.make(config).initialize(); slowSaves(h, () => cost);
    h.make(config).onSchedule({ payload: "worker" }); const first = h.saves.length;
    h.make(config).onSchedule({ payload: "worker" }); return h.saves.length - first;
  });
  assert.ok(counts[0] >= 3, counts); assert.ok(counts[1] <= 2, counts);
});
test("the time needed for saving is kept free even when loading is fast", () => {
  const h = fixture({ users: [user] }), config = { run_now: true }; large(h, 6000); h.make(config).initialize(); slowSaves(h, () => 6000);
  let active = true;
  for (let i = 0; active && i < 100; i++) {
    const started = h.clock; active = h.make(config).onSchedule({ payload: "worker" }).active;
    assert.ok(h.clock - started <= 25000, `call ${i} took ${h.clock - started}`);
  }
  assert.equal(active, false);
});

test("the settings page offers exactly the supported choices", () => {
  const properties = manifest.config.schema.properties, values = key => properties[key].oneOf.map(x => x.const);
  assert.deepEqual(values("time_zone"), Object.keys(ZONES)); assert.deepEqual(values("run_frequency"), Object.keys(FREQUENCIES));
  for (const kind of ["album", "artist"]) assert.deepEqual(values(`${kind}_weighting`), ["simple", "favor_high", "custom"]);
});
