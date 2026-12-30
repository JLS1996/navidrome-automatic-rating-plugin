"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { fixture } = require("./helpers");
const { ownerKey, decode } = require("../src/plugin");
const user = "example-reader";
// Small deterministic generator: a failing seed can be replayed.
function random(seed) {
  return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const ratings = h => Object.fromEntries([...h.ratings].filter(([, value]) => value > 0).sort());

for (const mode of ["errors", "lost responses", "killed callbacks", "library scans", "mixed"]) {
  test(`ratings converge and manual ratings survive random faults: ${mode}`, () => {
    for (let seed = 1; seed <= 60; seed++) {
      const roll = random(seed), policy = seed % 2 ? "preserve" : "replace", label = `${mode}, seed ${seed}`;
      const config = { dry_run: false, batch_size: 1 + seed % 7, album_rating_policy: policy, artist_rating_policy: policy, run_now: false };
      const prepare = () => { const h = fixture(); h.setRating(user, "album", "album-a", 2); h.setRating(user, "artist", "low-artist", 4); return h; };
      const clean = prepare(); clean.run(config);

      const h = prepare(); let faults = true, killed = false;
      const active = kind => faults && (mode === kind || mode === "mixed");
      h.before = (name, request) => {
        h.clock += 200;
        if (killed) throw Error("killed");
        if (active("killed callbacks") && roll() < 0.01) { killed = true; throw Error("killed"); }
        if (active("errors") && roll() < 0.03) return { error: "injected failure" };
        if (active("library scans") && roll() < 0.03) h.scanning = !h.scanning;
      };
      h.after = () => active("lost responses") && roll() < 0.03 ? { error: "injected lost response" } : undefined;
      const callback = payload => { killed = false; h.clock += 10000; try { return h.make(config).onSchedule({ payload }); } catch (_) { return {}; } };
      const tick = () => {
        assert.ok(h.schedules.has("automatic-ratings-worker"), `${label}: worker timer lost`);
        const result = callback("worker");
        if (!result.busy) return result;
        // The callback that took the lock is gone, so its lock timer fires.
        callback("recover"); return {};
      };
      faults = false; h.make(config).initialize(); faults = true;
      callback("daily");
      for (let i = 0; i < 40; i++) tick();
      faults = false; h.scanning = false;
      // One clean request after the faults must always complete and converge.
      for (let run = 0; run < 2; run++) {
        config.run_now = !config.run_now;
        for (let i = 0; !tick().waiting; i++) assert.ok(i < 100, `${label}: run did not finish`);
      }
      assert.deepEqual(ratings(h), ratings(clean), label);
      if (policy === "preserve") assert.equal(h.getRating(user, "album", "album-a"), 2, label);
      for (const [key, value] of h.storage) if (key.includes(":owner:")) assert.equal(decode(value)?.pending ?? null, null, `${label}: ${key}`);
      assert.ok(h.schedules.has("automatic-ratings-daily"), `${label}: daily schedule lost`);
      assert.ok(h.schedules.has("automatic-ratings-worker"), `${label}: worker lost`);
      assert.equal(h.events("state_reset").length, 0, label);
    }
  });
}
