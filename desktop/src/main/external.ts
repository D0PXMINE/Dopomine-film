import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Hands the session's local address to a video player installed on the computer: the one picked in
 * the settings, else the first known one found (VLC and mpv play AC3, DTS, HEVC and embedded
 * subtitles that the window's Chromium does not).
 */
export interface ExternalPlayer {
  name: string;
  /** The program, or a macOS app bundle (opened with `open -a`). */
  path: string;
}

type Env = Record<string, string | undefined>;

const KNOWN: Record<string, { name: string; files: (env: Env) => string[] }[]> = {
  win32: [
    { name: "VLC", files: env => [env.ProgramFiles, env["ProgramFiles(x86)"]].filter(Boolean).map(p => path.win32.join(p!, "VideoLAN", "VLC", "vlc.exe")) },
    { name: "mpv", files: env => [env.ProgramFiles && path.win32.join(env.ProgramFiles, "mpv", "mpv.exe"), env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Programs", "mpv", "mpv.exe")].filter(Boolean) as string[] },
    { name: "MPC-HC", files: env => [env.ProgramFiles && path.win32.join(env.ProgramFiles, "MPC-HC", "mpc-hc64.exe"), env["ProgramFiles(x86)"] && path.win32.join(env["ProgramFiles(x86)"], "K-Lite Codec Pack", "MPC-HC64", "mpc-hc64.exe")].filter(Boolean) as string[] },
    { name: "MPC-BE", files: env => [env.ProgramFiles && path.win32.join(env.ProgramFiles, "MPC-BE x64", "mpc-be64.exe")].filter(Boolean) as string[] },
    { name: "PotPlayer", files: env => [env.ProgramFiles && path.win32.join(env.ProgramFiles, "DAUM", "PotPlayer", "PotPlayerMini64.exe")].filter(Boolean) as string[] },
  ],
  darwin: [
    { name: "IINA", files: () => ["/Applications/IINA.app"] },
    { name: "VLC", files: () => ["/Applications/VLC.app"] },
    { name: "mpv", files: () => ["/Applications/mpv.app", "/opt/homebrew/bin/mpv", "/usr/local/bin/mpv"] },
  ],
  linux: [
    { name: "mpv", files: () => [] },
    { name: "VLC", files: () => [] },
    { name: "Celluloid", files: () => [] },
  ],
};

/** Program names looked up in PATH, after the fixed places. */
const IN_PATH: Record<string, string> = { mpv: "mpv", VLC: "vlc", Celluloid: "celluloid" };

function inPath(program: string, env: Env, platform: NodeJS.Platform, exists: (file: string) => boolean): string | null {
  const sep = platform == "win32" ? ";" : ":";
  const names = platform == "win32" ? [program + ".exe"] : [program];
  for (const dir of (env.PATH ?? env.Path ?? "").split(sep).filter(Boolean)) {
    for (const n of names) {
      const file = (platform == "win32" ? path.win32 : path.posix).join(dir, n);
      if (exists(file)) return file;
    }
  }
  return null;
}

export function findPlayer(platform: NodeJS.Platform = process.platform, env: Env = process.env, exists = fs.existsSync): ExternalPlayer | null {
  for (const p of KNOWN[platform] ?? KNOWN.linux) {
    const file = p.files(env).find(f => exists(f)) ?? (IN_PATH[p.name] ? inPath(IN_PATH[p.name], env, platform, exists) : null);
    if (file) return { name: p.name, path: file };
  }
  return null;
}

/** The player's name for a picked program: "vlc.exe" -> "VLC". */
export function playerName(file: string): string {
  const base = (file.split(/[\\/]/).filter(Boolean).pop() ?? file).replace(/\.(exe|app)$/i, "");
  const known = ["VLC", "mpv", "IINA", "MPC-HC", "MPC-BE", "PotPlayer", "Celluloid"].find(n => base.toLowerCase().replace(/[^a-z]/g, "").startsWith(n.toLowerCase().replace(/[^a-z]/g, "")));
  return known ?? base;
}

/** The command line that opens [url] with [title] shown, for the players that take one. */
export function command(player: ExternalPlayer, url: string, title: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  const name = playerName(player.path).toLowerCase();
  const args = name == "vlc" ? [`--meta-title=${title}`, url] : name == "mpv" ? [`--force-media-title=${title}`, url] : [url];
  if (platform == "darwin" && player.path.endsWith(".app")) {
    // the program inside the bundle takes the arguments even when the player is already open
    const inner = name == "vlc" ? "VLC" : name == "mpv" ? "mpv" : name == "iina" ? "iina-cli" : null;
    return inner ? [path.posix.join(player.path, "Contents", "MacOS", inner), args] : ["open", ["-a", player.path, url]];
  }
  return [player.path, args];
}

export function open(url: string, title: string, custom: string): Promise<string> {
  const player = custom ? { name: playerName(custom), path: custom } : findPlayer();
  if (!player) return Promise.reject(new Error("Внешний плеер не найден. Установите VLC или mpv или выберите программу в настройках"));
  if (custom && !fs.existsSync(custom)) return Promise.reject(new Error(`Программа не найдена: ${custom}`));
  const [file, args] = command(player, url, title);
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: "ignore", windowsHide: false });
    child.once("error", e => reject(new Error(`Не удалось запустить ${player.name}: ${e.message}`)));
    child.once("spawn", () => {
      child.unref();
      resolve(player.name);
    });
  });
}
