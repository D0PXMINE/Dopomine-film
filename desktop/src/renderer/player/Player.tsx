import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Movie, Segment } from "../../shared/types";
import { isSeries } from "../../shared/types";
import type { EpisodeMapping, Season, Stream, TorrentFile, TorrentState } from "../../shared/torrent";
import { baseName, episodeList, isVideo, nextEpisode as nextOf, placeOf, progressKey, startEpisode, streamFor, summary } from "../../shared/torrent";
import { inSegment, merge, SEGMENT_TITLE, SKIP_LABEL, segmentEnd, skipRequest } from "../../shared/segments";
import { Halftone } from "../halftone/Halftone";
import { api } from "../lib/api";
import { clock, speed } from "../lib/format";
import { closePlayer, setSetting, useSettings } from "../lib/state";
import { toast } from "../lib/toast";
import { Icon, IconName } from "../components/icons";
import { Spinner } from "../components/primitives";
import { SourceDialog } from "../components/SourceDialog";
import { Engine, Missing, OFF, Track } from "./engine";
import { FilePicker } from "./FilePicker";

/**
 * The player: the title's saved release runs in the torrent engine (main process), its file plays
 * from the engine's local address. As in the Android app: pick a release, then a file (and its
 * episode numbers), watch with voice-overs, subtitles from the torrent, intro skipping, positions
 * and the next episode; or hand the address to an external player.
 */
type Phase = "connecting" | "source" | "files" | "playing" | "external" | "error";
type Panel = null | "episodes" | "voice" | "subs" | "speed" | "skip";

interface Item {
  stream: Stream;
  /** Where the position is saved: "movie", "s1e3" or "file:<name>". */
  key: string;
  season: number | null;
  episode: number | null;
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const NEXT_COUNTDOWN = 5;
const STOPPED = "Просмотр остановлен";
const errorText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

export default function Player({ movie }: { movie: Movie }) {
  const settings = useSettings();
  const root = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const engine = useRef<Engine | null>(null);

  const [phase, setPhase] = useState<Phase>("connecting");
  const [torrent, setTorrent] = useState<TorrentState | null>(null);
  const [error, setError] = useState<{ message: string; unsupported: boolean } | null>(null);
  const [files, setFiles] = useState<TorrentFile[]>([]);
  const [mappings, setMappings] = useState<EpisodeMapping[]>([]);
  const [last, setLast] = useState<[number, number] | null>(null);
  const [item, setItem] = useState<Item | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [showFiles, setShowFiles] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [externalName, setExternalName] = useState<string | null>(null);
  const [missing, setMissing] = useState<Missing>(null);
  const [, setTick] = useState(0);
  const rerender = useCallback(() => setTick(t => t + 1), []);
  const [controls, setControls] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [resumedAt, setResumedAt] = useState<number | null>(null);

  // intro skipping
  const [segments, setSegments] = useState<Segment[]>([]);
  const [active, setActive] = useState<Segment | null>(null);
  const [skipped, setSkipped] = useState<Segment | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [introMark, setIntroMark] = useState<[number, number] | null>(null);
  const [markStart, setMarkStart] = useState<number | null>(null);
  const done = useRef(new Set<Segment>());
  const countdownTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const segmentsFor = useRef<string | null>(null);

  /** The running session; "" once it ended. */
  const session = useRef("");
  /** Starts of the player are numbered: an answer for an older one is dropped. */
  const generation = useRef(0);
  /** Positions saved by the 1.x player under the video's duration ("d5400"), looked up once. */
  const legacyResume = useRef(false);
  const missingChecked = useRef(false);

  const ctx = useRef({ item, files, mappings, phase, panel, settings, introMark, segments });
  ctx.current = { item, files, mappings, phase, panel, settings, introMark, segments };
  const autoSkip = settings?.autoSkip ?? false;

  const video = () => videoRef.current!;
  const series = isSeries(movie.type);
  const seasons: Season[] = useMemo(() => episodeList(files, mappings, series), [files, mappings, series]);
  const seasonsRef = useRef(seasons);
  seasonsRef.current = seasons;
  const videos = useMemo(() => files.filter(isVideo), [files]);

  // ---- progress ------------------------------------------------------------------------------

  const saveProgress = useCallback(() => {
    const it = ctx.current.item;
    const v = videoRef.current;
    if (!it || !v || ctx.current.phase != "playing" || !isFinite(v.duration) || v.currentTime <= 0) return;
    void api.library.saveProgress(movie.id, it.key, v.currentTime * 1000, v.duration * 1000, it.season, it.episode);
  }, [movie.id]);

  // ---- segments ----------------------------------------------------------------------------------

  const cancelCountdown = useCallback(() => {
    if (countdownTimer.current) clearInterval(countdownTimer.current);
    countdownTimer.current = null;
    setCountdown(null);
  }, []);

  const resetSegments = useCallback(() => {
    done.current.clear();
    segmentsFor.current = null;
    setSegments([]);
    setActive(null);
    setSkipped(null);
    cancelCountdown();
  }, [cancelCountdown]);

  // ---- the session ---------------------------------------------------------------------------------

  const stopSession = useCallback(() => {
    if (session.current) void api.torrent.stop(session.current);
    session.current = "";
  }, []);

  const begin = useCallback(async () => {
    const gen = ++generation.current;
    saveProgress();
    stopSession();
    engine.current?.destroy();
    resetSegments();
    setItem(null);
    setFiles([]);
    setTorrent(null);
    setError(null);
    setPanel(null);
    setShowFiles(false);
    setMissing(null);
    setExternalName(null);
    setPhase("connecting");
    const source = await api.torrent.source(movie.id);
    if (gen != generation.current) return;
    if (!source) {
      setPhase("source");
      setShowSource(true);
      return;
    }
    const [maps, lastEp] = await Promise.all([api.torrent.mappings(movie.id), api.library.lastEpisode(movie.id)]);
    if (gen != generation.current) return;
    setMappings(maps);
    setLast(lastEp);
    try {
      const key = await api.torrent.start(movie.id);
      if (gen != generation.current) {
        void api.torrent.stop(key);
        return;
      }
      session.current = key;
    } catch (e) {
      setError({ message: errorText(e), unsupported: false });
      setPhase("error");
    }
  }, [movie.id, resetSegments, saveProgress, stopSession]);

  const openExternal = useCallback(async (): Promise<boolean> => {
    const it = ctx.current.item;
    if (!it || !session.current) return false;
    saveProgress();
    try {
      const title = [movie.title, it.season != null && it.episode != null ? `${it.season} сезон, ${it.episode} серия` : null].filter(Boolean).join(" · ");
      const name = await api.torrent.openExternal(session.current, it.stream.file.url, title);
      engine.current?.destroy();
      setExternalName(name);
      setPhase("external");
      setPanel(null);
      return true;
    } catch (e) {
      toast.error("Внешний плеер не открылся", errorText(e));
      return false;
    }
  }, [movie.title, saveProgress]);

  /** [remember]: the numbers were given by the viewer for this file, and are kept for the release. */
  const selectFile = useCallback(async (file: TorrentFile, numbers: [number, number] | null, remember = true) => {
    setShowFiles(false);
    saveProgress();
    const all = ctx.current.files;
    let maps = ctx.current.mappings;
    if (numbers && remember) {
      void api.torrent.mapEpisode(movie.id, file.index, numbers[0], numbers[1]);
      maps = [...maps.filter(m => m.fileIndex != file.index), { fileIndex: file.index, season: numbers[0], episode: numbers[1] }];
      setMappings(maps);
    }
    const stream = streamFor(file, all);
    const next: Item = { stream, key: progressKey(file, numbers, all), season: numbers?.[0] ?? null, episode: numbers?.[1] ?? null };
    ctx.current.item = next;
    setItem(next);
    resetSegments();
    setPanel(null);
    setMissing(null);
    missingChecked.current = false;
    const s = ctx.current.settings;
    const saved = s?.autoResume ? await api.library.position(movie.id, next.key) : null;
    legacyResume.current = !!s?.autoResume && saved == null;
    const start = saved != null && saved > 30 ? saved : 0;
    setResumedAt(start > 0 ? start : null);
    void api.library.markOpened(movie);
    if (s?.externalPlayer && (await openExternal())) return;
    setPhase("playing");
    ctx.current.phase = "playing";
    engine.current?.load(stream, start);
    setControls(true);
  }, [movie, openExternal, resetSegments, saveProgress]);

  const watchHere = useCallback(async () => {
    const it = ctx.current.item;
    if (!it) return;
    const saved = ctx.current.settings?.autoResume ? await api.library.position(movie.id, it.key) : null;
    setPhase("playing");
    ctx.current.phase = "playing";
    setExternalName(null);
    engine.current?.load(it.stream, saved ?? 0);
  }, [movie.id]);

  // the engine's state, once a second: files once the metadata came, errors, speeds
  useEffect(() => api.torrent.onState(state => {
    if (!state.session || state.session != session.current) return;
    setTorrent(state);
    if (state.error) {
      session.current = "";
      const phase = ctx.current.phase;
      if (phase == "error" && state.error == STOPPED) return;
      videoRef.current?.pause();
      setError({ message: phase == "external" && state.error == STOPPED ? "Внешний плеер больше не читает видео — просмотр остановлен" : state.error, unsupported: false });
      setPhase("error");
      return;
    }
    if (state.files.length > 0 && ctx.current.files.length == 0) {
      ctx.current.files = state.files;
      setFiles(state.files);
      const list = state.files.filter(isVideo);
      if (list.length == 0) {
        setError({ message: "В раздаче нет видеофайлов", unsupported: false });
        setPhase("error");
        stopSession();
      } else if (isSeries(movie.type)) {
        // a show starts where it was left, or at its first episode; the others are in «Серии»
        void (async () => {
          const start = startEpisode(episodeList(state.files, ctx.current.mappings), await api.library.lastWatched(movie.id));
          if (start) void selectFile(start.file, [start.season, start.number], false);
          else { setPhase("files"); setShowFiles(true); }
        })();
      } else if (list.length == 1) {
        void selectFile(list[0], null);
      } else {
        setPhase("files");
        setShowFiles(true);
      }
    }
  }), [movie.id, movie.type, selectFile, stopSession]);

  // ---- setup -------------------------------------------------------------------------------------

  useEffect(() => {
    const e = new Engine(video());
    engine.current = e;
    e.onChange = rerender;
    e.onError = err => {
      saveProgress();
      setError(err);
      setPhase("error");
    };
    void (async () => {
      e.preferredVoice = await api.library.voice(movie.id);
      setIntroMark(await api.settings.introMark(movie.id));
      await begin();
    })();
    const saver = setInterval(saveProgress, 5000);
    const onFs = () => setFullscreen(document.fullscreenElement != null);
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      generation.current++;
      saveProgress();
      clearInterval(saver);
      document.removeEventListener("fullscreenchange", onFs);
      e.destroy();
      // an external player keeps reading: the session ends once it stops (see torrent.ts)
      if (ctx.current.phase != "external") stopSession();
      if (document.fullscreenElement) void document.exitFullscreen();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- episodes --------------------------------------------------------------------------------

  const nextRef = useCallback(() => {
    const it = ctx.current.item;
    return it ? nextOf(seasonsRef.current, it.season, it.episode) : null;
  }, []);

  const nextEpisode = useCallback(() => {
    const n = nextRef();
    if (n) void selectFile(n.file, [n.season, n.number], false);
  }, [nextRef, selectFile]);

  // ---- intro skipping ----------------------------------------------------------------------------

  const loadSegments = useCallback(async (durationMs: number, season: number | null, episode: number | null) => {
    const mark = ctx.current.introMark;
    const own: Segment[] = mark ? [{ kind: "INTRO", startMs: mark[0] * 1000, endMs: mark[1] * 1000, source: "Ваша разметка" }] : [];
    const sizes = seasonsRef.current.map(s => ({ number: s.number, episodes: s.episodes.reduce((n, e) => Math.max(n, e.number), 0) }));
    const found = await api.player.segments(skipRequest(movie, sizes, durationMs, season, episode)).catch(() => []);
    setSegments(merge(durationMs, found, own));
  }, [movie]);

  const seekTo = useCallback((sec: number) => {
    if (videoRef.current) videoRef.current.currentTime = sec;
  }, []);

  /** Called with the position a few times a second: shows the skip button, or skips on its own. */
  const checkSegments = useCallback((posMs: number, durMs: number, playing: boolean, list: Segment[]) => {
    const seg = list.find(s => inSegment(s, posMs, durMs)) ?? null;
    if (seg?.kind != "CREDITS" && countdownTimer.current) cancelCountdown();
    if (!seg) {
      setActive(null);
      return;
    }
    if (seg.kind == "CREDITS") {
      // a film's credits lead nowhere; a show's lead to the next episode
      if (!nextRef()) {
        setActive(null);
        return;
      }
      setActive(seg);
      if (ctx.current.settings?.autoSkip && !done.current.has(seg) && !countdownTimer.current && playing) {
        let left = NEXT_COUNTDOWN;
        setCountdown(left);
        countdownTimer.current = setInterval(() => {
          if (videoRef.current?.paused) {
            cancelCountdown();
            return;
          }
          left--;
          setCountdown(left);
          if (left <= 0) {
            cancelCountdown();
            done.current.add(seg);
            nextEpisode();
          }
        }, 1000);
      }
      return;
    }
    if (ctx.current.settings?.autoSkip && !done.current.has(seg)) {
      done.current.add(seg);
      seekTo(segmentEnd(seg, durMs) / 1000);
      setActive(null);
      setSkipped(seg);
      return;
    }
    setActive(seg);
  }, [cancelCountdown, nextEpisode, nextRef, seekTo]);

  // duration known -> ask the databases (it tells their cuts apart)
  const v = videoRef.current;
  const durationMs = v && isFinite(v.duration) ? v.duration * 1000 : 0;
  useEffect(() => {
    if (phase != "playing" || !item || durationMs <= 0) return;
    const key = `${item.stream.file.url}:${introMark?.join(",")}`;
    if (segmentsFor.current == key) return;
    segmentsFor.current = key;
    void loadSegments(durationMs, item.season, item.episode);
  }, [phase, item, durationMs, loadSegments, introMark]);

  const skipActive = useCallback(() => {
    const seg = active;
    if (!seg) return;
    done.current.add(seg);
    setActive(null);
    if (seg.kind == "CREDITS" && nextRef()) {
      cancelCountdown();
      nextEpisode();
    } else {
      seekTo(segmentEnd(seg, (videoRef.current?.duration ?? 0) * 1000) / 1000);
    }
  }, [active, cancelCountdown, nextEpisode, nextRef, seekTo]);

  const currentPos = () => videoRef.current?.currentTime ?? 0;

  const markIntro = () => {
    const pos = Math.floor(currentPos());
    if (markStart == null || pos <= markStart + 3) {
      setMarkStart(pos);
      return;
    }
    const mark: [number, number] = [markStart, pos];
    setMarkStart(null);
    setIntroMark(mark);
    void api.settings.setIntroMark(movie.id, mark);
  };

  const clearMark = () => {
    setIntroMark(null);
    setMarkStart(null);
    void api.settings.setIntroMark(movie.id, null);
  };

  // ---- video events ------------------------------------------------------------------------------

  useEffect(() => {
    const el = video();
    const onTime = () => {
      rerender();
      if (!isFinite(el.duration) || el.duration <= 0) return;
      checkSegments(el.currentTime * 1000, el.duration * 1000, !el.paused, ctx.current.segments);
      // a position the 1.x player saved for a video of this length
      if (legacyResume.current) {
        legacyResume.current = false;
        const duration = Math.round(el.duration);
        void (async () => {
          for (let delta = -5; delta <= 5; delta++) {
            const saved = await api.library.position(movie.id, `d${duration + delta}`);
            if (saved && saved > 30 && saved < el.duration - 90 && el.currentTime < 15) {
              el.currentTime = saved;
              setResumedAt(saved);
              break;
            }
          }
        })();
      }
      // Chromium plays what it can of a file: no sound for AC3 or DTS, no picture for HEVC without a decoder
      if (!missingChecked.current && el.currentTime > 3 && !el.paused) {
        missingChecked.current = true;
        setMissing(engine.current?.missing() ?? null);
      }
    };
    const onEnded = () => {
      saveProgress();
      if (ctx.current.settings?.autoNext && nextRef()) nextEpisode();
      else setControls(true);
    };
    const events: [string, () => void][] = [["timeupdate", onTime], ["play", rerender], ["pause", rerender], ["waiting", rerender], ["playing", rerender], ["progress", rerender], ["volumechange", rerender], ["ratechange", rerender], ["ended", onEnded], ["loadedmetadata", rerender]];
    events.forEach(([n, f]) => el.addEventListener(n, f));
    return () => events.forEach(([n, f]) => el.removeEventListener(n, f));
  }, [checkSegments, movie.id, nextEpisode, nextRef, rerender, saveProgress]);

  // volume follows the setting
  useEffect(() => {
    const el = video();
    if (settings) {
      el.volume = settings.volume;
      el.muted = settings.muted;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- controls ----------------------------------------------------------------------------------

  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const poke = useCallback(() => {
    setControls(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused && !ctx.current.panel) setControls(false);
    }, 3000);
  }, []);

  const toggle = useCallback(() => {
    const el = videoRef.current;
    if (!el || ctx.current.phase != "playing") return;
    if (el.ended) el.currentTime = 0;
    if (el.paused) void el.play();
    else el.pause();
    poke();
  }, [poke]);

  const seekBy = useCallback((sec: number) => {
    const el = videoRef.current;
    if (!el || !isFinite(el.duration)) return;
    el.currentTime = Math.max(0, Math.min(el.duration - 1, el.currentTime + sec));
    poke();
  }, [poke]);

  const setVolume = useCallback((value: number, muted = false) => {
    const el = videoRef.current;
    if (!el) return;
    el.volume = Math.max(0, Math.min(1, value));
    el.muted = muted;
    void setSetting({ volume: el.volume, muted });
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen();
  }, []);

  const toggleAutoSkip = useCallback(() => void setSetting({ autoSkip: !ctx.current.settings?.autoSkip }), []);

  const close = useCallback(() => {
    saveProgress();
    closePlayer();
  }, [saveProgress]);

  const dialogOpen = showFiles || showSource;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (dialogOpen) return;
      if ((e.target as HTMLElement)?.tagName == "INPUT" && (e.target as HTMLInputElement).type == "text") return;
      const el = videoRef.current;
      switch (e.key) {
        case " ":
        case "k":
        case "л":
          e.preventDefault();
          toggle();
          break;
        case "ArrowLeft":
        case "j":
          e.preventDefault();
          seekBy(e.shiftKey ? -30 : -10);
          break;
        case "ArrowRight":
        case "l":
          e.preventDefault();
          seekBy(e.shiftKey ? 30 : 10);
          break;
        case "ArrowUp":
          e.preventDefault();
          if (el) setVolume(el.volume + 0.05);
          poke();
          break;
        case "ArrowDown":
          e.preventDefault();
          if (el) setVolume(el.volume - 0.05);
          poke();
          break;
        case "m":
        case "ь":
          if (el) setVolume(el.volume, !el.muted);
          break;
        case "f":
        case "а":
          toggleFullscreen();
          break;
        case "n":
        case "т":
          nextEpisode();
          break;
        case "s":
        case "ы":
          skipActive();
          break;
        case "Escape":
          if (ctx.current.panel) setPanel(null);
          else if (document.fullscreenElement) void document.exitFullscreen();
          else close();
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, dialogOpen, nextEpisode, poke, seekBy, setVolume, skipActive, toggle, toggleFullscreen]);

  useEffect(() => {
    if (!skipped) return;
    const t = setTimeout(() => setSkipped(s => (s == skipped ? null : s)), 6000);
    return () => clearTimeout(t);
  }, [skipped]);

  useEffect(() => {
    if (resumedAt == null) return;
    const t = setTimeout(() => setResumedAt(null), 7000);
    return () => clearTimeout(t);
  }, [resumedAt]);

  // ---- render --------------------------------------------------------------------------------------

  const e = engine.current;
  const audio: Track[] = phase == "playing" ? e?.audioTracks() ?? [] : [];
  const texts: Track[] = phase == "playing" ? e?.texts() ?? [] : [];
  const el = videoRef.current;
  const pos = el?.currentTime ?? 0;
  const dur = el && isFinite(el.duration) ? el.duration : 0;
  const playing = !!el && !el.paused && !el.ended;
  const buffering = phase == "playing" && !!el && el.readyState < 3 && !el.paused;
  const numbers = item?.season != null && item.episode != null ? `${item.season} сезон · ${item.episode} серия` : null;
  const subtitle = item ? [numbers, baseName(item.stream.file.name)].filter(Boolean).join(" · ") : torrent && !torrent.error ? torrent.message : " ";
  const hasNext = phase == "playing" && nextRef() != null;
  const showChrome = controls || !playing || panel != null || phase != "playing";
  const status = torrent && !torrent.error ? summary(torrent) : "Подключаемся к раздаче";

  return (
    <div ref={root} className={`player ${showChrome ? "" : "idle"}`} onMouseMove={poke} data-phase={phase}>
      <video ref={videoRef} className="player-video" playsInline onClick={toggle} onDoubleClick={toggleFullscreen} style={{ visibility: phase == "playing" ? "visible" : "hidden" }} />

      {(phase == "connecting" || phase == "files" || phase == "source") && (
        <div className="player-state">
          <Halftone className="player-art" variant="glyph" cell={6} seed={movie.id % 991} />
          <div className="player-state-title">{movie.title}</div>
          <div className="mono player-state-status">{phase == "source" ? "Раздача не выбрана" : phase == "files" ? "Выберите файл для просмотра" : status}</div>
          <div className="player-state-actions">
            {phase == "files" && <button type="button" className="btn primary" onClick={() => setShowFiles(true)}><Icon name="list-video" size={14} /> Выбрать файл</button>}
            <button type="button" className="btn" onClick={() => setShowSource(true)}><Icon name="settings-2" size={14} /> {phase == "source" ? "Выбрать раздачу" : "Другая раздача"}</button>
          </div>
        </div>
      )}

      {phase == "external" && (
        <div className="player-state">
          <Halftone className="player-art" variant="glyph" cell={6} seed={movie.id % 991} />
          <div className="player-state-title">Видео открыто в {externalName ?? "внешнем плеере"}</div>
          <div className="mono player-state-status">{status}</div>
          <div className="mono player-state-status muted">Раздача работает, пока плеер читает видео. Позицию в нём ведёт сам плеер.</div>
          <div className="player-state-actions">
            <button type="button" className="btn primary" onClick={() => void watchHere()}><Icon name="play" size={14} filled /> Смотреть здесь</button>
            <button type="button" className="btn" onClick={() => void openExternal()}><Icon name="external-link" size={14} /> Открыть снова</button>
            <button type="button" className="btn" onClick={() => { stopSession(); close(); }}><Icon name="square" size={14} /> Остановить</button>
          </div>
        </div>
      )}

      {phase == "error" && (
        <div className="player-state">
          <Halftone className="player-art" variant="glyph" cell={6} seed={7} />
          <div className="player-state-title">{error?.message == STOPPED ? STOPPED : "Не удалось запустить видео"}</div>
          {error?.message != STOPPED && <div className="mono player-state-status">{error?.message}</div>}
          <div className="player-state-actions">
            {error?.unsupported && session.current && <button type="button" className="btn primary" onClick={() => void openExternal()}><Icon name="external-link" size={14} /> Открыть во внешнем</button>}
            <button type="button" className={`btn ${error?.unsupported ? "" : "primary"}`} onClick={() => void begin()}><Icon name="refresh-cw" size={14} /> Повторить</button>
            <button type="button" className="btn" onClick={() => setShowSource(true)}><Icon name="settings-2" size={14} /> Другая раздача</button>
          </div>
        </div>
      )}

      {buffering && (
        <div className="player-buffering">
          <Spinner size={40} />
          {torrent && !torrent.error && <div className="mono player-buffering-status">{torrent.message} · ↓ {speed(torrent.down)} · Пиры {torrent.peers}</div>}
        </div>
      )}

      <div className={`player-top ${showChrome ? "" : "hidden"}`}>
        <button type="button" className="p-icon" title="Закрыть (Esc)" onClick={close}><Icon name="arrow-left" size={20} /></button>
        <div className="player-titles">
          <div className="player-title truncate">{movie.title}</div>
          <div className="mono player-subtitle truncate">{subtitle}</div>
        </div>
        {phase == "playing" && seasons.length > 0 && <PillBtn icon="list-video" label="Серии" on={panel == "episodes"} onClick={() => setPanel(panel == "episodes" ? null : "episodes")} />}
        {phase == "playing" && (videos.length > 1 || series) && <PillBtn icon="folder-open" label="Файлы" onClick={() => setShowFiles(true)} />}
        <PillBtn icon="settings-2" label="Раздача" onClick={() => setShowSource(true)} />
        {phase == "playing" && <PillBtn icon="external-link" label="Во внешнем" title="Открыть во внешнем плеере (VLC, mpv…)" onClick={() => void openExternal()} />}
        {phase == "playing" && <button type="button" className="p-icon" title="Картинка в картинке" onClick={() => void video().requestPictureInPicture().catch(() => {})}><Icon name="picture-in-picture-2" size={18} /></button>}
        <button type="button" className="p-icon" title="Во весь экран (F)" onClick={toggleFullscreen}><Icon name={fullscreen ? "minimize" : "maximize"} size={18} /></button>
      </div>

      {phase == "playing" && !playing && !buffering && (
        <button type="button" className="player-center" aria-label="Играть" onClick={toggle}><Icon name="play" size={34} filled /></button>
      )}

      {phase == "playing" && (
        <div className={`player-bottom ${showChrome ? "" : "hidden"}`}>
          <SeekBar pos={pos} dur={dur} buffered={el} segments={segments} onSeek={t => { if (el) el.currentTime = t; }} />
          <div className="player-row">
            <button type="button" className="p-icon" title={playing ? "Пауза (пробел)" : "Играть (пробел)"} onClick={toggle}><Icon name={playing ? "pause" : "play"} size={20} filled /></button>
            <button type="button" className="p-icon" title="−10 с (←)" onClick={() => seekBy(-10)}><Icon name="rotate-ccw" size={18} /></button>
            <button type="button" className="p-icon" title="+10 с (→)" onClick={() => seekBy(10)}><Icon name="rotate-cw" size={18} /></button>
            {hasNext && <button type="button" className="p-icon" title="Следующая серия (N)" onClick={nextEpisode}><Icon name="skip-forward" size={18} filled /></button>}
            <Volume el={el} onChange={setVolume} />
            <span className="mono player-time">{clock(pos)} / {clock(dur)}</span>
            {torrent && !torrent.error && <span className="mono player-net truncate" title={summary(torrent)}>↓ {speed(torrent.down)} · Сиды {torrent.seeds} · Пиры {torrent.peers}</span>}
            <span className="spacer" />
            {audio.length > 1 && <PillBtn icon="mic" label={audio.find(t => t.selected)?.label.slice(0, 26) ?? "Озвучка"} on={panel == "voice"} onClick={() => setPanel(panel == "voice" ? null : "voice")} />}
            {texts.length > 1 && <PillBtn icon="captions" label={texts.find(t => t.selected && t.key != OFF) ? "Субтитры вкл." : "Субтитры"} on={panel == "subs"} onClick={() => setPanel(panel == "subs" ? null : "subs")} />}
            <PillBtn icon="fast-forward" label="Автопропуск" primary={autoSkip} onClick={toggleAutoSkip} title="Пропускать заставки автоматически" />
            <PillBtn icon="timer" label={segments.some(s => s.kind == "INTRO") ? "Заставка" : "Заставка ?"} on={panel == "skip"} onClick={() => setPanel(panel == "skip" ? null : "skip")} />
            <PillBtn icon="clock" label={`${el?.playbackRate ?? 1}×`} on={panel == "speed"} onClick={() => setPanel(panel == "speed" ? null : "speed")} />
          </div>
        </div>
      )}

      {missing && phase == "playing" && (
        <div className="player-toast warn">
          <Icon name="triangle-alert" size={14} />
          <span className="mono">{missing == "audio" ? "Встроенный плеер не воспроизводит звук этого файла (AC3, DTS…)" : "Встроенный плеер не показывает видео этого файла (HEVC, 10 бит…)"}</span>
          <button type="button" className="btn sm" onClick={() => void openExternal()}>Открыть во внешнем</button>
          <button type="button" className="p-icon sm" title="Скрыть" onClick={() => setMissing(null)}><Icon name="x" size={14} /></button>
        </div>
      )}

      {!missing && resumedAt != null && phase == "playing" && (
        <div className="player-toast">
          <span className="mono">Продолжаем с {clock(resumedAt)}</span>
          <button type="button" className="btn sm" onClick={() => { if (el) el.currentTime = 0; setResumedAt(null); }}>С начала</button>
        </div>
      )}

      {!missing && skipped && (
        <div className="player-toast">
          <span className="mono">{SEGMENT_TITLE[skipped.kind]} пропущен{skipped.kind == "INTRO" ? "а" : ""}</span>
          <button type="button" className="btn sm" onClick={() => { seekTo(skipped.startMs / 1000); setSkipped(null); }}>Вернуть</button>
        </div>
      )}

      {active && panel == null && phase == "playing" && (
        <div className="player-skip">
          {countdown != null && <button type="button" className="btn" onClick={() => { done.current.add(active); cancelCountdown(); }}>Отмена</button>}
          <button type="button" className="btn primary lg" onClick={skipActive}>
            <Icon name="skip-forward" size={15} filled />
            {active.kind == "CREDITS" ? (countdown != null ? `Следующая серия через ${countdown}` : "Следующая серия") : SKIP_LABEL[active.kind]}
          </button>
        </div>
      )}

      {panel && phase == "playing" && (
        <aside className="player-panel" onMouseMove={ev => ev.stopPropagation()}>
          <div className="player-panel-head">
            <span className="caps">{({ episodes: "Серии", voice: "Озвучка", subs: "Субтитры", speed: "Скорость", skip: "Пропуск заставок" } as const)[panel]}</span>
            <button type="button" className="p-icon sm" onClick={() => setPanel(null)}><Icon name="x" size={16} /></button>
          </div>
          <div className="player-panel-body scroll">
            {panel == "episodes" && <Episodes seasons={seasons} item={item} onPick={ep => { setPanel(null); void selectFile(ep.file, [ep.season, ep.number], false); }} />}
            {panel == "voice" && audio.map(t => <Option key={t.key} title={t.label} subtitle={t.detail} selected={t.selected} onClick={() => { const label = e?.setAudio(t.key); if (label) void api.library.setVoice(movie.id, label); setPanel(null); }} />)}
            {panel == "subs" && (
              <>
                <p className="panel-note">Субтитры из раздачи: SRT, WebVTT и ASS (без оформления). Встроенные в MKV показывает внешний плеер.</p>
                {texts.map(t => <Option key={t.key} title={t.label} subtitle={t.detail} selected={t.selected} onClick={() => void e?.setText(t.key).catch(err => toast.error("Субтитры не загрузились", errorText(err)))} />)}
              </>
            )}
            {panel == "speed" && SPEEDS.map(s => <Option key={s} title={`${s}×`} subtitle={s == 1 ? "Обычная" : undefined} selected={(el?.playbackRate ?? 1) == s} onClick={() => { if (el) el.playbackRate = s; setPanel(null); }} />)}
            {panel == "skip" && (
              <SkipPanel autoSkip={autoSkip} segments={segments} introMark={introMark} markStart={markStart} position={currentPos()}
                onToggle={toggleAutoSkip} onMark={markIntro} onClear={clearMark} />
            )}
          </div>
        </aside>
      )}

      <FilePicker open={showFiles && videos.length > 0} files={videos} mappings={mappings} series={series}
        last={item?.season != null && item.episode != null ? [item.season, item.episode] : last} place={f => placeOf(seasons, f)}
        onPick={(f, n) => void selectFile(f, n)}
        onClose={() => {
          setShowFiles(false);
          // nothing plays yet: back out of the player, as on Android
          if (ctx.current.phase == "files") close();
        }} />
      <SourceDialog movie={movie} open={showSource}
        onSaved={() => {
          setShowSource(false);
          void begin();
        }}
        onClose={() => {
          setShowSource(false);
          if (ctx.current.phase == "source") close();
        }} />
    </div>
  );
}

function PillBtn({ icon, label, on, primary, onClick, title }: { icon: IconName; label: string; on?: boolean; primary?: boolean; onClick: () => void; title?: string }) {
  return (
    <button type="button" className={`p-pill ${on ? "on" : ""} ${primary ? "primary" : ""}`} title={title ?? label} onClick={onClick}>
      <Icon name={icon} size={15} />
      <span className="truncate">{label}</span>
    </button>
  );
}

function Option({ title, subtitle, selected, onClick }: { title: string; subtitle?: string; selected?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={`p-option ${selected ? "selected" : ""}`} onClick={onClick}>
      <span className="text">
        <span className="title">{title}</span>
        {subtitle && <span className="mono sub">{subtitle}</span>}
      </span>
      {selected && <Icon name="check" size={16} />}
    </button>
  );
}

function SeekBar({ pos, dur, buffered, segments, onSeek }: { pos: number; dur: number; buffered: HTMLVideoElement | null; segments: Segment[]; onSeek: (t: number) => void }) {
  const bar = useRef<HTMLDivElement | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const at = (clientX: number) => {
    const r = bar.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * dur;
  };
  let bufferedEnd = 0;
  if (buffered && buffered.buffered.length) {
    for (let i = 0; i < buffered.buffered.length; i++) if (buffered.buffered.start(i) <= pos + 1) bufferedEnd = Math.max(bufferedEnd, buffered.buffered.end(i));
  }
  const shown = drag ?? pos;
  const pct = (t: number) => (dur > 0 ? `${(100 * t) / dur}%` : "0%");
  return (
    <div
      ref={bar}
      className="seekbar"
      onMouseMove={e => setHover(at(e.clientX))}
      onMouseLeave={() => setHover(null)}
      onMouseDown={e => {
        if (dur <= 0) return;
        setDrag(at(e.clientX));
        const move = (ev: MouseEvent) => setDrag(at(ev.clientX));
        const up = (ev: MouseEvent) => {
          onSeek(at(ev.clientX));
          setDrag(null);
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      }}
    >
      <div className="seek-track">
        <div className="seek-buffered" style={{ width: pct(bufferedEnd) }} />
        {segments.map((s, i) => (
          <div key={i} className={`seek-segment ${s.kind.toLowerCase()}`} title={SEGMENT_TITLE[s.kind]} style={{ left: pct(s.startMs / 1000), width: pct((segmentEnd(s, dur * 1000) - s.startMs) / 1000) }} />
        ))}
        <div className="seek-progress" style={{ width: pct(shown) }} />
      </div>
      <div className="seek-thumb" style={{ left: pct(shown) }} />
      {hover != null && <div className="seek-hover mono" style={{ left: pct(hover) }}>{clock(hover)}</div>}
    </div>
  );
}

function Volume({ el, onChange }: { el: HTMLVideoElement | null; onChange: (v: number, muted?: boolean) => void }) {
  const muted = !el || el.muted || el.volume == 0;
  const value = el ? (el.muted ? 0 : el.volume) : 1;
  return (
    <div className="volume">
      <button type="button" className="p-icon" title="Звук (M)" onClick={() => el && onChange(el.volume || 1, !el.muted)}>
        <Icon name={muted ? "volume-x" : value < 0.5 ? "volume-1" : "volume-2"} size={18} />
      </button>
      <input type="range" min={0} max={1} step={0.01} value={value} aria-label="Громкость" onChange={e => onChange(Number(e.target.value), false)} style={{ "--fill": `${value * 100}%` } as React.CSSProperties} />
    </div>
  );
}

function Episodes({ seasons, item, onPick }: { seasons: Season[]; item: Item | null; onPick: (ep: Season["episodes"][number]) => void }) {
  const [season, setSeason] = useState(item?.season ?? seasons[0]?.number);
  const list = useMemo(() => seasons.find(s => s.number == season)?.episodes ?? [], [seasons, season]);
  return (
    <>
      {seasons.length > 1 && (
        <div className="season-chips">
          {seasons.map(s => <button key={s.number} type="button" className={`chip ${s.number == season ? "on" : ""}`} onClick={() => setSeason(s.number)}>{s.number} сезон</button>)}
        </div>
      )}
      {list.map(ep => (
        <Option key={ep.number} title={`${ep.number} серия`} subtitle={baseName(ep.file.name)} selected={item?.season == ep.season && item?.episode == ep.number} onClick={() => onPick(ep)} />
      ))}
    </>
  );
}

function SkipPanel({ autoSkip, segments, introMark, markStart, position, onToggle, onMark, onClear }: {
  autoSkip: boolean; segments: Segment[]; introMark: [number, number] | null; markStart: number | null; position: number;
  onToggle: () => void; onMark: () => void; onClear: () => void;
}) {
  return (
    <>
      <p className="panel-note">Разметка берётся из открытых баз TheIntroDB, IntroDB и AniSkip. Если её нет — отметьте заставку сами: она будет пропускаться во всех сериях.</p>
      <Option title="Пропускать автоматически" subtitle="Заставки и пересказы — сразу, на титрах — следующая серия" selected={autoSkip} onClick={onToggle} />
      <div className="caps" style={{ margin: "14px 4px 8px" }}>Эта серия</div>
      {segments.length == 0 && <div className="muted" style={{ padding: "0 4px 8px" }}>Разметки пока нет</div>}
      {segments.map((s, i) => (
        <div key={i} className="segment-row">
          <span>{SEGMENT_TITLE[s.kind]}</span>
          <span className="mono">{clock(s.startMs / 1000)} – {s.endMs != null ? clock(s.endMs / 1000) : "конец"}</span>
          <span className="mono muted">{s.source}</span>
        </div>
      ))}
      <div style={{ height: 10 }} />
      <Option title={markStart == null ? "Здесь начинается заставка" : "Здесь заканчивается заставка"} subtitle={markStart == null ? `Отметить сейчас — ${clock(position)}` : `Начало ${clock(markStart)}, конец — ${clock(position)}`} onClick={onMark} />
      {introMark && <Option title="Удалить мою разметку" subtitle={`${clock(introMark[0])} – ${clock(introMark[1])}, для всех серий`} onClick={onClear} />}
    </>
  );
}
