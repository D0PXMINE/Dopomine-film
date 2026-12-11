import { app } from "electron";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EpisodeMapping } from "../shared/torrent";
import { validMagnet } from "../shared/torrent";
import type { HistoryItem, Movie, Settings } from "../shared/types";
import { BUFFER_SIZES } from "../shared/types";

export const DEFAULT_SETTINGS: Settings = {
  theme: "system",
  animations: true,
  autoResume: true,
  autoNext: true,
  autoSkip: false,
  volume: 1,
  muted: false,
  catalogCheckedAt: 0,
  bufferMiB: 512,
  uploadKiB: 0,
  externalPlayer: false,
  playerPath: "",
};

/** Settings of this version only: the player site's address and ad blocking of 1.x are gone. */
function known(raw: Partial<Settings> | undefined): Settings {
  const out = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    const v = raw?.[key];
    if (v !== undefined && typeof v == typeof DEFAULT_SETTINGS[key]) (out as Record<string, unknown>)[key] = v;
  }
  return checked(out);
}

function checked(s: Settings): Settings {
  if (!BUFFER_SIZES.includes(s.bufferMiB)) s.bufferMiB = DEFAULT_SETTINGS.bufferMiB;
  s.uploadKiB = Number.isFinite(s.uploadKiB) ? Math.min(1_000_000, Math.max(0, Math.round(s.uploadKiB))) : 0;
  return s;
}

interface Progress {
  positionSec: number;
  durationSec: number;
  updatedAt: number;
}

interface Data {
  settings: Settings;
  favorites: { movie: Movie; addedAt: number }[];
  history: HistoryItem[];
  /** movieId -> item ("movie", "s1e3", "d5400") -> position */
  progress: Record<string, Record<string, Progress>>;
  /** movieId -> intro the viewer marked by hand (seconds) */
  introMarks: Record<string, [number, number]>;
  /** movieId -> voice-over picked last time */
  voices: Record<string, string>;
  /** movieId -> its release: a magnet, or "torrent:<file>" for a .torrent kept in the data folder */
  sources: Record<string, string>;
  /** movieId -> file index -> [season, episode] the viewer confirmed */
  episodes: Record<string, Record<string, [number, number]>>;
}

const file = () => path.join(app.getPath("userData"), "library.json");

let data: Data | null = null;
let saveTimer: NodeJS.Timeout | null = null;
const listeners = new Set<() => void>();

function load(): Data {
  if (data) return data;
  let raw: Partial<Data> = {};
  try {
    raw = JSON.parse(fs.readFileSync(file(), "utf8"));
  } catch {
    // first start, or a damaged file: start clean rather than refuse to open
  }
  data = {
    settings: known(raw.settings),
    favorites: raw.favorites ?? [],
    history: raw.history ?? [],
    progress: raw.progress ?? {},
    introMarks: raw.introMarks ?? {},
    voices: raw.voices ?? {},
    sources: raw.sources ?? {},
    episodes: raw.episodes ?? {},
  };
  return data;
}

/** Writes are batched; the file is replaced atomically so a crash never leaves half a file. */
function save() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 400);
}

export function flush() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  if (!data) return;
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = file() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file());
}

function changed() {
  save();
  listeners.forEach(l => l());
}

export function onChange(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// ---- settings ----------------------------------------------------------------------------------

export const settings = () => load().settings;

export function setSettings(patch: Partial<Settings>): Settings {
  const d = load();
  d.settings = known({ ...d.settings, ...patch });
  changed();
  return d.settings;
}

export const introMark = (movieId: number) => load().introMarks[movieId] ?? null;

export function setIntroMark(movieId: number, mark: [number, number] | null) {
  const d = load();
  if (mark) d.introMarks[movieId] = mark;
  else delete d.introMarks[movieId];
  save();
}

export const voice = (movieId: number) => load().voices[movieId] ?? null;

export function setVoice(movieId: number, name: string) {
  load().voices[movieId] = name;
  save();
}

// ---- favorites & history -------------------------------------------------------------------------

export const favorites = () => [...load().favorites].sort((a, b) => b.addedAt - a.addedAt).map(f => f.movie);
export const isFavorite = (id: number) => load().favorites.some(f => f.movie.id == id);

export function toggleFavorite(movie: Movie): boolean {
  const d = load();
  const was = isFavorite(movie.id);
  d.favorites = was ? d.favorites.filter(f => f.movie.id != movie.id) : [...d.favorites, { movie, addedAt: Date.now() }];
  changed();
  return !was;
}

export function history(): HistoryItem[] {
  return [...load().history].sort((a, b) => b.watchedAt - a.watchedAt);
}

export function markOpened(movie: Movie) {
  const d = load();
  const old = d.history.find(h => h.movie.id == movie.id);
  d.history = [
    { movie, watchedAt: Date.now(), positionSec: old?.positionSec ?? 0, durationSec: old?.durationSec ?? 0, lastSeason: old?.lastSeason, lastEpisode: old?.lastEpisode },
    ...d.history.filter(h => h.movie.id != movie.id),
  ].slice(0, 300);
  changed();
}

export function removeHistory(id: number) {
  const d = load();
  d.history = d.history.filter(h => h.movie.id != id);
  delete d.progress[id];
  changed();
}

export function clearHistory() {
  const d = load();
  d.history = [];
  d.progress = {};
  changed();
}

export function saveProgress(movieId: number, item: string, positionMs: number, durationMs: number, season?: number | null, episode?: number | null) {
  const d = load();
  const positionSec = Math.round(positionMs / 1000);
  const durationSec = Math.round(durationMs / 1000);
  (d.progress[movieId] ??= {})[item] = { positionSec, durationSec, updatedAt: Date.now() };
  const h = d.history.find(x => x.movie.id == movieId);
  if (h) {
    h.positionSec = positionSec;
    h.durationSec = durationSec;
    h.watchedAt = Date.now();
    if (season != null) h.lastSeason = season;
    if (episode != null) h.lastEpisode = episode;
  }
  changed();
}

/** Saved position in seconds; a video watched to the very end starts over. */
export function position(movieId: number, item: string): number | null {
  const p = load().progress[movieId]?.[item];
  if (!p) return null;
  if (p.durationSec > 0 && p.positionSec > p.durationSec - 60) return null;
  return p.positionSec;
}

/** The episode watched last and whether it was watched to the end, or null before the first one. */
export function lastWatched(movieId: number): { season: number; episode: number; finished: boolean } | null {
  const h = load().history.find(x => x.movie.id == movieId);
  if (h?.lastSeason == null || h.lastEpisode == null) return null;
  return { season: h.lastSeason, episode: h.lastEpisode, finished: h.durationSec > 0 && h.positionSec > h.durationSec - 60 };
}

export function lastEpisode(movieId: number): [number, number] | null {
  const h = load().history.find(x => x.movie.id == movieId);
  return h?.lastSeason != null && h.lastEpisode != null ? [h.lastSeason, h.lastEpisode] : null;
}

// ---- releases ----------------------------------------------------------------------------------------

const torrentsDir = () => path.join(app.getPath("userData"), "torrents");

export const torrentSource = (movieId: number) => load().sources[movieId] ?? null;

/** The .torrent a "torrent:<file>" source names, inside the data folder only. */
export function torrentFilePath(source: string): string | null {
  if (!source.startsWith("torrent:")) return null;
  const name = path.basename(source.slice("torrent:".length));
  return name.endsWith(".torrent") ? path.join(torrentsDir(), name) : null;
}

/** A new release for the title; its episode numbers start over. The same one keeps them. */
export function attachSource(movieId: number, source: string) {
  const d = load();
  if (!validMagnet(source) && !torrentFilePath(source)) throw new Error("Проверьте magnet-ссылку и её хеш");
  if (d.sources[movieId] == source) return;
  const old = d.sources[movieId];
  d.sources[movieId] = source;
  delete d.episodes[movieId];
  changed();
  const oldFile = old ? torrentFilePath(old) : null;
  if (oldFile && oldFile != torrentFilePath(source)) fs.rm(oldFile, { force: true }, () => {});
}

const MAX_TORRENT = 16 * 1024 * 1024;

/** Copies a picked .torrent into the data folder (the original may be moved or deleted later). */
export function importTorrent(movieId: number, file: string): string {
  const stat = fs.statSync(file);
  if (stat.size > MAX_TORRENT) throw new Error("Файл .torrent превышает 16 МиБ");
  const bytes = fs.readFileSync(file);
  // a .torrent is a bencoded dictionary with the info inside
  if (bytes[0] != 0x64 || !bytes.includes(Buffer.from("4:info"))) throw new Error("Это не .torrent-файл");
  const name = `${movieId}-${createHash("sha1").update(bytes).digest("hex").slice(0, 16)}.torrent`;
  fs.mkdirSync(torrentsDir(), { recursive: true });
  const target = path.join(torrentsDir(), name);
  fs.writeFileSync(target + ".tmp", bytes);
  fs.renameSync(target + ".tmp", target);
  const source = `torrent:${name}`;
  attachSource(movieId, source);
  return source;
}

export function episodeMappings(movieId: number): EpisodeMapping[] {
  return Object.entries(load().episodes[movieId] ?? {}).map(([i, [season, episode]]) => ({ fileIndex: Number(i), season, episode }));
}

export function mapEpisode(movieId: number, fileIndex: number, season: number, episode: number) {
  const d = load();
  (d.episodes[movieId] ??= {})[fileIndex] = [season, episode];
  save();
}
