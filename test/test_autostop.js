const assert = require("assert");
const { shouldAutoStop } = require("../server/autostop");
const config = require("../server/config");

const MIN = 60e3;
const cfg = { quietMin: 10, overQuietMin: 3, overMin: 15, longMin: 60, maxMin: 180 };
const t0 = 1000 * MIN;
// a recording `ran` minutes old whose far side last spoke `quiet` minutes ago
const at = (ran, quiet, more = {}) =>
  shouldAutoStop({ now: t0 + ran * MIN, startedAt: t0, lastThemAt: t0 + (ran - quiet) * MIN, scheduledEnd: 0, farSide: true, heardThem: true, cfg, ...more });

// the far side went quiet: stop after quietMin, window or no window
assert.strictEqual(at(33, 9), null);
assert.ok(/10 min/.test(at(33, 10)));
// Record pressed early, nobody has joined yet: keep waiting...
assert.strictEqual(at(14, 14, { heardThem: false }), null);
// ...until the call is late and still nobody came
assert.ok(at(60, 60, { heardThem: false }));
assert.ok(at(45, 45, { heardThem: false, scheduledEnd: t0 + 30 * MIN }));
// a live call past the hour keeps recording while they talk
assert.strictEqual(at(100, 1), null);
assert.strictEqual(at(100, 2.9), null);
// past the hour with no calendar event, the wait is overQuietMin
assert.ok(/3 min/.test(at(61, 3)));
assert.strictEqual(at(59, 3), null);
// with a calendar event, "late" is overMin past its end, not the hour
const end30 = { scheduledEnd: t0 + 30 * MIN };
assert.strictEqual(at(44, 3, end30), null);
assert.ok(/scheduled end/.test(at(45, 3, end30)));
const end120 = { scheduledEnd: t0 + 120 * MIN };
assert.strictEqual(at(90, 5, end120), null);
assert.ok(at(90, 10, end120));
// hard cap, even mid-sentence, even in person
assert.ok(/180 min/.test(at(180, 0)));
assert.ok(at(180, 0, { farSide: false }));
// in person on the Mac mic: no far side, silence never stops it
assert.strictEqual(at(120, 120, { farSide: false }), null);
// rules set to 0 are off
assert.strictEqual(at(500, 500, { cfg: { quietMin: 0, overQuietMin: 0, maxMin: 0 } }), null);
assert.strictEqual(at(100, 9, { cfg: { ...cfg, longMin: 0 } }), null);

// an install with the old watcher.autoStopMin gets the new section; "off" carries over
const old = { watcher: { autoStopMin: 0 } };
config.migrate(old);
assert.strictEqual(old.watcher.autoStopMin, undefined);
assert.strictEqual(old.autoStop.quietMin, 0);
const plain = { watcher: { autoStopMin: 10 } };
config.migrate(plain);
assert.strictEqual(plain.autoStop, undefined);
console.log("test_autostop: ok");
