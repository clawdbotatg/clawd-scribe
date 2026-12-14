const assert = require("assert");
const { shouldAutoStop } = require("../server/autostop");

const MIN = 60e3;
const now = 100 * MIN;
const base = { now, sawWindow: true, goneSince: now - 11 * MIN, lastThemAt: now - 11 * MIN, minutes: 10 };

assert.strictEqual(shouldAutoStop(base), true);
// window still there, or only just gone
assert.strictEqual(shouldAutoStop({ ...base, goneSince: 0 }), false);
assert.strictEqual(shouldAutoStop({ ...base, goneSince: now - 9 * MIN }), false);
// window hidden but the call is still talking
assert.strictEqual(shouldAutoStop({ ...base, lastThemAt: now - 2 * MIN }), false);
// never had a meeting window (in person): never stopped
assert.strictEqual(shouldAutoStop({ ...base, sawWindow: false }), false);
// turned off
assert.strictEqual(shouldAutoStop({ ...base, minutes: 0 }), false);
console.log("test_autostop: ok");
