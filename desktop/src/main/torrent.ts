import { app } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { TorrentFile, TorrentState } from "../shared/torrent";
import { emptyState, validMagnet } from "../shared/torrent";
import * as store from "./store";

/**
 * One engine process per viewing session, as in the Android app (TorrentService.kt): the Go engine
 * (../engine) gets its options as one JSON line on stdin, reports its state as a JSON line a second
 * on stdout and serves the torrent's files over HTTP on 127.0.0.1. Closing its stdin stops it, also
 * when this process dies. The buffer folder is removed when the session ends and, after a crash,
 * at the next start.
 */
const MiB = 1024 * 1024;
const EXE = process.platform == "win32" ? "dopamine-stream.exe" : "dopamine-stream";
/** A session handed to an external player ends this long after the last read with no client connected. */
const EXTERNAL_IDLE_SEC = 120;

export const enginePath = () =>
  process.env.DPM_ENGINE ?? (app.isPackaged ? path.join(process.resourcesPath, "engine", EXE) : path.join(__dirname, "..", "..", "resources", "engine", EXE));

const bufferBase = () => process.env.DPM_BUFFER_DIR ?? path.join(os.tmpdir(), "dopamine-torrent-stream");

const remove = (dir: string) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

let startup: Promise<void> | null = null;

/** Leftovers of a session that did not end cleanly (the app was killed) go first. */
export function startCleanup() {
  startup = remove(bufferBase()).catch(e => console.error("buffer cleanup:", e));
}

interface Status {
  State?: string;
  Error?: string;
  Files?: { Index: number; Name: string; Size: number; URL: string }[];
  Seeds?: number;
  Peers?: number;
  Down?: number;
  Up?: number;
  Used?: number;
  LastRead?: number;
  Connections?: number;
}

class Session {
  child: ChildProcess | null = null;
  closed = false;
  /** When the video went to an external player (seconds), 0 while the app's own player shows it. */
  externalAt = 0;
  state: TorrentState;
  constructor(readonly key: string, readonly movieId: number) {
    this.state = { ...emptyState(), session: key, movieId, message: "Подключаемся к раздаче" };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    if (!child) return;
    child.stdin?.end();
    // a graceful exit closes the peer connections; an engine that hangs is killed
    const timer = setTimeout(() => child.kill(), 3000);
    child.once("exit", () => clearTimeout(timer));
  }
}

let active: Session | null = null;
const listeners = new Set<(s: TorrentState) => void>();
let last: TorrentState = emptyState();

function emit(session: Session, state: TorrentState) {
  session.state = state;
  last = state;
  listeners.forEach(l => l(state));
}

export const onState = (listener: (s: TorrentState) => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const state = () => last;

/** Starts a session for the title's saved release; the state carries the session's key. */
export function start(movieId: number): string {
  const source = store.torrentSource(movieId);
  if (!source) throw new Error("Раздача не выбрана");
  active?.close();
  const session = new Session(randomUUID(), movieId);
  active = session;
  emit(session, session.state);
  void run(session, source);
  return session.key;
}

export function stop(key: string) {
  if (active?.key == key) active.close();
}

/** The video went to an external player: the session lives on while that player reads. */
export function markExternal(key: string) {
  if (active?.key == key) active.externalAt = Math.floor(Date.now() / 1000);
}

function freeSpace(dir: string): number {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

async function run(session: Session, source: string) {
  let dir: string | null = null;
  let failure: string | null = null;
  let exited: Promise<void> = Promise.resolve();
  try {
    await startup;
    dir = path.join(bufferBase(), session.key);
    await fs.promises.mkdir(dir, { recursive: true });
    const settings = store.settings();
    // a buffer larger than the free space failed mid-film with a write error: fit it to the disk instead
    const limit = Math.min(settings.bufferMiB * MiB, freeSpace(dir) - 64 * MiB);
    if (limit < 32 * MiB) throw new Error("Недостаточно места для буфера");
    const options: Record<string, string | number> = { Dir: dir, Limit: limit, Upload: Math.max(0, settings.uploadKiB) * 1024 };
    if (validMagnet(source)) options.Magnet = source;
    else {
      const doc = store.torrentFilePath(source);
      if (!doc || !fs.existsSync(doc)) throw new Error("Нет доступа к .torrent. Выберите файл снова");
      options.Document = doc;
    }
    if (session.closed) return;
    const engine = enginePath();
    if (!fs.existsSync(engine)) throw new Error("Торрент-движок не найден. Переустановите приложение");
    const child = spawn(engine, [], {
      cwd: dir,
      env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    session.child = child;
    exited = new Promise(resolve => {
      child.once("close", () => resolve());
      // a process that never started may not report "close"
      child.once("error", () => resolve());
    });
    // a closed session closes stdin; the engine may also be gone already
    child.stdin.on("error", () => {});
    child.stdin.write(JSON.stringify(options) + "\n");
    if (session.closed) child.stdin.end();
    const lines = readline.createInterface({ input: child.stdout });
    const spawnError = new Promise<never>((_, reject) => child.once("error", reject));
    spawnError.catch(() => {});
    let files: TorrentFile[] = [];
    const reading = (async () => {
      for await (const line of lines) {
        if (session.closed || active !== session) break;
        let j: Status;
        try {
          j = JSON.parse(line) as Status;
        } catch {
          continue;
        }
        if (j.Files) files = j.Files.map(f => ({ index: f.Index, name: f.Name, size: f.Size, url: f.URL }));
        if (j.Error) throw new Error(j.Error);
        emit(session, {
          session: session.key, movieId: session.movieId, message: j.State ?? "", files,
          seeds: j.Seeds ?? 0, peers: j.Peers ?? 0, down: j.Down ?? 0, up: j.Up ?? 0, used: j.Used ?? 0, error: null,
        });
        const lastRead = Math.max(session.externalAt, j.LastRead ?? 0);
        if (session.externalAt > 0 && (j.Connections ?? 0) == 0 && Date.now() / 1000 - lastRead > EXTERNAL_IDLE_SEC) break;
      }
    })();
    await Promise.race([reading, spawnError]);
    if (!session.closed && session.externalAt == 0 && active === session) throw new Error("Соединение с торрент-движком прервано");
  } catch (e) {
    if (!session.closed) failure = (e as NodeJS.ErrnoException).code == "ENOENT" ? "Торрент-движок не найден. Переустановите приложение" : (e as Error).message || "Раздача недоступна";
  } finally {
    session.close();
    await exited;
    let cleanupError: string | null = null;
    if (dir) await remove(dir).catch(() => { cleanupError = "Не удалось очистить буфер"; });
    if (active === session) {
      emit(session, { ...emptyState(), session: session.key, movieId: session.movieId, error: cleanupError ?? failure ?? "Просмотр остановлен" });
      active = null;
    }
  }
}

/** Ends the session when the app quits: the engine is told to stop, then killed; the buffer goes. */
export function shutdown() {
  const session = active;
  active = null;
  if (!session) return;
  session.closed = true;
  session.child?.stdin?.end();
  session.child?.kill();
  try {
    fs.rmSync(path.join(bufferBase(), session.key), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // removed at the next start
  }
}

const MAX_TEXT = 8 * MiB;

/** Whether [url] is a file of the running session (the engine serves nothing else worth asking for). */
export const isSessionFile = (url: string) => !!active && active.state.files.some(f => f.url == url);

/** A subtitle file of the running session, as text (UTF-8, or Windows-1251 as old Russian files are). */
export function text(url: string): Promise<string> {
  const session = active;
  if (!session || !session.state.files.some(f => f.url == url)) return Promise.reject(new Error("Файл не из текущей раздачи"));
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 90_000 }, res => {
      if (res.statusCode != 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_TEXT) req.destroy(new Error("Файл субтитров слишком большой"));
        else chunks.push(c);
      });
      res.on("end", () => resolve(decode(Buffer.concat(chunks))));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("Субтитры не загрузились")));
    req.on("error", reject);
  });
}

export function decode(bytes: Buffer): string {
  if (bytes[0] == 0xff && bytes[1] == 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] == 0xfe && bytes[1] == 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1251").decode(bytes);
  }
}
