/**
 * What a video file holds, as ffmpeg reads it (`ffmpeg -i <url>`), and how the window plays it:
 * Chromium itself when it can, else through ffmpeg, which hands it the same picture and the sound
 * as AAC (Chromium has no decoder for AC3, E-AC3, DTS or TrueHD) — or, for a picture it cannot show
 * either (MPEG-4 Part 2, 10-bit H.264…), the picture as H.264 as well.
 */

export interface VideoStream {
  codec: string;
  profile: string;
  pixFmt: string;
  width: number;
  height: number;
}

export interface AudioStream {
  /** Its number among the file's audio streams (ffmpeg's `0:a:N`). */
  index: number;
  codec: string;
  language: string;
  title: string;
  channels: string;
  default: boolean;
}

export interface MediaInfo {
  /** ffmpeg's name of the container: "matroska,webm", "mov,mp4,m4a,3gp,3g2,mj2", "avi", "mpegts"… */
  container: string;
  /** Seconds; 0 when the file does not say. */
  duration: number;
  /** The file's first timestamp: Chromium's timeline starts there, as ffmpeg's -ss does. */
  start: number;
  video: VideoStream | null;
  audio: AudioStream[];
}

const clock = (text: string) => {
  const m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(text.trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
};

/** The stream list ffmpeg prints for `-i`, or null when it could not open the file. */
export function parseProbe(stderr: string): MediaInfo | null {
  const lines = stderr.split(/\r?\n/);
  const input = lines.map(l => /^Input #0, (.+?), from /.exec(l)).find(Boolean);
  if (!input) return null;
  const info: MediaInfo = { container: input[1], duration: 0, start: 0, video: null, audio: [] };
  let current: AudioStream | null = null;
  let inMetadata = false;
  for (const line of lines) {
    const duration = /^\s+Duration: ([\d:.]+|N\/A)(?:, start: (-?[\d.]+))?/.exec(line);
    if (duration) {
      info.duration = duration[1] == "N/A" ? 0 : clock(duration[1]);
      info.start = duration[2] ? Number(duration[2]) : 0;
      continue;
    }
    const stream = /^\s+Stream #0:\d+(?:\[[^\]]*\])?(?:\(([^)]*)\))?: (Video|Audio|Subtitle|Data|Attachment): (.*)$/.exec(line);
    if (stream) {
      current = null;
      inMetadata = false;
      const [, language = "", kind, rest] = stream;
      const fields = splitFields(rest);
      const [codec, profile = ""] = /^(\S+)(?: \(([^)]*)\))?/.exec(fields[0])?.slice(1) ?? [fields[0]];
      if (kind == "Video" && !info.video && !/\(attached pic\)/.test(rest)) {
        const size = /(\d{2,5})x(\d{2,5})/.exec(rest);
        info.video = {
          codec,
          profile,
          pixFmt: (fields[1] ?? "").replace(/\(.*$/, "").trim(),
          width: size ? Number(size[1]) : 0,
          height: size ? Number(size[2]) : 0,
        };
      } else if (kind == "Audio") {
        current = {
          index: info.audio.length,
          codec,
          language: language == "und" ? "" : language,
          title: "",
          channels: (fields[2] ?? "").trim(),
          default: /\(default\)/.test(rest),
        };
        info.audio.push(current);
      }
      continue;
    }
    if (/^\s+Metadata:\s*$/.test(line)) {
      inMetadata = true;
      continue;
    }
    const meta = /^\s{6,}(\w+)\s*: (.*)$/.exec(line);
    if (inMetadata && meta && current && meta[1].toLowerCase() == "title") current.title = meta[2].trim();
  }
  return info;
}

/** "h264 (High), yuv420p(tv, bt709, progressive), 1920x1080" -> top-level fields, not split inside parentheses. */
function splitFields(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let field = "";
  for (const ch of text) {
    if (ch == "(") depth++;
    if (ch == ")") depth = Math.max(0, depth - 1);
    if (ch == "," && depth == 0) {
      out.push(field.trim());
      field = "";
    } else field += ch;
  }
  out.push(field.trim());
  return out;
}

/** Sound Chromium decodes itself. */
export const NATIVE_AUDIO = new Set(["aac", "mp3", "opus", "vorbis", "flac"]);

/** Containers Chromium opens itself. */
export const nativeContainer = (container: string) => /^(matroska|mov,mp4)/.test(container);

/** The MSE type of the picture as it is in the file (for a copy into MP4), or null when it cannot be copied. */
export function videoType(v: VideoStream): string | null {
  const tenBit = /10|12/.test(v.pixFmt);
  switch (v.codec) {
    case "h264":
      // Chromium decodes 8-bit 4:2:0 H.264 only
      return tenBit || /4:2:2|4:4:4|High 10/.test(v.profile) || (v.pixFmt != "" && !/^yuvj?420p$/.test(v.pixFmt)) ? null : "avc1.640033";
    case "hevc":
      return tenBit ? "hvc1.2.4.L153.B0" : "hvc1.1.6.L153.B0";
    case "vp9":
      return tenBit ? "vp09.02.51.10" : "vp09.00.51.08";
    case "av1":
      return tenBit ? "av01.0.15M.10" : "av01.0.15M.08";
    default:
      return null;
  }
}

/** The picture made by ffmpeg when the file's cannot be shown: H.264, 8-bit. */
export const ENCODED_VIDEO = "avc1.640033";
export const AAC = "mp4a.40.2";

export type Plan =
  | { mode: "native" }
  | { mode: "ffmpeg"; video: "copy" | "encode" | "none"; type: string };

/**
 * How to play [audio] (an index into info.audio) of the file: Chromium alone when it can open the
 * container, show the picture and decode that sound; else ffmpeg with the picture copied (or made
 * H.264 when Chromium cannot show it) and the sound as AAC. [supported] answers for an MSE type;
 * [forceFfmpeg] after Chromium failed on the file, [encode] after it failed on the copied picture.
 */
export function planFor(info: MediaInfo, audio: number, supported: (type: string) => boolean, forceFfmpeg = false, encode = false): Plan {
  const v = info.video;
  const copy = v ? videoType(v) : null;
  const pictureOk = !v || (!encode && copy != null && supported(`video/mp4; codecs="${copy}"`));
  const sound = info.audio[audio];
  const soundOk = !sound || NATIVE_AUDIO.has(sound.codec);
  if (!forceFfmpeg && nativeContainer(info.container) && pictureOk && soundOk) return { mode: "native" };
  const video = !v ? "none" : pictureOk ? "copy" : "encode";
  const codecs = [video == "copy" ? copy : video == "encode" ? ENCODED_VIDEO : null, sound ? AAC : null].filter(Boolean).join(",");
  return { mode: "ffmpeg", video, type: `${v ? "video" : "audio"}/mp4; codecs="${codecs}"` };
}

/** The file's own default voice-over, else its first. */
export const defaultAudio = (info: MediaInfo) => Math.max(0, info.audio.findIndex(a => a.default));

/** ffmpeg's timestamps are moved this far ahead, so the encoder's first sound frames are not before 0. */
export const TS_OFFSET = 10;

/**
 * ffmpeg's arguments for the fragmented MP4 the window plays: the picture copied (or encoded), the
 * sound as stereo AAC, from [start] seconds on. The fragments keep the file's timestamps (shifted by
 * TS_OFFSET): the window's timeline stays the file's, also after a seek that starts a new ffmpeg.
 */
export function ffmpegArgs(url: string, start: number, audio: number | null, video: "copy" | "encode" | "none", codec: string | null): string[] {
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error",
    "-reconnect", "1", "-reconnect_on_network_error", "1", "-reconnect_delay_max", "30"];
  if (start > 0) args.push("-ss", start.toFixed(3));
  args.push("-copyts", "-i", url);
  if (video != "none") args.push("-map", "0:v:0");
  if (audio != null) args.push("-map", `0:a:${audio}`);
  if (video == "copy") args.push("-c:v", "copy", ...(codec == "hevc" ? ["-tag:v", "hvc1"] : []));
  // made in real time: pictures above 1080p come down to it
  if (video == "encode") args.push("-vf", "scale=-2:'min(1080,ih)'", "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-g", "48");
  if (audio != null) args.push("-c:a", "aac", "-ac", "2", "-b:a", "192k");
  args.push("-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
    "-output_ts_offset", String(TS_OFFSET),
    "-movflags", "empty_moov+default_base_moof+frag_discont+negative_cts_offsets", "-frag_duration", "500000", "-use_editlist", "1",
    "-f", "mp4", "pipe:1");
  return args;
}
