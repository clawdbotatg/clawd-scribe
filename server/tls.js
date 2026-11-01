// Self-signed HTTPS for the LAN. iPhone Safari only allows the microphone on
// https pages, so the phone recorder (web/phone.html) needs this. The cert
// covers localhost, <hostname>.local and every LAN IP; it is regenerated when
// those change (new wifi, new DHCP lease).
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const DIR = path.join(__dirname, "..", "data", "tls");

function names(lanIps) {
  const host = os.hostname().replace(/\.local$/, "");
  return [`DNS:localhost`, `DNS:${host}.local`, `IP:127.0.0.1`, ...lanIps.map((ip) => `IP:${ip}`)].join(",");
}

function ensureCert(lanIps) {
  fs.mkdirSync(DIR, { recursive: true });
  const key = path.join(DIR, "key.pem");
  const cert = path.join(DIR, "cert.pem");
  const sanFile = path.join(DIR, "san.txt");
  const san = names(lanIps);
  let have = "";
  try { have = fs.readFileSync(sanFile, "utf8"); } catch {}
  if (have !== san || !fs.existsSync(key) || !fs.existsSync(cert)) {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "825",
      "-keyout", key, "-out", cert, "-subj", "/CN=clawd-scribe",
      "-addext", `subjectAltName=${san}`,
      "-addext", "extendedKeyUsage=serverAuth",
    ], { stdio: "ignore" });
    fs.writeFileSync(sanFile, san);
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

module.exports = { ensureCert };
