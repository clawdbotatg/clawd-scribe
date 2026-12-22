// A readable picture of the meeting window, for "Look at the screen".
const { execFile } = require("child_process");
const path = require("path");

const BIN = path.join(__dirname, "..", "native", "meetshot");

// small: the watcher's own last frame, used when the helper can't run.
function meetingPicture(patterns, small, bin = BIN) {
  return new Promise((resolve, reject) => {
    execFile(bin, [JSON.stringify({ patterns })], { encoding: "buffer", maxBuffer: 20e6, timeout: 6000 }, (e, out, err) => {
      if (!e && out.length > 1000) return resolve(out);
      if (e && e.code === 2) return reject(new Error("no meeting window in view (is the call's tab in front?)"));
      if (small) {
        console.error("[wingman] full-size picture failed, using a small one:", String(err || (e && e.message)).trim().slice(0, 200));
        return resolve(small);
      }
      reject(new Error("couldn't take a picture of the meeting window"));
    });
  });
}

module.exports = { meetingPicture };
