import { app } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { ffmpegArgs, parseProbe, type MediaInfo } from "../shared/media";
import { isSessionFile } from "./torrent";

/**
 * ffmpeg for the sound (and pictures) Chromium cannot play: it reads a file of the torrent from the
 * engine's local address and serves the window a fragmented MP4 from 127.0.0.1, with the picture
 * copied and the sound as AAC (see ../shared/media.ts). One ffmpeg per request; it ends with it.
 */
const EXE = process.platform == "win32" ? "ffmpeg.exe" : "ffmpeg";

/** The ffmpeg shipped with the app, else the one in PATH (as in development). */
export function ffmpegPath(): string {
  if (process.env.DPM_FFMPEG) return process.env.DPM_FFMPEG;
  const own = app.isPackaged ? path.join(process.resourcesPath, "ffmpeg", EXE) : path.join(__dirname, "..", "..", "resources", "ffmpeg", EXE);
  return fs.existsSync(own) ? own : "ffmpeg";
}

const PROBE_TIMEOUT = 120_000;
const probes = new Map<string, Promise<MediaInfo | null>>();
const children = new Set<ChildProcess>();

/** The streams of a file of the running session, or null without ffmpeg or when it cannot read it. */
export function probe(url: string): Promise<MediaInfo | null> {
  if (!isSessionFile(url)) return Promise.resolve(null);
  let p = probes.get(url);
  if (!p) {
    p = run(url).then(info => {
      if (!info) probes.delete(url);
      return info;
    });
    probes.set(url, p);
  }
  return p;
}

function run(url: string): Promise<MediaInfo | null> {
  return new Promise(resolve => {
    let err = "";
    let child: ChildProcess;
    try {
      child = spawn(ffmpegPath(), ["-hide_banner", "-nostdin", "-reconnect", "1", "-reconnect_on_network_error", "1", "-i", url],
        { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    children.add(child);
    const timer = setTimeout(() => child.kill("SIGKILL"), PROBE_TIMEOUT);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (s: string) => {
      if (err.length < 256 * 1024) err += s;
    });
    child.on("error", () => resolve(null)); // no ffmpeg
    child.on("close", () => {
      clearTimeout(timer);
      children.delete(child);
      resolve(parseProbe(err));
    });
  });
}

let server: Promise<string> | null = null;
const token = randomBytes(16).toString("hex");

/** The address the window asks for streams at: http://127.0.0.1:<port>/<token>/ */
export function base(): Promise<string> {
  server ??= new Promise((resolve, reject) => {
    const s = http.createServer(serve);
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}/${token}/`));
  });
  return server;
}

/** GET /<token>/stream?u=<file URL>&t=<seconds>&a=<audio>&v=copy|encode|none&c=<video codec> */
function serve(req: http.IncomingMessage, res: http.ServerResponse) {
  const u = new URL(req.url ?? "/", "http://127.0.0.1");
  const file = u.searchParams.get("u") ?? "";
  const video = u.searchParams.get("v");
  if (u.pathname != `/${token}/stream` || req.method != "GET" || !isSessionFile(file) || (video != "copy" && video != "encode" && video != "none")) {
    res.writeHead(404).end();
    return;
  }
  const start = Math.max(0, Number(u.searchParams.get("t")) || 0);
  const a = u.searchParams.get("a");
  const audio = a == null || a == "" ? null : Math.max(0, Math.floor(Number(a)) || 0);
  const child = spawn(ffmpegPath(), ffmpegArgs(file, start, audio, video, u.searchParams.get("c")), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  children.add(child);
  let err = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (s: string) => (err = (err + s).slice(-4000)));
  res.writeHead(200, { "Content-Type": "video/mp4", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
  child.stdout!.pipe(res, { end: false });
  // a stream that ends early (ffmpeg failed) is cut, so the window knows to ask again
  child.on("close", code => {
    children.delete(child);
    if (code == 0) res.end();
    else {
      if (!res.destroyed) console.error(`ffmpeg ${code}: ${err.trim()}`);
      res.destroy();
    }
  });
  child.on("error", () => res.destroy());
  // the window moved on (a seek, another voice-over, the player closed). SIGTERM would have ffmpeg
  // finish its file first, and it can be stuck writing to the pipe nobody reads any more.
  res.on("close", () => {
    child.stdout!.unpipe(res);
    child.stdout!.resume();
    child.kill("SIGKILL");
  });
}

/** Ends every ffmpeg (the session ended, or the app quits). */
export function stopAll() {
  for (const c of children) c.kill("SIGKILL");
  children.clear();
  probes.clear();
}
