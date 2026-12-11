// Torrent files, episodes and subtitles: the same rules as the Android app (torrent/TorrentSession.kt,
// player/TorrentFiles.kt), shared by the main process and the window.

/** A file of the torrent the engine serves, with its local HTTP address. */
export interface TorrentFile {
  index: number;
  /** Path inside the torrent, with "/" between folders. */
  name: string;
  size: number;
  url: string;
}

/** What the engine reports about the running session, once a second. */
export interface TorrentState {
  /** The session the state belongs to ("" before any). */
  session: string;
  movieId: number;
  message: string;
  files: TorrentFile[];
  seeds: number;
  peers: number;
  /** Bytes per second. */
  down: number;
  up: number;
  /** Bytes the pieces take in the buffer. */
  used: number;
  error: string | null;
}

export const emptyState = (): TorrentState => ({ session: "", movieId: 0, message: "", files: [], seeds: 0, peers: 0, down: 0, up: 0, used: 0, error: null });

export const summary = (s: TorrentState) =>
  `${s.message} · Сиды ${s.seeds} · Пиры ${s.peers} · ↓ ${Math.round(s.down / 1024)} КиБ/с · ↑ ${Math.round(s.up / 1024)} КиБ/с`;

/** A release JacRed found for a title. */
export interface Release {
  title: string;
  magnet: string;
  /** Quality, voice-overs, languages, size and seeds, as far as the tracker tells them. */
  description: string;
  seeds: number;
  russian: boolean;
}

export type ReleaseSearch = { rows: Release[]; error: null } | { rows: null; error: string };

/** The season and episode a viewer (or the file name) gave a file. */
export interface EpisodeMapping {
  fileIndex: number;
  season: number;
  episode: number;
}

// ---- magnets -------------------------------------------------------------------------------------

const HASH = /^(?:urn:btih:(?:[0-9a-f]{40}|[a-z2-7]{32})|urn:btmh:1220[0-9a-f]{64})$/i;

function xtValues(text: string): string[] {
  if (!/^magnet:/i.test(text)) return [];
  const query = text.slice("magnet:".length).replace(/^\?/, "");
  return query.split("&").flatMap(part => {
    const eq = part.indexOf("=");
    if ((eq < 0 ? part : part.slice(0, eq)).toLowerCase() != "xt") return [];
    try {
      return [decodeURIComponent(eq < 0 ? "" : part.slice(eq + 1))];
    } catch {
      return [];
    }
  });
}

export const validMagnet = (text: string) => text.length <= 16384 && xtValues(text).some(v => HASH.test(v));

/** The info hash, lowercased: the same release listed with other trackers or names is one row. */
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** The info hash in hex, lowercased: the same release listed with other trackers, names or a
 *  base32 hash is one row. A v2 (btmh) magnet gives its multihash. */
export function infoHash(text: string): string | null {
  const urn = xtValues(text).find(v => HASH.test(v))?.toLowerCase();
  if (!urn) return null;
  const value = urn.slice("urn:btih:".length);
  if (urn.startsWith("urn:btmh:") || value.length == 40) return value;
  let bits = "";
  for (const c of value) bits += BASE32.indexOf(c).toString(2).padStart(5, "0");
  return bits.match(/.{4}/g)!.map(b => parseInt(b, 2).toString(16)).join("");
}

// ---- files ---------------------------------------------------------------------------------------

const VIDEO = new Set(["mkv", "mp4", "webm", "avi", "mov", "m4v", "ts", "m2ts", "mpeg", "mpg", "3gp"]);

export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const extension = (name: string) => {
  const base = baseName(name);
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
};
export const isVideo = (f: TorrentFile) => VIDEO.has(extension(f.name));

/** Subtitle formats the window can show (ASS/SSA lose their styling, the text stays). */
export type SubtitleFormat = "srt" | "vtt" | "ass";
export function subtitleFormat(f: TorrentFile): SubtitleFormat | null {
  const ext = extension(f.name);
  return ext == "srt" ? "srt" : ext == "vtt" ? "vtt" : ext == "ass" || ext == "ssa" ? "ass" : null;
}

// ---- episodes ------------------------------------------------------------------------------------

const SEASON_EPISODE = /(?:s(\d{1,3})[ ._-]*e(\d{1,4})|(?<!\d)(\d{1,2})x(\d{1,3})(?!\d))/i;
/** "[Group] Title - 05 [1080p].mkv", "Title - 12v2.mkv": episodes numbered within one season, as anime releases do. */
const DASH_EPISODE = /\s[-–]\s(\d{1,3})(?:v\d)?(?=\s*(?:[[(.]|[-–]\s|$))/;
const stem = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > name.lastIndexOf("/") ? name.slice(0, dot) : name;
};

/** "Title S2/", "Season 3/", "Season_01/", "Сезон 2/" in the folders above such a file. */
const FOLDER_SEASON = /(?:season|сезон)[ ._-]*(\d{1,2})(?!\d)|(?<![a-z0-9])s(\d{1,2})(?![0-9e])/giu;
/** "Show.E05.mkv", "Episode 5", "Серия 5", "5 серия". */
const NAMED_EPISODE = /(?<![\p{L}\d])(?:e|ep|episode|серия|эпизод)[ ._-]*(\d{1,4})(?!\d)|(?<!\d)(\d{1,4})[ ._-]*(?:серия|эпизод)/iu;
/** "01. Пилот.mkv", "01 - Pilot.mkv", "001.mkv": the number the name starts with. */
const LEADING_EPISODE = /^(\d{1,3})(?=[ ._)\]-]|$)/;
/** "[Group] Title 05 [1080p].mkv", "Title 05.mkv": a number alone at the end of the name. */
const TRAILING_EPISODE = /(?<=[\s_])(\d{1,3})(?:v\d)?(?=\s*(?:[[(]|$))/;

/** The season named by the folders above a file, if any. */
export function seasonOfFolder(path: string): number | null {
  const folders = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const seasons = [...folders.matchAll(FOLDER_SEASON)];
  const last = seasons[seasons.length - 1];
  return last ? Number(last[1] ?? last[2]) : null;
}

/**
 * Season and episode from a path inside a torrent: the file name first, since a pack's folder
 * ("Show.S01E01-E08/") would give every file the same numbers; then the whole path. A name with only
 * an episode number ("Season_01/01. Пилот.mkv") takes its season from the folders, or season 1.
 */
export function episodeNumbers(path: string): [number, number] | null {
  const base = baseName(path);
  for (const text of [base, path]) {
    const hit = SEASON_EPISODE.exec(text);
    if (!hit) continue;
    const numbers = hit.slice(1).filter(x => x != null).map(Number);
    return [numbers[0], numbers[1]];
  }
  const name = stem(base);
  const hit = DASH_EPISODE.exec(base) ?? NAMED_EPISODE.exec(name) ?? LEADING_EPISODE.exec(name) ?? TRAILING_EPISODE.exec(name);
  const episode = hit ? Number(hit[1] ?? hit[2]) : 0;
  if (!(episode > 0)) return null;
  return [seasonOfFolder(path) ?? 1, episode];
}

export interface Stream {
  file: TorrentFile;
  subtitles: TorrentFile[];
}

export interface Episode {
  season: number;
  number: number;
  file: TorrentFile;
}

export interface Season {
  number: number;
  episodes: Episode[];
}

/** The video and the subtitles that belong to it: all of them for a single video, else by name or episode. */
export function streamFor(file: TorrentFile, files: TorrentFile[]): Stream {
  const own = stem(baseName(file.name)).toLowerCase();
  const videos = files.filter(isVideo);
  const numbers = episodeNumbers(file.name);
  const subtitles = files.filter(sub => {
    if (subtitleFormat(sub) == null) return false;
    if (videos.length == 1 || baseName(sub.name).toLowerCase().startsWith(own + ".")) return true;
    const other = episodeNumbers(sub.name);
    return numbers != null && other != null && numbers[0] == other[0] && numbers[1] == other[1];
  });
  return { file, subtitles };
}

export function numbersOf(f: TorrentFile, mappings: EpisodeMapping[]): [number, number] | null {
  const m = mappings.find(x => x.fileIndex == f.index);
  return m ? [m.season, m.episode] : episodeNumbers(f.name);
}

/** Samples and trailers are left out of a show's numbering. */
const EXTRA = /(?<![\p{L}])(?:sample|trailer|трейлер)(?![\p{L}])/iu;

/** Names compared as people read them: "2. …" before "10. …". */
export const naturalCompare = new Intl.Collator("ru", { numeric: true, sensitivity: "base" }).compare;

/**
 * Seasons in order, each episode once: the numbers the viewer gave a file, else those in its name;
 * in a show, videos without any ("Pilot.mkv") follow in name order within their folder's season, so
 * every episode can be picked. Of two files with the same numbers the larger one plays (a sample is
 * not the episode). A film has episodes only when two or more of its videos are numbered.
 */
export function episodeList(files: TorrentFile[], mappings: EpisodeMapping[], series = true): Season[] {
  const videos = files.filter(isVideo);
  const known: Episode[] = [];
  for (const f of videos) {
    const n = numbersOf(f, mappings);
    if (n) known.push({ season: n[0], number: n[1], file: f });
  }
  if (!series && known.length < 2) return [];
  const last = new Map<number, number>();
  for (const e of known) last.set(e.season, Math.max(last.get(e.season) ?? 0, e.number));
  const rest = series ? videos.filter(f => !known.some(e => e.file == f) && !EXTRA.test(f.name)).sort((a, b) => naturalCompare(a.name, b.name)) : [];
  for (const f of rest) {
    const season = seasonOfFolder(f.name) ?? 1;
    const number = (last.get(season) ?? 0) + 1;
    last.set(season, number);
    known.push({ season, number, file: f });
  }
  const bySeason = new Map<number, Episode[]>();
  for (const e of known) bySeason.set(e.season, [...(bySeason.get(e.season) ?? []), e]);
  return [...bySeason.entries()].sort((a, b) => a[0] - b[0]).map(([number, eps]) => {
    const seen = new Set<number>();
    const episodes = eps.sort((a, b) => a.number - b.number || b.file.size - a.file.size).filter(e => !seen.has(e.number) && !!seen.add(e.number));
    return { number, episodes };
  });
}

/** Where a show starts: the episode watched last (the next one once it was watched to the end), else
 *  the first episode of the first season. */
export function startEpisode(seasons: Season[], last: { season: number; episode: number; finished: boolean } | null): Episode | null {
  const all = seasons.flatMap(s => s.episodes);
  const at = last ? all.findIndex(e => e.season == last.season && e.number == last.episode) : -1;
  if (at >= 0) return last!.finished ? all[at + 1] ?? all[at] : all[at];
  return all.find(e => e.season >= 1) ?? all[0] ?? null;
}

/** A file's place in the show as the player numbers it. */
export function placeOf(seasons: Season[], file: TorrentFile): [number, number] | null {
  for (const s of seasons) {
    const e = s.episodes.find(x => x.file.index == file.index);
    if (e) return [s.number, e.number];
  }
  return null;
}

/** Where the position is saved: an episode by its numbers, a lone video as the film, else by file name. */
export function progressKey(file: TorrentFile, numbers: [number, number] | null, files: TorrentFile[]): string {
  if (numbers) return `s${numbers[0]}e${numbers[1]}`;
  return files.filter(isVideo).length == 1 ? "movie" : `file:${file.name}`;
}

/** The next episode after [season]/[episode]: in the same season, then the first of the next one. */
export function nextEpisode(seasons: Season[], season: number | null, episode: number | null): Episode | null {
  if (season == null || episode == null) return null;
  const current = seasons.find(s => s.number == season);
  const i = current?.episodes.findIndex(e => e.number == episode) ?? -1;
  if (current && i >= 0 && i + 1 < current.episodes.length) return current.episodes[i + 1];
  return seasons.find(s => s.number > season)?.episodes[0] ?? null;
}

/** "Movie.Rus.Forced.srt" next to "Movie.mkv" -> "Rus.Forced"; "Subs/English/1.srt" -> "Subs/English/1". */
export function subtitleLabel(sub: TorrentFile, video: TorrentFile): string {
  const own = stem(baseName(video.name));
  const name = stem(baseName(sub.name));
  if (name.toLowerCase().startsWith(own.toLowerCase() + ".") && name.length > own.length + 1) return name.slice(own.length + 1);
  const folder = sub.name.slice(0, Math.max(0, sub.name.lastIndexOf("/")));
  const videoFolder = video.name.slice(0, Math.max(0, video.name.lastIndexOf("/")));
  const extra = folder.startsWith(videoFolder) ? folder.slice(videoFolder.length).replace(/^\/+/, "") : folder;
  return extra ? `${extra}/${name}` : name;
}

// ---- subtitles -----------------------------------------------------------------------------------

const vttTime = (h: number, m: number, s: number, ms: number) =>
  `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;

/** SRT -> WebVTT: the cues stay, commas in times become dots. */
export function srtToVtt(text: string): string {
  const time = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/g;
  const body = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n")
    .map(line => line.includes("-->")
      ? line.replace(time, (_m, h, m, s, ms) => vttTime(+h, +m, +s, +String(ms).padEnd(3, "0")))
      // "{\an8}" positioning tags of some SRT files are not WebVTT
      : line.replace(/\{\\[^}]*\}/g, ""))
    .join("\n");
  return "WEBVTT\n\n" + body.replace(/^\s+/, "");
}

/** ASS/SSA -> WebVTT: dialogue lines with their times, override tags dropped, \N as line breaks. */
export function assToVtt(text: string): string {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let format: string[] | null = null;
  let inEvents = false;
  const cues: { start: number; end: number; text: string }[] = [];
  const time = (t: string) => {
    const m = /(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?/.exec(t.trim());
    // ASS counts hundredths: "0:00:01.50" is 1.5 s
    return m ? ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +(m[4] ?? "0").padEnd(3, "0").slice(0, 3) : NaN;
  };
  for (const line of lines) {
    const section = /^\s*\[(.+)\]\s*$/.exec(line);
    if (section) {
      inEvents = section[1].toLowerCase() == "events";
      continue;
    }
    if (!inEvents) continue;
    if (/^format\s*:/i.test(line)) format = line.slice(line.indexOf(":") + 1).split(",").map(x => x.trim().toLowerCase());
    else if (/^dialogue\s*:/i.test(line) && format) {
      const fields = line.slice(line.indexOf(":") + 1).split(",");
      const at = (name: string) => format!.indexOf(name);
      const textAt = at("text");
      if (textAt < 0 || fields.length < format.length) continue;
      const start = time(fields[at("start")] ?? "");
      const end = time(fields[at("end")] ?? "");
      const body = fields.slice(textAt).join(",")
        .replace(/\{[^}]*\}/g, "")
        .replace(/\\[Nn]/g, "\n")
        .replace(/\\h/g, " ")
        .trim();
      if (!body || !isFinite(start) || !isFinite(end) || end <= start) continue;
      cues.push({ start, end, text: body });
    }
  }
  const stamp = (ms: number) => vttTime(Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60, ms % 1000);
  const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return "WEBVTT\n\n" + cues.sort((a, b) => a.start - b.start).map(c => `${stamp(c.start)} --> ${stamp(c.end)}\n${escape(c.text)}`).join("\n\n") + "\n";
}

export function toVtt(text: string, format: SubtitleFormat): string {
  if (format == "srt") return srtToVtt(text);
  if (format == "ass") return assToVtt(text);
  return text.replace(/^\uFEFF/, "");
}
