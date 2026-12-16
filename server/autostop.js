// When to stop a recording nobody stopped. Returns why (a string), or null.
//
// 2026-12-15: a 25 min call recorded for 17 h. The old rule waited for the
// meeting window to go away, and the call's tab stayed open all night. The
// window is no longer asked: a recording ends when the far side goes quiet.
//
// Measured over 145 saved calls: inside a live call the far side was never
// quiet for more than 8.4 min, and never for 3 min once past the hour. Calls
// with real talk ran up to 133 min, so the one-hour mark only shortens the
// wait; it does not stop a call that is still talking.
//
//   quietMin      far side spoke, then went quiet this long: stop
//   overQuietMin  the shorter wait once the call is running late
//   overMin       late = this long past the calendar event's end,
//   longMin       or, with no calendar event, this long into the recording
//   maxMin        stop no matter what
//
// "Far side" is system audio (or the whole room on a phone recording); the
// mic keeps hearing the room all night. farSide is false for a recording that
// has no far side at all (in person on this Mac's mic): only maxMin ends it.
// Before the far side has said a word (heardThem false) quietMin does not
// count — Record gets pressed well before the others join (two of the 145
// started 10+ min early) — so a call nobody joins ends by the late rule.
// A rule set to 0 is off.
function shouldAutoStop({ now, startedAt, scheduledEnd, lastThemAt, farSide, heardThem, cfg }) {
  const MIN = 60e3;
  const { quietMin, overQuietMin, overMin, longMin, maxMin } = cfg || {};
  const ranMin = (now - startedAt) / MIN;
  if (maxMin && ranMin >= maxMin) return `recording ran ${Math.round(ranMin)} min`;
  if (!farSide) return null;
  const quiet = (now - lastThemAt) / MIN;
  if (heardThem && quietMin && quiet >= quietMin) return `nobody on the call talked for ${quietMin} min`;
  const late = scheduledEnd ? now >= scheduledEnd + (overMin || 0) * MIN : longMin > 0 && ranMin >= longMin;
  if (late && overQuietMin && quiet >= overQuietMin) {
    return `nobody on the call talked for ${overQuietMin} min, ${scheduledEnd ? "past the scheduled end" : `${Math.round(ranMin)} min in`}`;
  }
  return null;
}

module.exports = { shouldAutoStop };
