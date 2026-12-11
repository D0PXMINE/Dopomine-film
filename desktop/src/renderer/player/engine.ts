import type { Stream } from "../../shared/torrent";
import { subtitleFormat, subtitleLabel, toVtt } from "../../shared/torrent";
import { api } from "../lib/api";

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

/**
 * The video element playing one file of the torrent from the engine's local address: voice-overs of
 * the file (video.audioTracks), subtitles from the torrent (converted to WebVTT), retries when the
 * pieces stall.
 */
export class Engine {
  private stream: Stream | null = null;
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

  load(stream: Stream, startSec = 0, autoplay = true) {
    this.destroy();
    this.stream = stream;
    this.retries = 0;
    this.headerRetries = 0;
    this.text = OFF;
    this.open(startSec, autoplay);
  }

  private open(startSec: number, autoplay: boolean) {
    const video = this.video;
    const stream = this.stream;
    if (!stream) return;
    video.src = stream.file.url;
    this.progressAt = startSec;
    video.addEventListener("loadedmetadata", () => {
      if (startSec > 0) video.currentTime = startSec;
      this.applyPreferredVoice();
      // a retry loads the file again: the subtitles picked before stay on
      if (this.text != OFF) for (const t of Array.from(video.textTracks)) t.mode = t.label == this.text ? "showing" : "disabled";
      if (autoplay) void video.play().catch(() => {});
      this.onChange();
    }, { once: true });
    let header = true;
    video.addEventListener("loadedmetadata", () => (header = false), { once: true });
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
      this.onError(code == MediaError.MEDIA_ERR_NETWORK
        ? { message: "Куски видео не приходят. Проверьте сеть и наличие участников раздачи", unsupported: false }
        : code == MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED || code == MediaError.MEDIA_ERR_DECODE
          ? { message: "Встроенный плеер не поддерживает формат этого файла. Откройте его во внешнем плеере", unsupported: true }
          : { message: "Видео не воспроизводится", unsupported: false });
    };
  }

  destroy() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.video.onerror = null;
    this.video.querySelectorAll("track").forEach(t => t.remove());
    this.subtitles.forEach(url => URL.revokeObjectURL(url));
    this.subtitles.clear();
    this.video.removeAttribute("src");
    this.video.load();
  }

  /** After a few seconds of playback: is the sound or the picture missing because the codec is not supported? */
  missing(): Missing {
    const v = this.video as HTMLVideoElement & MediaTracks;
    if (!this.stream || v.readyState < 2) return null;
    if (v.videoWidth == 0 && (v.webkitVideoDecodedByteCount ?? 1) == 0) return "video";
    if (v.audioTracks && v.audioTracks.length == 0) return "audio";
    if (v.webkitAudioDecodedByteCount === 0 && (v.webkitVideoDecodedByteCount ?? 0) > 0) return "audio";
    return null;
  }

  // ---- voice-overs ----------------------------------------------------------------------------

  audioTracks(): Track[] {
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
    const list = (this.video as HTMLVideoElement & MediaTracks).audioTracks;
    const track = this.audioTracks().find(t => t.key == key);
    if (!list || !track) return null;
    Array.from(list).forEach((t, i) => (t.enabled = String(i) == key));
    this.preferredVoice = track.label;
    this.onChange();
    return track.label;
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
