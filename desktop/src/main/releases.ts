import type { Movie } from "../shared/types";
import { isSeries } from "../shared/types";
import type { Release, ReleaseSearch } from "../shared/torrent";
import { infoHash, validMagnet } from "../shared/torrent";
import { fetchText, HttpError } from "./net";

/** Releases for a title from the public JacRed index, as the Android app asks for them. */
export function releaseQuery(movie: Movie): string {
  const original = movie.originalTitle?.trim() || movie.title;
  const q = new URLSearchParams({ Query: original, title: movie.title, title_original: original });
  if (movie.year) q.set("year", String(movie.year));
  q.set("is_serial", isSeries(movie.type) ? "2" : "1");
  return `https://jac.red/api/v2.0/indexers/all/results?${q}`;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(x => (typeof x == "string" ? x.trim() : "")).filter(Boolean) : []);

interface Row {
  Title?: unknown;
  MagnetUri?: unknown;
  Seeders?: unknown;
  languages?: unknown;
  info?: { quality?: unknown; voices?: unknown; sizeName?: unknown } | null;
}

/** Rows with seeds first, then Russian ones, then by seeds; one row per info hash. */
export function parseReleases(body: string): Release[] {
  const root = JSON.parse(body) as { Results?: unknown };
  if (!Array.isArray(root.Results)) throw new Error("no Results");
  const rows = (root.Results as Row[]).flatMap(row => {
    if (!row || typeof row != "object") return [];
    const title = typeof row.Title == "string" ? row.Title.trim() : "";
    const magnet = typeof row.MagnetUri == "string" ? row.MagnetUri : "";
    if (!title || !validMagnet(magnet)) return [];
    const info = row.info ?? null;
    const langs = strings(row.languages);
    const seeds = typeof row.Seeders == "number" && Number.isFinite(row.Seeders) ? Math.trunc(row.Seeders) : -1;
    const quality = typeof info?.quality == "number" && info.quality > 0 ? `${info.quality}p` : null;
    const voices = strings(info?.voices).join(", ") || null;
    const size = typeof info?.sizeName == "string" && info.sizeName.trim() ? info.sizeName.trim() : null;
    const description = [quality, voices, langs.join("/") || null, size, seeds >= 0 ? `Сиды ${seeds}` : null].filter(Boolean).join(" · ");
    return [{ title, magnet, description, seeds, russian: langs.some(l => /^(rus|ru)$/i.test(l)) }];
  });
  rows.sort((a, b) => Number(b.seeds > 0) - Number(a.seeds > 0) || Number(b.russian) - Number(a.russian) || b.seeds - a.seeds);
  // trackers list one release under different magnets (other trackers, names): keep the best-ranked row
  const seen = new Set<string>();
  return rows.filter(r => {
    const key = infoHash(r.magnet) ?? r.magnet;
    return !seen.has(key) && !!seen.add(key);
  });
}

export async function searchReleases(movie: Movie): Promise<ReleaseSearch> {
  try {
    return { rows: parseReleases(await fetchText(releaseQuery(movie), { Accept: "application/json" }, 30_000)), error: null };
  } catch (e) {
    return {
      rows: null,
      error: e instanceof HttpError && e.status == 429 ? "Слишком много запросов. Повторите поиск позже." : "JacRed не ответил или вернул некорректный список.",
    };
  }
}
