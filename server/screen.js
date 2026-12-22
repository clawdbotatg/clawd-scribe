// A readable picture of the call's window, for "Look at the screen". It goes to
// Claude, so only a window whose title says it is a call will do. A chat or
// another tab never stands in for it: no sure window, no picture.
const { execFile } = require("child_process");
const { BIN, isCall, lookAtWindows, pickMeeting } = require("./obs");

const GONE = "can't see the call's window (is its tab in front?)";
// a web page about "Zoom meetings" is not one: that title counts in Zoom only
const sure = (w) => isCall(w) && (!/\bzoom (meeting|webinar)/i.test(w.title) || /zoom/i.test(w.app));

async function meetingPicture(patterns, { look = lookAtWindows, bin = BIN } = {}) {
  const { candidates, byId } = await look(patterns);
  const meeting = pickMeeting(candidates.filter(sure));
  if (!meeting) throw new Error(GONE);
  // an older helper ignores the id and picks a window by itself
  if (!byId) throw new Error("native/meetshot is out of date: npm run build:native");
  return new Promise((resolve, reject) => {
    execFile(bin, [JSON.stringify({ id: meeting.id, title: meeting.title })], { encoding: "buffer", maxBuffer: 20e6, timeout: 6000 }, (e, out, err) => {
      if (!e && out.length > 1000) return resolve(out);
      if (e && e.code === 2) return reject(new Error(GONE));
      console.error("[wingman] picture failed:", String(err || (e && e.message)).trim().slice(0, 200));
      reject(new Error("couldn't take a picture of the call's window"));
    });
  });
}

module.exports = { meetingPicture };
