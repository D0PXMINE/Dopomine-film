// Builds the torrent engine (../engine, Go) for the computer the app is packaged for:
// resources/engine/dopamine-stream[.exe], which electron-builder ships next to the catalog.
// node scripts/build-engine.mjs [--platform win32|linux|darwin] [--arch x64|arm64]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const engine = path.join(root, "..", "engine");
const arg = name => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const platform = arg("platform") ?? process.platform;
const arch = arg("arch") ?? process.arch;
const goos = { win32: "windows", linux: "linux", darwin: "darwin" }[platform];
const goarch = { x64: "amd64", arm64: "arm64" }[arch];
if (!goos || !goarch) {
  console.error(`build-engine: no engine for ${platform}/${arch}`);
  process.exit(1);
}

const out = path.join(root, "resources", "engine", platform == "win32" ? "dopamine-stream.exe" : "dopamine-stream");
fs.mkdirSync(path.dirname(out), { recursive: true });
// one engine per package: a binary of another system left over from an earlier build goes
for (const f of fs.readdirSync(path.dirname(out))) if (path.join(path.dirname(out), f) != out) fs.rmSync(path.join(path.dirname(out), f), { force: true });

const go = process.env.GO_BINARY || "go";
const r = spawnSync(go, ["build", "-trimpath", "-tags", "disable_libutp,nosqlite", "-ldflags=-s -w", "-o", out, "."], {
  cwd: engine,
  stdio: "inherit",
  // no C toolchain needed: the engine is pure Go with these tags
  env: { ...process.env, GOOS: goos, GOARCH: goarch, CGO_ENABLED: "0" },
});
if (r.error) {
  console.error(`build-engine: ${r.error.message}. Install Go (https://go.dev/dl/) to build the torrent engine.`);
  process.exit(1);
}
if (r.status != 0) process.exit(r.status ?? 1);
if (platform != "win32") fs.chmodSync(out, 0o755);
console.log(`engine: ${path.relative(root, out)} (${goos}/${goarch}, ${(fs.statSync(out).size / 1048576).toFixed(1)} MiB)`);
