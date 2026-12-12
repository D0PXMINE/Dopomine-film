// Types shared by the main process (data, torrents) and the window (UI).
import type { MediaInfo } from "./media";
import type { EpisodeMapping, ReleaseSearch, TorrentState } from "./torrent";

export type ContentType = "FILM" | "SERIES" | "MINI" | "SHOW";

export const isSeries = (t: ContentType) => t != "FILM";

/** A title from the catalog. `id` is the Kinopoisk film ID, which is also what the player needs. */
export interface Movie {
  id: number;
  title: string;
  originalTitle?: string | null;
  year?: number | null;
  endYear?: number | null;
  type: ContentType;
  animated: boolean;
  genres: string[];
  countries: string[];
  ratingKp?: number | null;
  votesKp: number;
  ratingImdb?: number | null;
  votesImdb: number;
  duration?: number | null;
  imdbId?: string | null;
  seasons?: number | null;
  episodes?: number | null;
  wiki?: string | null;
  /** MyAnimeList ID (anime only): lets the anime players find the exact release. */
  malId?: number | null;
}

export const ANIME = "Аниме";
export const isAnime = (m: Movie) => m.malId != null || m.genres.includes(ANIME);
export const posterUrl = (id: number) => `https://st.kp.yandex.net/images/film_iphone/iphone360_${id}.jpg`;
export const posterLargeUrl = (id: number) => `https://st.kp.yandex.net/images/film_big/${id}.jpg`;

export function stubMovie(id: number, title = `Кинопоиск #${id}`): Movie {
  return { id, title, type: "FILM", animated: false, genres: [], countries: [], votesKp: 0, votesImdb: 0 };
}

export interface MovieDetails {
  movie: Movie;
  description?: string | null;
  /** Where the description comes from: "Википедии", "Shikimori" (shown as "по материалам …"). */
  descriptionSource?: string | null;
  directors: string[];
  cast: string[];
}

export interface Page {
  items: Movie[];
  page: number;
  hasMore: boolean;
}

export type Kind = "FILMS" | "SERIES" | "ANIME" | "MINI" | "SHOWS" | "ALL";

/**
 * What search keeps: films, shows (TV shows too) or anime. An anime film is both a film and
 * anime, as in the catalog's tabs.
 */
export type SearchKind = "ALL" | "FILMS" | "SERIES" | "ANIME";
export const SEARCH_KINDS: { value: SearchKind; label: string }[] = [
  { value: "ALL", label: "Все" },
  { value: "FILMS", label: "Фильмы" },
  { value: "SERIES", label: "Сериалы" },
  { value: "ANIME", label: "Аниме" },
];

export function matchesKind(m: Movie, kind: SearchKind): boolean {
  return kind == "ALL" || (kind == "FILMS" ? !isSeries(m.type) : kind == "SERIES" ? isSeries(m.type) : isAnime(m));
}
export type Sort = "TREND" | "POPULAR" | "RATING" | "NEW";

export interface CatalogQuery {
  kind: Kind;
  sort: Sort;
  genre?: string | null;
  animated?: boolean | null;
  country?: string | null;
  yearFrom?: number | null;
  yearTo?: number | null;
  minRating?: number | null;
  minVotes?: number;
}

export interface Section {
  key: string;
  title: string;
  query: CatalogQuery;
}

// ---- intro skipping ----------------------------------------------------------------------------

export type SegmentKind = "INTRO" | "RECAP" | "CREDITS";

/** A part of a video worth skipping. `endMs` null means "until the end". */
export interface Segment {
  kind: SegmentKind;
  startMs: number;
  endMs: number | null;
  source: string;
}

/** What an anime is looked up by when the catalog has no MyAnimeList ID for it. */
export interface AnimeTitle {
  title: string;
  original?: string | null;
  year?: number | null;
  series: boolean;
}

/** What is playing, in the terms the intro databases use. */
export interface SkipRequest {
  imdbId?: string | null;
  /** MyAnimeList ID of exactly this season (AniLiberty publishes one per release). */
  malId?: number | null;
  season?: number | null;
  episode?: number | null;
  durationMs: number;
  /** A show: its episode may be unknown (a stream caught from a player page). Default: season given. */
  series?: boolean;
  /** MyAnimeList ID of the show's first season (or of the film), for anime. */
  baseMalId?: number | null;
  /** What to look the anime up by when no MyAnimeList ID is known. */
  anime?: AnimeTitle | null;
  /** The season counted from 0, and the source's episode counts per season (when it numbers them 1, 2, 3…). */
  seasonIndex?: number;
  seasonSizes?: number[];
}

// ---- library & settings ------------------------------------------------------------------------

export interface HistoryItem {
  movie: Movie;
  watchedAt: number;
  positionSec: number;
  durationSec: number;
  lastSeason?: number | null;
  lastEpisode?: number | null;
}

export type ThemeMode = "system" | "light" | "dark";

export interface Settings {
  theme: ThemeMode;
  animations: boolean;
  autoResume: boolean;
  autoNext: boolean;
  /** Skip intros and recaps on their own, and go to the next episode at the credits. */
  autoSkip: boolean;
  volume: number;
  muted: boolean;
  catalogCheckedAt: number;
  /** The most the torrent's pieces take on disk while watching. */
  bufferMiB: number;
  /** Upload limit for the pieces in the buffer; 0 is no limit. */
  uploadKiB: number;
  /** Open every video in the external player instead of the app's own. */
  externalPlayer: boolean;
  /** The external player program; empty: the first of VLC, mpv… found on the computer. */
  playerPath: string;
}

export const BUFFER_SIZES = [128, 256, 512, 1024, 2048];

export interface CatalogInfo {
  version: string | null;
  count: number;
}

export type UpdateResult = { kind: "upToDate" } | { kind: "staged"; version: string } | { kind: "failed"; message: string };

/** The API the preload script gives the window (`window.dpm`). */
export interface DpmApi {
  catalog: {
    page(query: CatalogQuery, page: number, size?: number): Promise<Page>;
    section(key: string, size?: number): Promise<Movie[]>;
    sections(mode: "films" | "series" | "anime"): Promise<Section[]>;
    search(text: string, page: number, kind?: SearchKind): Promise<Page>;
    searchOnline(text: string, exclude: number[], kind?: SearchKind): Promise<Movie[]>;
    movie(id: number): Promise<Movie>;
    details(id: number): Promise<MovieDetails>;
    similar(movie: Movie): Promise<Movie[]>;
    info(): Promise<CatalogInfo>;
    checkUpdate(): Promise<UpdateResult>;
  };
  library: {
    favorites(): Promise<Movie[]>;
    isFavorite(id: number): Promise<boolean>;
    toggleFavorite(movie: Movie): Promise<boolean>;
    history(): Promise<HistoryItem[]>;
    removeHistory(id: number): Promise<void>;
    clearHistory(): Promise<void>;
    markOpened(movie: Movie): Promise<void>;
    saveProgress(movieId: number, item: string, positionMs: number, durationMs: number, season?: number | null, episode?: number | null): Promise<void>;
    position(movieId: number, item: string): Promise<number | null>;
    lastEpisode(movieId: number): Promise<[number, number] | null>;
    lastWatched(movieId: number): Promise<{ season: number; episode: number; finished: boolean } | null>;
    /** The voice-over picked last time for a title. */
    voice(movieId: number): Promise<string | null>;
    setVoice(movieId: number, name: string): Promise<void>;
    onChange(listener: () => void): () => void;
  };
  settings: {
    get(): Promise<Settings>;
    set(patch: Partial<Settings>): Promise<Settings>;
    introMark(movieId: number): Promise<[number, number] | null>;
    setIntroMark(movieId: number, mark: [number, number] | null): Promise<void>;
    onChange(listener: (s: Settings) => void): () => void;
  };
  torrent: {
    /** Releases JacRed lists for the title, best first. */
    releases(movie: Movie): Promise<ReleaseSearch>;
    /** The title's saved release: a magnet, or "torrent:<file>". */
    source(movieId: number): Promise<string | null>;
    /** Saves a magnet as the title's release (a different one forgets the episode numbers). */
    attach(movieId: number, magnet: string): Promise<void>;
    /** Asks for a .torrent file and saves it as the title's release; null when none was picked. */
    attachFile(movieId: number): Promise<string | null>;
    mappings(movieId: number): Promise<EpisodeMapping[]>;
    mapEpisode(movieId: number, fileIndex: number, season: number, episode: number): Promise<void>;
    /** Starts a session for the saved release; returns its key. */
    start(movieId: number): Promise<string>;
    stop(key: string): Promise<void>;
    state(): Promise<TorrentState>;
    onState(listener: (state: TorrentState) => void): () => void;
    /** A subtitle file of the running session, as text. */
    text(url: string): Promise<string>;
    /** Opens the video in the external player and keeps the session for it; returns the player's name. */
    openExternal(key: string, url: string, title: string): Promise<string>;
    /** The external player that would open: the chosen program or the one found. */
    externalPlayer(): Promise<string | null>;
    /** Asks for the external player program; null when none was picked. */
    pickPlayer(): Promise<string | null>;
  };
  player: {
    segments(request: SkipRequest): Promise<Segment[]>;
    /** The streams of a file of the running session as ffmpeg reads them; null without ffmpeg. */
    probe(url: string): Promise<MediaInfo | null>;
    /** Where ffmpeg's streams are served: http://127.0.0.1:<port>/<token>/ */
    mediaBase(): Promise<string>;
  };
  app: {
    version(): Promise<string>;
    openExternal(url: string): Promise<void>;
    setFullScreen(on: boolean): Promise<void>;
    isFullScreen(): Promise<boolean>;
    onFullScreen(listener: (on: boolean) => void): () => void;
    onOpenMovie(listener: (id: number) => void): () => void;
  };
}
