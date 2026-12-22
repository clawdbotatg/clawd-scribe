// "Look at the screen": only a window that is surely the call is pictured.
// Run: node test/test_screen.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { meetingPicture } = require("../server/screen");

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "screen-"));
  const log = path.join(dir, "log");
  const bin = path.join(dir, "shot");
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire("fs").appendFileSync(${JSON.stringify(log)}, process.argv[2] + "\\n");\nif (process.argv[2].includes("gone")) process.exit(2);\nprocess.stdout.write("j".repeat(2000));\n`, { mode: 0o755 });
  const win = (id, app, title, score, area = 9e5) => ({ id, app, title, score, area });
  const teams = win(1, "Microsoft Teams", "Chat | Someone | Microsoft Teams", 6, 2e6);
  const home = win(2, "zoom.us", "Zoom Workplace", 6, 2e6);
  const page = win(3, "Google Chrome", "How to join a Zoom meeting", 2, 3e6);
  const shot = (candidates, byId = true) => meetingPicture([], { bin, look: async () => ({ candidates, byId }) });

  assert.strictEqual((await shot([teams, home, page, win(4, "Google Chrome", "Meet - demo", 2)])).length, 2000);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(log, "utf8")), { id: 4, title: "Meet - demo" });
  for (const only of [[], [teams], [home], [page]]) await assert.rejects(shot(only), /can't see the call/);
  await assert.rejects(shot([win(4, "Google Chrome", "Meet - demo", 2)], false), /out of date/);
  assert.strictEqual(fs.readFileSync(log, "utf8").trim().split("\n").length, 1, "no other picture was taken");
  await assert.rejects(shot([win(5, "Google Chrome", "Meet - gone", 2)]), /can't see the call/);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log("screen: ok");
})().catch((e) => { console.error(e); process.exit(1); });
