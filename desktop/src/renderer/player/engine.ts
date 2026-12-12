import { defaultAudio, NATIVE_AUDIO, planFor, type MediaInfo } from "../../shared/media";
import type { Stream } from "../../shared/torrent";
import { subtitleFormat, subtitleLabel, toVtt } from "../../shared/torrent";
import { api } from "../lib/api";
import { FfmpegSource } from "./ffmpegSource";

export interface Track {
  key: string;
  label: string;
  detail?: string;
  selected: boolean;
}

export const OFF = "off";

/** "01. Дубляж (RUS)" -> "Дубляж (RUS)" */
const cleanName = (name: string) => name.replace(/^\s*\d{1,3}[.)]\s*/, "").trim();

const LANGUAGES: Record<string, string> = {
  rus: "Русский", ru: "Русский", eng: "Английский", en: "Английский", ukr: "Украинский", uk: "Украинский",
  jpn: "Японский", ja: "Японский", kor: "Корейский", ko: "Корейский", chi: "Китайский", zho: "Китайский", zh: "Китайский",
  ger: "Немецкий", deu: "Немецкий", de: "Немецкий", fre: "Французский", fra: "Французский", fr: "Французский",
  spa: "Испанский", es: "Испанский", ita: "Итальянский", it: "Итальянский",
};

/** Several tracks can share a name ("Оригинал" ×2): number the repeats. */
function numbered(labels: string[]): string[] {
  const seen = new Map<string, number>();
  return labels.map(l => {
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    return n > 1 ? `${l} · ${n}` : l;
  });
}

export type EngineError = { message: string; unsupported: boolean };

/** What the window's Chromium cannot play in the file: its sound (AC3, DTS…) or its picture (HEVC without a decoder…). */
export type Missing = "audio" | "video" | null;

/** Chromium's media tracks and decoded byte counters, which the DOM typings leave out. */
interface MediaTracks {
  audioTracks?: ArrayLike<{ id: string; label: string; language: string; enabled: boolean }>;
  webkitAudioDecodedByteCount?: number;
  webkitVideoDecodedByteCount?: number;
}

/** Torrent pieces can stall for a while: the engine ends such a response and the video asks again. */
const RETRIES = 12;
/**
 * A response cut while Chromium still reads the file's header reads as "format not supported":
 * the file is asked again this many times before it is called unsupported.
 */
const HEADER_RETRIES = 2;

/** A voice-over's name as the file gives it: its title, else its language. */
function audioLabels(info: MediaInfo): string[] {
  return numbered(info.audio.map((a, i) => cleanName(a.title) || LANGUAGES[a.language.toLowerCase()] || a.language || `Дорожка ${i + 1}`));
}

/**
 * The video element playing one file of the torrent from the engine's local address, or through
 * ffmpeg (./ffmpegSource.ts) when Chromium cannot play its sound or picture: voice-overs of the file
 * (as ffmpeg lists them, all of them), subtitles from the torrent (converted to WebVTT), retries
 * when the pieces stall.
 */
export class Engine {
  private stream: Stream | null = null;
  /** The file as ffmpeg reads it; null without ffmpeg (then Chromium alone plays it). */
  private info: MediaInfo | null = null;
  private base: string | null = null;
  /** The voice-over playing: an index into info.audio. */
  private audio = 0;
  private ffmpeg: FfmpegSource | null = null;
  private loads = 0;
  /** Ends the listeners of the current source when another one takes the video. */
  private events = new AbortController();
  private retries = 0;
  private headerRetries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private progressAt = 0;
  /** Subtitle file index -> its WebVTT as a blob URL, loaded once picked. */
  private subtitles = new Map<number, string>();
  private text: string = OFF;
  private loadingText: string | null = null;
  preferredVoice: string | null = null;
  onChange: () => void = () => {};
  onError: (e: EngineError) => void = () => {};

  constructor(readonly video: HTMLVideoElement) {
    video.addEventListener("timeupdate", () => {
      // a stalled stream that plays again gets its retries back
      if (Math.abs(video.currentTime - this.progressAt) > 5) {
        this.progressAt = video.currentTime;
        this.retries = 0;
      }
    });
  }

  get current() {
    return this.stream;
  }

  /** Whether the sound or picture goes through ffmpeg. */
  get converted() {
    return this.ffmpeg != null;
  }

  load(stream: Stream, startSec = 0, autoplay = true) {
    this.destroy();
    this.stream = stream;
    this.retries = 0;
    this.headerRetries = 0;
    this.text = OFF;
    this.info = null;
    const load = ++this.loads;
    // what the file holds decides who plays it; without ffmpeg Chromium tries alone
    void Promise.all([api.player.probe(stream.file.url).catch(() => null), api.player.mediaBase().catch(() => null)]).then(([info, base]) => {
      if (load != this.loads) return;
      this.info = info && base ? info : null;
      this.base = base;
      this.audio = this.info ? this.preferredAudio(this.info) : 0;
      this.play(startSec, autoplay, false, false);
    });
  }

  /** Starts the file at [at]: Chromium if it can, else ffmpeg ([force] after Chromium failed, [encode] after the copied picture failed). */
  private play(at: number, autoplay: boolean, force: boolean, encode: boolean) {
    this.detach();
    const info = this.info;
    const plan = info ? planFor(info, this.audio, t => MediaSource.isTypeSupported(t), force, encode) : { mode: "native" as const };
    if (plan.mode == "native" || !info || !this.base || !this.stream) {
      this.open(at, autoplay);
      return;
    }
    const video = this.video;
    const ff = new FfmpegSource(video, this.base, this.stream.file.url, info, plan.video, plan.type, info.audio.length ? this.audio : null);
    this.ffmpeg = ff;
    ff.onFatal = message => {
      if (this.ffmpeg == ff) this.onError({ message, unsupported: false });
    };
    video.addEventListener("loadedmetadata", () => {
      if (this.text != OFF) for (const t of Array.from(video.textTracks)) t.mode = t.label == this.text ? "showing" : "disabled";
      this.onChange();
    }, { once: true, signal: this.events.signal });
    video.onerror = () => {
      if (this.ffmpeg != ff) return;
      const t = video.currentTime;
      // Chromium could not show the copied picture after all: ffmpeg makes it H.264
      if (plan.video == "copy") this.play(t, true, true, true);
      else this.onError({ message: "Встроенный плеер не поддерживает формат этого файла. Откройте его во внешнем плеере", unsupported: true });
    };
    ff.start(at, autoplay);
    this.onChange();
  }

  private open(startSec: number, autoplay: boolean) {
    const video = this.video;
    const stream = this.stream;
    if (!stream) return;
    video.src = stream.file.url;
    this.progressAt = startSec;
    const signal = this.events.signal;
    let header = true;
    video.addEventListener("loadedmetadata", () => {
      header = false;
      // the voice-over picked is one Chromium does not list (it cannot decode it): ffmpeg plays it
      if (this.info && !this.selectNativeAudio()) {
        this.play(startSec, autoplay, true, false);
        return;
      }
      if (startSec > 0) video.currentTime = startSec;
      if (!this.info) this.applyPreferredVoice();
      // a retry loads the file again: the subtitles picked before stay on
      if (this.text != OFF) for (const t of Array.from(video.textTracks)) t.mode = t.label == this.text ? "showing" : "disabled";
      if (autoplay) void video.play().catch(() => {});
      this.onChange();
    }, { once: true, signal });
    video.onerror = () => {
      const code = video.error?.code;
      const again = code == MediaError.MEDIA_ERR_NETWORK ? this.retries < RETRIES : header && this.headerRetries < HEADER_RETRIES;
      if (again) {
        // the engine gave up on a stalled read: ask again from the same place
        if (code == MediaError.MEDIA_ERR_NETWORK) this.retries++;
        else this.headerRetries++;
        const at = header ? startSec : video.currentTime;
        const playing = !video.paused || autoplay;
        this.retryTimer = setTimeout(() => this.open(at, playing), 2000);
        return;
      }
      // Chromium cannot open it: ffmpeg can
      if (code != MediaError.MEDIA_ERR_NETWORK && this.info) {
        this.play(header ? startSec : video.currentTime, !video.paused || autoplay, true, false);
        return;
      }
      this.onError(code == MediaError.MEDIA_ERR_NETWORK
        ? { message: "Куски видео не приходят. Проверьте сеть и наличие участников раздачи", unsupported: false }
        : code == MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED || code == MediaError.MEDIA_ERR_DECODE
          ? { message: "Встроенный плеер не поддерживает формат этого файла. Откройте его во внешнем плеере", unsupported: true }
          : { message: "Видео не воспроизводится", unsupported: false });
    };
  }

  /** Stops the current source, keeping the subtitles (another source of the same file follows). */
  private detach() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.events.abort();
    this.events = new AbortController();
    this.video.onerror = null;
    this.ffmpeg?.destroy();
    this.ffmpeg = null;
    this.video.removeAttribute("src");
    this.video.load();
  }

  destroy() {
    this.loads++;
    this.detach();
    this.video.querySelectorAll("track").forEach(t => t.remove());
    this.subtitles.forEach(url => URL.revokeObjectURL(url));
    this.subtitles.clear();
  }

  /**
   * After a few seconds of playback: is the sound or the picture missing because Chromium cannot
   * decode it? With ffmpeg the file then plays through ffmpeg, and nothing is missing.
   */
  check(): Missing {
    const info = this.info;
    let missing = this.missing();
    if (info && missing == "video" && !info.video) missing = null;
    if (info && missing == "audio" && !info.audio.length) missing = null;
    if (!missing || !info || !this.base) return missing;
    const v = this.video;
    if (!this.ffmpeg || (missing == "video" && this.ffmpeg.picture == "copy")) {
      this.play(v.currentTime, !v.paused, true, missing == "video" || this.ffmpeg?.picture == "encode");
      return null;
    }
    return missing;
  }

  private missing(): Missing {
    const v = this.video as HTMLVideoElement & MediaTracks;
    if (!this.stream || v.readyState < 2) return null;
    if (v.videoWidth == 0 && (v.webkitVideoDecodedByteCount ?? 1) == 0) return "video";
    if (v.audioTracks && v.audioTracks.length == 0) return "audio";
    if (v.webkitAudioDecodedByteCount === 0 && (v.webkitVideoDecodedByteCount ?? 0) > 0) return "audio";
    return null;
  }

  // ---- voice-overs ----------------------------------------------------------------------------

  audioTracks(): Track[] {
    const info = this.info;
    if (info) {
      if (info.audio.length < 2) return [];
      const labels = audioLabels(info);
      return info.audio.map((a, i) => ({
        key: String(i),
        label: labels[i],
        detail: [a.title && a.language ? LANGUAGES[a.language.toLowerCase()] ?? a.language : null, a.codec.toUpperCase()].filter(Boolean).join(" · "),
        selected: i == this.audio,
      }));
    }
    const list = (this.video as HTMLVideoElement & MediaTracks).audioTracks;
    if (!list || list.length < 2) return [];
    const tracks = Array.from(list);
    const labels = numbered(tracks.map((t, i) => cleanName(t.label) || LANGUAGES[t.language.toLowerCase()] || t.language || `Дорожка ${i + 1}`));
    return tracks.map((t, i) => ({
      key: String(i),
      label: labels[i],
      detail: t.label && t.language ? LANGUAGES[t.language.toLowerCase()] ?? t.language : undefined,
      selected: t.enabled,
    }));
  }

  setAudio(key: string): string | null {
    const info = this.info;
    if (info) {
      const n = Number(key);
      if (!(n >= 0 && n < info.audio.length)) return null;
      const label = audioLabels(info)[n];
      this.preferredVoice = label;
      if (n != this.audio) {
        this.audio = n;
        const video = this.video;
        // a sound Chromium cannot decode moves playback to ffmpeg; ffmpeg changes the voice-over itself
        if (this.ffmpeg) this.ffmpeg.setAudio(n);
        else if (!this.selectNativeAudio()) this.play(video.currentTime, !video.paused, true, false);
      }
      this.onChange();
      return label;
    }
    const list = (this.video as HTMLVideoElement & MediaTracks).audioTracks;
    const track = this.audioTracks().find(t => t.key == key);
    if (!list || !track) return null;
    Array.from(list).forEach((t, i) => (t.enabled = String(i) == key));
    this.preferredVoice = track.label;
    this.onChange();
    return track.label;
  }

  /** The voice-over the viewer picked before (by name), else the file's default. */
  private preferredAudio(info: MediaInfo): number {
    const i = this.preferredVoice ? audioLabels(info).indexOf(this.preferredVoice) : -1;
    return i >= 0 ? i : defaultAudio(info);
  }

  /**
   * Turns on info.audio[this.audio] among the tracks Chromium lists (it leaves out those it cannot
   * decode); false when it is not there.
   */
  private selectNativeAudio(): boolean {
    const info = this.info;
    const list = (this.video as HTMLVideoElement & MediaTracks).audioTracks;
    const wanted = info?.audio[this.audio];
    if (!info || !wanted || !NATIVE_AUDIO.has(wanted.codec)) return !wanted;
    if (!list) return true;
    const playable = info.audio.filter(a => NATIVE_AUDIO.has(a.codec));
    const i = list.length == playable.length ? playable.indexOf(wanted) : Array.from(list).findIndex(t => t.label == wanted.title && !!wanted.title);
    if (i < 0) return false;
    Array.from(list).forEach((t, j) => (t.enabled = j == i));
    return true;
  }

  /** Keeps the voice-over the viewer picked when the next episode starts. */
  private applyPreferredVoice() {
    if (!this.preferredVoice) return;
    const wanted = this.audioTracks().find(t => t.label == this.preferredVoice);
    if (wanted && !wanted.selected) this.setAudio(wanted.key);
  }

  // ---- subtitles --------------------------------------------------------------------------------

  texts(): Track[] {
    const s = this.stream;
    if (!s || s.subtitles.length == 0) return [];
    const labels = numbered(s.subtitles.map(f => subtitleLabel(f, s.file)));
    return [
      { key: OFF, label: "Выключены", selected: this.text == OFF },
      ...s.subtitles.map((f, i) => ({
        key: `f:${f.index}`,
        label: labels[i],
        detail: this.loadingText == `f:${f.index}` ? "Загружаются…" : undefined,
        selected: this.text == `f:${f.index}`,
      })),
    ];
  }

  /** Shows a subtitle file of the torrent: fetched through the main process, converted to WebVTT once. */
  async setText(key: string): Promise<void> {
    const video = this.video;
    for (const t of Array.from(video.textTracks)) t.mode = "disabled";
    this.text = key;
    this.onChange();
    if (key == OFF) return;
    const stream = this.stream;
    const file = stream?.subtitles.find(f => `f:${f.index}` == key);
    const format = file ? subtitleFormat(file) : null;
    if (!stream || !file || !format) return;
    let url = this.subtitles.get(file.index);
    if (!url) {
      this.loadingText = key;
      this.onChange();
      try {
        const vtt = toVtt(await api.torrent.text(file.url), format);
        if (this.stream !== stream) return;
        url = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
        this.subtitles.set(file.index, url);
        const track = document.createElement("track");
        track.kind = "subtitles";
        track.label = key;
        track.src = url;
        video.appendChild(track);
      } finally {
        if (this.loadingText == key) this.loadingText = null;
        this.onChange();
      }
    }
    if (this.text != key) return;
    for (const t of Array.from(video.textTracks)) t.mode = t.label == key ? "showing" : "disabled";
    this.onChange();
  }
}
