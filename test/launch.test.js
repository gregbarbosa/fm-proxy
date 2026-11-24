const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { freePort, request } = require("./helpers");

// The launcher's flags must reach the proxy, not only the launcher's own messages.
test("fm-launch.sh passes --fm-port, --proxy-port and --fm-bin to the proxy", async () => {
  const fmPort = await freePort();
  const proxyPort = await freePort();
  const launcher = spawn("bash", [path.join(__dirname, "..", "fm-launch.sh"),
    "--fm-port", String(fmPort), "--proxy-port", String(proxyPort),
    "--fm-bin", path.join(__dirname, "fixtures", "fake-fm.js")],
  { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  launcher.stdout.on("data", (d) => (out += d));
  launcher.stderr.on("data", (d) => (out += d));
  try {
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error(`no "stack up" in 15s:\n${out}`)), 15000);
      const poll = setInterval(() => {
        if (out.includes("stack up")) { clearTimeout(to); clearInterval(poll); resolve(); }
        if (launcher.exitCode != null) { clearTimeout(to); clearInterval(poll); reject(new Error(out)); }
      }, 100);
    });
    // The proxy's /health passes through to the fake fm serve on fmPort.
    const res = await request(proxyPort, { method: "GET", path: "/health" });
    assert.strictEqual(res.status, 200, out);
    assert.ok(res.body.includes('"fake":true'), res.body);
  } finally {
    try { process.kill(-launcher.pid, "SIGTERM"); } catch {}
  }
});

// fm allows pcc only when every process above it is Apple-signed. A Homebrew bash first
// on PATH is not, so the launcher must not look its interpreter up there.
test("fm-launch.sh does not run under a bash found on PATH", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-launch-"));
  try {
    fs.writeFileSync(path.join(dir, "bash"), "#!/bin/sh\necho DECOY\n", { mode: 0o755 });
    const r = spawnSync(path.join(__dirname, "..", "fm-launch.sh"), ["--help"],
      { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes("DECOY"), r.stdout);
    assert.ok(r.stdout.includes("Usage: ./fm-launch.sh"), r.stdout);
  } finally { fs.rmSync(dir, { recursive: true }); }
});
