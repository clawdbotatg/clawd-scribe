// When to stop a recording nobody stopped. A call that ended hours ago kept
// recording all afternoon (2026-12-14: 5.6 h for a 1 h call).
//
// Both must hold for `minutes`: the meeting window is gone, AND nobody on the
// far side has said anything. The window alone is not enough — it also reads
// as gone when the call is minimized or on another Space — and silence alone
// is not enough either. A recording that never had a meeting window (in
// person, phone) is never stopped. minutes = 0 turns this off.
function shouldAutoStop({ now, sawWindow, goneSince, lastThemAt, minutes }) {
  if (!minutes || !sawWindow || !goneSince) return false;
  const ms = minutes * 60e3;
  return now - goneSince >= ms && now - lastThemAt >= ms;
}

module.exports = { shouldAutoStop };
