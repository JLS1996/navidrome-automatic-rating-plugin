"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { fixture } = require("./helpers");
const { ownerKey, encode, decode, cachedReader } = require("../src/plugin");
const user = "example-reader", other = "example-unrated";
const WORKER = "automatic-ratings-worker", LOCK = "automatic-ratings-lock", DAILY = "automatic-ratings-daily";
const STATE = "automatic-ratings:v1:scan";
const uriStarts = (request, text) => request.uri?.startsWith(text);
// Ticks like Navidrome: a new plugin instance per callback; failures are only logged by the host.
function tick(h, config, payload = "worker", extra) {
  h.clock += 10000;
  try { return h.make(config, extra).onSchedule({ payload }); }
  catch (error) { return { error: error.message }; }
}
function untilIdle(h, config, limit = 60) {
  for (let n = 0; n < limit; n++) if (tick(h, config).waiting) return n;
  throw Error("Run did not finish");
}

test("a callback killed by the host is resumed from its checkpoint", () => {
  const h = fixture({ users: [user] }), config = { dry_run: false, run_now: true, batch_size: 1 };
  h.make(config).initialize();
  // Navidrome terminates the instance at its time limit: no later host call happens, including cleanup.
  let killed = false;
  h.before = (name, request) => {
    if (killed || (name === "subsonicapi_call" && uriStarts(request, "getAlbum?"))) { killed = true; throw Error("killed"); }
  };
  assert.throws(() => h.make(config).onSchedule({ payload: "worker" }), /killed/);
  h.before = null;
  assert.ok(h.schedules.has(WORKER), "the worker timer must survive");
  const lock = h.schedules.get(LOCK);
  assert.ok(Number(/^@every (\d+)s$/.exec(lock.cronExpression)[1]) > 30, "must outlast a call that is still running");
  assert.equal(tick(h, config).busy, true);
  assert.equal(tick(h, config, lock.payload).released, true);
  untilIdle(h, config);
  assert.equal(h.events("worker_recovered").length, 1);
  assert.equal(h.events("run_summary").length, 1);
  assert.equal(h.getRating(user, "album", "album-a"), 5);
  assert.deepEqual([...h.schedules.keys()].sort(), [DAILY, WORKER].sort());
});

test("a storage outage during startup still leaves a working plugin", () => {
  const h = fixture({ users: [user] }), config = { run_now: true };
  h.before = name => name.startsWith("kvstore_") ? { error: "database is locked" } : undefined;
  h.make(config).initialize();
  assert.ok(h.schedules.has(WORKER));
  assert.ok(h.events("startup_step_failed").length > 0);
  h.before = null;
  untilIdle(h, config);
  assert.equal(h.events("run_summary").length, 1);
  assert.ok(h.schedules.has(DAILY));
});

test("a daily schedule that failed at startup is created by the worker", () => {
  const h = fixture(), config = {};
  h.storage.set("automatic-ratings:v1:schedule", encode("03:00"));
  h.before = (name, request) => request.scheduleId === DAILY ? { error: "scheduler unavailable" } : undefined;
  h.make(config).initialize(); h.before = null;
  assert.equal(h.schedules.has(DAILY), false);
  tick(h, config);
  assert.equal(h.schedules.get(DAILY).cronExpression, "CRON_TZ=UTC 0 3 * * *");
});

test("a library scan postpones the run instead of failing users", () => {
  const h = fixture({ scanning: true }), config = { dry_run: false, run_now: true };
  h.make(config).initialize();
  for (let i = 0; i < 5; i++) assert.equal(tick(h, config).paused, true);
  assert.equal(h.state().active, true); assert.deepEqual(h.writes, []);
  assert.equal(h.events("run_waiting").length, 1, "waiting is reported once, not on every tick");
  h.scanning = false; untilIdle(h, config);
  const summary = h.events("run_summary");
  assert.equal(summary.length, 1); assert.equal(summary[0].sourceErrors, 0);
  assert.equal(h.getRating(user, "artist", "album-artist"), 3);
});

test("a scan starting during a write defers the item and resumes without failures", () => {
  for (const kind of ["album", "artist"]) {
    const h = fixture({ users: [user] }), config = { dry_run: false, run_now: true, rate_albums: kind === "album", rate_artists: kind === "artist" };
    const id = kind === "album" ? "album-a" : "album-artist", key = ownerKey(user, kind, id);
    let started = false;
    h.after = (name, request) => {
      if (!started && name === "kvstore_set" && request.key === key && decode(request.value).pending) started = h.scanning = true;
    };
    h.make(config).initialize();
    assert.equal(tick(h, config).paused, true);
    assert.equal(started, true); assert.deepEqual(h.writes, []);
    assert.equal(decode(h.storage.get(key)).pending, null);
    h.scanning = false; untilIdle(h, config);
    const summary = h.events("run_summary")[0];
    assert.equal(summary[kind + "s"].failed, 0);
    assert.ok(h.writes.some(w => w.id === id));
  }
});

test("a brief outage retries from the last checkpoint instead of ending the user's run", () => {
  for (const endpoint of ["getMusicFolders?", "getAlbumList2?"]) {
    const h = fixture({ users: [user] }), config = { dry_run: false, run_now: true };
    h.make(config).initialize();
    let failures = 2;
    h.before = (name, request) => uriStarts(request, endpoint) && failures-- > 0 ? { error: "database is locked" } : undefined;
    untilIdle(h, config);
    assert.equal(h.events("user_scan_retry").length, 2, endpoint);
    assert.equal(h.events("user_scan_failed").length, 0);
    assert.equal(h.events("run_summary")[0].sourceErrors, 0);
    assert.equal(h.getRating(user, "album", "album-a"), 5);
  }
});

test("a user who keeps failing is reported and cannot block the remaining users", () => {
  // The first user in sorted order fails; the second must still be processed.
  for (const endpoint of ["getMusicFolders?", "getAlbumList2?"]) {
    const h = fixture(), config = { run_now: true };
    h.make(config).initialize();
    h.before = (name, request) => uriStarts(request, endpoint) && request.uri.includes(`u=${user}`) ? { error: "broken account" } : undefined;
    untilIdle(h, config);
    assert.equal(h.events("user_scan_failed").length, 1, endpoint);
    assert.deepEqual(h.events("user_summary").map(e => [e.user, e.sourceComplete]), [[user, false], [other, true]]);
    assert.equal(h.events("run_summary")[0].users, 2);
    assert.equal(h.events("run_summary")[0].sourceErrors, 1);
  }
});

test("a failure that recurs after successful batches still ends", () => {
  const h = fixture({ users: [user], pageCap: 1 }), config = { run_now: true, batch_size: 1 };
  h.make(config).initialize();
  h.before = (name, request) => uriStarts(request, "getAlbumList2?") && request.uri.includes("offset=2") ? { error: "bad page" } : undefined;
  untilIdle(h, config);
  assert.equal(h.events("user_scan_failed").length, 1);
});

test("a storage outage never discards the user's progress", () => {
  const h = fixture({ users: [user] }), config = { run_now: true, dry_run: false };
  h.make(config).initialize();
  h.before = (name, request) => name === "kvstore_set" && request.key === STATE ? { error: "database is locked" } : undefined;
  for (let i = 0; i < 8; i++) assert.match(tick(h, config).error, /locked/);
  h.before = null; untilIdle(h, config);
  assert.equal(h.events("run_summary")[0].sourceErrors, 0);
});

test("damaged request and schedule records repair themselves without starting a run", () => {
  for (const name of ["manual", "daily", "daily-handled", "schedule"]) for (const value of [encode(42), "%%%", ""]) {
    const h = fixture({ users: [user] }), config = { run_now: true };
    h.storage.set("automatic-ratings:v1:manual", encode(true));
    h.storage.set("automatic-ratings:v1:" + name, value);
    h.make(config).initialize();
    assert.equal(tick(h, config).waiting, true, `${name} ${value}`);
    assert.equal(h.events("run_started").length, 0);
    config.run_now = false; untilIdle(h, config);
    assert.equal(h.events("run_summary").length, 1, `${name} blocked a later request`);
    h.clock += 1000; tick(h, config, "daily"); untilIdle(h, config);
    assert.equal(h.events("run_summary").length, 2, `${name} blocked the daily run`);
  }
});

test("a user or library change restarts the run with the new access", () => {
  for (const [mutate, users] of [[h => h.users.push("example-second"), 3], [h => h.users.pop(), 1], [h => h.grants.push(2), 2]]) {
    const h = fixture(), config = { batch_size: 1, dry_run: false }, p = h.make(config);
    p.initialize(); p.startRun(); p.refresh(); mutate(h);
    assert.equal(tick(h, config).cancelled, true);
    untilIdle(h, config);
    assert.equal(h.events("run_started").length, 2);
    assert.equal(h.events("run_summary").length, 1);
    assert.equal(h.events("run_summary")[0].users, users);
  }
});

test("an access restart never applies settings that were not requested", () => {
  const h = fixture(), config = { batch_size: 1, dry_run: true }, p = h.make(config);
  p.initialize(); p.startRun(); p.refresh(); h.users.pop();
  assert.equal(tick(h, config).cancelled, true);
  config.dry_run = false;
  for (let i = 0; i < 3; i++) assert.equal(tick(h, config).waiting, true);
  assert.equal(h.events("run_started").length, 1); assert.deepEqual(h.writes, []);
});

test("losing all access ends an access restart after one warning", () => {
  const h = fixture(), config = { batch_size: 1 }, p = h.make(config);
  p.initialize(); p.startRun(); p.refresh(); h.users.length = 0;
  assert.equal(tick(h, config).cancelled, true);
  for (let i = 0; i < 3; i++) assert.equal(tick(h, config).waiting, true);
  assert.equal(h.events("run_skipped").length, 1);
});

test("usernames with quotes keep their ownership history visible to the precheck", () => {
  // SQLite LIKE treats the backslash in the JSON-encoded name as its escape character, so the host lists nothing.
  const name = 'quoted"user', h = fixture({ users: [name] }), key = ownerKey(name, "album", "album-a");
  for (const album of h.albums) for (const song of album.songs) song.userRating = 0;
  h.storage.set(key, encode({ version: 1, rating: 5, manual: false, pending: null }));
  h.before = n => n === "kvstore_list" ? {} : undefined;
  h.run({ dry_run: false });
  assert.equal(h.events("user_summary")[0].skipped, false);
  assert.equal(decode(h.storage.get(key)).manual, true);
});

test("ownership of a username that differs only by letter case does not disable the shortcut", () => {
  const h = fixture({ users: [other] });
  h.before = n => n === "kvstore_list" ? { keys: [ownerKey(other.toUpperCase(), "album", "album-a")] } : undefined;
  h.run();
  assert.equal(h.events("user_summary")[0].skipped, true);
});

test("ratings already owned and correct are not rewritten or read again under replace", () => {
  const h = fixture({ users: [user] }), config = { dry_run: false, album_rating_policy: "replace", artist_rating_policy: "replace" };
  h.run(config); h.schedules.clear(); h.calls.length = 0; h.clock += 1000;
  h.run(config);
  assert.equal(h.events("user_summary")[1].albums.updated, 0);
  assert.equal(h.calls.filter(c => c.name === "kvstore_set" && c.request.key.includes(":owner:")).length, 0);
  // One read to calculate and one to verify the artist source.
  assert.equal(h.calls.filter(c => uriStarts(c.request, "getAlbum?") && c.request.uri.includes("id=album-a&")).length, 2);
});

test("previews skip checks that only protect writes", () => {
  const h = fixture({ users: [user] });
  h.run({ rate_artists: false });
  assert.equal(h.events("user_summary")[0].albums.updated, 2);
  assert.equal(h.calls.filter(c => uriStarts(c.request, "getAlbum?")).length, 4);
});

test("checkpoints are spaced by time within a callback and always saved at its end", () => {
  const h = fixture({ users: [user] }), config = { run_now: true, batch_size: 1 };
  h.make(config).initialize(); h.calls.length = 0;
  h.before = (name, request) => { if (uriStarts(request, "getAlbum?")) h.clock += 3000; };
  assert.equal(h.make(config).onSchedule({ payload: "worker" }).active, true);
  const saves = h.calls.filter(c => c.name === "kvstore_set" && c.request.key === STATE);
  assert.ok(saves.length >= 2 && saves.length <= 5, `${saves.length} checkpoints`);
  const progress = h.events("run_progress").at(-1), saved = h.state().current;
  assert.equal(saved.index, progress.scannedAlbums); assert.equal(saved.verifyIndex, progress.verifiedAlbums);
});

test("settings are read from the host once per plugin instance", () => {
  const reads = [], read = cachedReader(key => { reads.push(key); return key === "missing" ? null : "value"; });
  for (let i = 0; i < 3; i++) { assert.equal(read("a"), "value"); assert.equal(read("missing"), null); }
  assert.deepEqual(reads, ["a", "missing"]);
});

test("slow checkpoints shorten the work so that a call keeps a reserve below the host limit", () => {
  for (const cost of [500, 4000, 7000, 7400, 9000]) {
    const h = fixture({ users: [user] }), config = { run_now: true, batch_size: 1 };
    h.make(config).initialize();
    h.before = (name, request) => {
      // Only a snapshot holding a user's library is large.
      if (request.key === STATE) { if ((request.value ? decode(request.value) : h.state()).current) h.clock += cost; }
      else if (name === "subsonicapi_call") h.clock += 400;
    };
    let longest = 0, active = true;
    for (let n = 0; active; n++) {
      assert.ok(n < 60, "Run did not finish");
      const started = h.clock; active = h.make(config).onSchedule({ payload: "worker" }).active;
      // The first call also reads the checkpoint to start the run.
      if (n) longest = Math.max(longest, h.clock - started);
    }
    assert.ok(longest <= 26000, `${longest} ms with ${cost} ms checkpoints`);
    assert.equal(h.events("run_summary").length, 1);
  }
});
