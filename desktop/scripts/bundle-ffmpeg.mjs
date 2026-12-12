// Puts the ffmpeg the app ships with into resources/ffmpeg (electron-builder takes it from there):
// it plays the sound Chromium cannot decode (AC3, E-AC3, DTS, TrueHD) and the pictures it cannot
// show (see src/shared/media.ts). CI installs the static build of the npm package ffmpeg-static
// (`npm install --no-save ffmpeg-static@5.3.0`: ffmpeg 6.1 on Windows, 7.0 on Linux, GPL) and runs this script; without
// resources/ffmpeg the app uses the ffmpeg in PATH, as in development.
//
//   node scripts/bundle-ffmpeg.mjs [--from <ffmpeg binary>]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const from = args.includes("--from") ? path.resolve(args[args.indexOf("--from") + 1]) : createRequire(import.meta.url)("ffmpeg-static");
if (!from || !fs.existsSync(from)) throw new Error(`no ffmpeg binary at ${from}`);

const dir = path.join(root, "resources", "ffmpeg");
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const out = path.join(dir, process.platform == "win32" ? "ffmpeg.exe" : "ffmpeg");
fs.copyFileSync(from, out);
if (process.platform != "win32") fs.chmodSync(out, 0o755);
// the build's licence and where its sources are (ffmpeg-static downloads both next to the binary)
for (const [suffix, name] of [[".LICENSE", "LICENSE.txt"], [".README", "README.txt"]])
  if (fs.existsSync(from + suffix)) fs.copyFileSync(from + suffix, path.join(dir, name));

// what the app asks of it: the decoders Chromium lacks, AAC and H.264 out, MP4 fragments, HTTP in
const list = flag => {
  const r = spawnSync(out, ["-hide_banner", flag], { encoding: "utf8" });
  if (r.status != 0) throw new Error(`${out} ${flag}: ${r.error ?? r.stderr}`);
  return r.stdout;
};
const need = { "-decoders": ["ac3", "eac3", "dca", "truehd", "mpeg4", "hevc"], "-encoders": ["aac", "libx264"], "-muxers": ["mp4"], "-protocols": ["http"] };
for (const [flag, names] of Object.entries(need)) {
  const text = list(flag);
  const missing = names.filter(n => !new RegExp(`(^|\\s)${n}(\\s|$)`, "m").test(text));
  if (missing.length) throw new Error(`${out} lacks ${flag.slice(1)}: ${missing.join(", ")}`);
}
const version = spawnSync(out, ["-version"], { encoding: "utf8" }).stdout.split("\n")[0];
console.log(`ffmpeg: ${path.relative(root, out)} (${version}, ${(fs.statSync(out).size / 2 ** 20).toFixed(1)} MiB)`);
