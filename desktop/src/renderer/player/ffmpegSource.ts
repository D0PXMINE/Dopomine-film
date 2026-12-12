import { Fmp4Splitter } from "../../shared/fmp4";
import { TS_OFFSET, type MediaInfo } from "../../shared/media";

/** Buffered ahead of the playhead before the stream is read further (ffmpeg then waits on its pipe). */
const AHEAD_SEC = 60;
/** Kept behind the playhead, for a short step back. */
const BEHIND_SEC = 20;
/** Failed streams asked again before the video is called broken; progress gives them back. */
const RETRIES = 12;

/**
 * The window's video fed with ffmpeg's fragmented MP4 through Media Source Extensions. The fragments
 * carry the file's own timestamps, so a seek outside what is buffered just starts a new ffmpeg there
 * and the timeline, positions and subtitles stay the file's.
 */
export class FfmpegSource {
  private ms = new MediaSource();
  private url = URL.createObjectURL(this.ms);
  private sb: SourceBuffer | null = null;
  private queue: Uint8Array[] = [];
  private queued = 0;
  /** The current stream: a newer one (seek, voice-over) makes the older one stop. */
  private feed = 0;
  private abort: AbortController | null = null;
  /** The current stream ran to the end of the file. */
  private complete = false;
  /** Where the current stream started, and whether it is still being read. */
  private from = 0;
  private streaming = false;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private progressAt = 0;
  private wake: (() => void) | null = null;
  private destroyed = false;
  /** Called when the stream keeps failing. */
  onFatal: (message: string) => void = () => {};

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly base: string,
    private readonly file: string,
    private readonly info: MediaInfo,
    readonly picture: "copy" | "encode" | "none",
    private readonly type: string,
    public audio: number | null,
  ) {}

  start(at: number, autoplay: boolean) {
    const { video, ms } = this;
    video.src = this.url;
    ms.addEventListener("sourceopen", () => {
      if (this.destroyed) return;
      if (this.info.duration > 0) ms.duration = this.info.duration;
      const sb = ms.addSourceBuffer(this.type);
      sb.mode = "segments";
      // the fragments are the file's timestamps plus TS_OFFSET, the window's timeline starts at the file's start
      sb.timestampOffset = -(TS_OFFSET + this.info.start);
      sb.addEventListener("updateend", this.pump);
      this.sb = sb;
      video.currentTime = at;
      this.stream(at);
      if (autoplay) void video.play().catch(() => {});
    }, { once: true });
    video.addEventListener("seeking", this.onSeeking);
    video.addEventListener("timeupdate", this.onTime);
  }

  /** Another voice-over: the buffered sound is the old one, so it all goes and a stream starts here. */
  setAudio(audio: number) {
    if (audio == this.audio) return;
    this.audio = audio;
    this.restart(this.video.currentTime, true);
  }

  destroy() {
    this.destroyed = true;
    this.feed++;
    this.abort?.abort();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.video.removeEventListener("seeking", this.onSeeking);
    this.video.removeEventListener("timeupdate", this.onTime);
    this.sb?.removeEventListener("updateend", this.pump);
    this.wake?.();
    URL.revokeObjectURL(this.url);
  }

  private onSeeking = () => {
    const t = this.video.currentTime;
    if (this.buffered(t)) return;
    // the stream being read gets there soon: no new ffmpeg for that
    if (this.streaming && t >= this.from - 0.5 && t <= this.frontier() + 15) return;
    this.restart(t, false);
  };

  /** How far the current stream has been buffered. */
  private frontier(): number {
    const b = this.sb?.buffered;
    let end = this.from;
    if (b) for (let i = 0; i < b.length; i++) if (b.end(i) > this.from && b.start(i) <= this.from + 3) end = Math.max(end, b.end(i));
    return end;
  }

  private onTime = () => {
    const t = this.video.currentTime;
    if (Math.abs(t - this.progressAt) > 5) {
      this.progressAt = t;
      this.retries = 0;
    }
    this.wake?.();
    this.pump();
  };

  /** A buffered range that holds [t] (with a little to play). */
  private buffered(t: number): boolean {
    const b = this.sb?.buffered;
    if (!b) return false;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.2 && t + 0.5 < b.end(i)) return true;
    return false;
  }

  private ahead(): number {
    const b = this.sb?.buffered;
    const t = this.video.currentTime;
    if (!b) return 0;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 1 && t <= b.end(i)) return b.end(i) - t;
    return 0;
  }

  private restart(at: number, flush: boolean) {
    this.feed++;
    this.abort?.abort();
    this.wake?.();
    this.queue = [];
    this.queued = 0;
    this.complete = false;
    this.streaming = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const go = () => {
      if (this.destroyed) return;
      const sb = this.sb;
      if (flush && sb) {
        if (sb.updating) {
          sb.addEventListener("updateend", go, { once: true });
          return;
        }
        flush = false;
        if (sb.buffered.length) {
          sb.addEventListener("updateend", go, { once: true });
          sb.remove(0, Infinity);
          return;
        }
      }
      this.stream(at);
    };
    go();
  }

  /** Reads one ffmpeg stream from [at] into the queue, waiting while enough is buffered. */
  private async stream(at: number) {
    const feed = ++this.feed;
    const abort = new AbortController();
    this.abort = abort;
    this.from = at;
    this.streaming = true;
    const q = new URLSearchParams({ u: this.file, t: at.toFixed(3), v: this.picture, c: this.info.video?.codec ?? "" });
    if (this.audio != null) q.set("a", String(this.audio));
    const splitter = new Fmp4Splitter();
    try {
      const res = await fetch(`${this.base}stream?${q}`, { signal: abort.signal, cache: "no-store" });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      for (;;) {
        while (feed == this.feed && (this.ahead() > AHEAD_SEC || this.queued > 16 << 20)) await new Promise<void>(r => (this.wake = r));
        if (feed != this.feed) return;
        const { done, value } = await reader.read();
        if (feed != this.feed) return;
        if (done) break;
        for (const piece of splitter.push(value)) {
          this.queue.push(piece);
          this.queued += piece.length;
        }
        this.pump();
      }
      this.complete = true;
      this.streaming = false;
      this.pump();
    } catch (e) {
      if (feed != this.feed || this.destroyed) return;
      this.streaming = false;
      // the torrent stalled or ffmpeg failed: go on from what is buffered
      if (this.retries++ >= RETRIES) {
        this.onFatal("Куски видео не приходят. Проверьте сеть и наличие участников раздачи");
        return;
      }
      const t = this.video.currentTime;
      const from = Math.max(t, t + this.ahead() - 1);
      this.retryTimer = setTimeout(() => this.restart(from, false), 2000);
      console.warn("ffmpeg stream:", e);
    }
  }

  private pump = () => {
    const sb = this.sb;
    if (!sb || sb.updating || this.destroyed || this.ms.readyState == "closed") return;
    const piece = this.queue[0];
    if (piece) {
      try {
        sb.appendBuffer(piece);
        this.queue.shift();
        this.queued -= piece.length;
      } catch (e) {
        // the buffer is full: what was played goes first
        if ((e as DOMException).name == "QuotaExceededError") this.trim(true);
        else this.onFatal("Видео не воспроизводится");
      }
      return;
    }
    if (this.complete && this.ms.readyState == "open") {
      this.ms.endOfStream();
      return;
    }
    this.trim(false);
    this.wake?.();
  };

  /** Drops what is well behind the playhead. */
  private trim(force: boolean) {
    const sb = this.sb;
    if (!sb || sb.updating || !sb.buffered.length) return;
    const t = this.video.currentTime;
    const from = sb.buffered.start(0);
    if (t - from > BEHIND_SEC * 2 || (force && t - from > 2)) sb.remove(0, Math.max(from + 1, t - (force ? 2 : BEHIND_SEC)));
  }
}
