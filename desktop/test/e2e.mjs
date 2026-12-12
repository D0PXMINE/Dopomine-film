// Drives the built app with Playwright: screens render; torrents from a local seeder play in the
// app's player (voice-overs, subtitles, episodes, the next episode, AC3 sound and an AVI through
// ffmpeg, the external player) and leave no buffer behind. Needs Go and ffmpeg for the torrent part.
// Run under a display: xvfb-run -a node test/e2e.mjs [--shots dir] [--online] [--no-torrents]
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { _electron: electron } = require("playwright");
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const shots = args.includes("--shots") ? args[args.indexOf("--shots") + 1] : path.join(root, "test", "shots");
const online = args.includes("--online");
const torrents = !args.includes("--no-torrents");
fs.mkdirSync(shots, { recursive: true });

const userData = fs.mkdtempSync(path.join(os.tmpdir(), "dpm-e2e-"));
const buffer = path.join(userData, "buffer");
const media = path.join(userData, "media");
const seeders = [];

/** Test videos: a film with two voice-overs and subtitles, a show of two episodes, a film with two AC3 voice-overs, an AVI. */
function makeMedia() {
  const ff = (...a) => {
    const r = spawnSync("ffmpeg", ["-loglevel", "error", "-y", ...a]);
    if (r.status != 0) throw new Error(`ffmpeg: ${r.stderr}`);
  };
  const src = (t, f) => ["-f", "lavfi", "-i", `testsrc=size=640x360:rate=25:duration=${t}`, "-f", "lavfi", "-i", `sine=f=${f}:sample_rate=48000:duration=${t}`];
  fs.mkdirSync(path.join(media, "Film.2020", "Subs"), { recursive: true });
  ff(...src(40, 440), "-f", "lavfi", "-i", "sine=f=880:sample_rate=48000:duration=40", "-map", "0:v", "-map", "1:a", "-map", "2:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "25", "-c:a", "aac", "-metadata:s:a:0", "language=rus", "-metadata:s:a:0", "title=Дубляж",
    "-metadata:s:a:1", "language=eng", "-metadata:s:a:1", "title=Оригинал", path.join(media, "Film.2020", "Film.2020.1080p.mkv"));
  fs.writeFileSync(path.join(media, "Film.2020", "Film.2020.1080p.rus.srt"), "1\r\n00:00:00,500 --> 00:00:39,000\r\nПроверка субтитров\r\n");
  fs.writeFileSync(path.join(media, "Film.2020", "Subs", "English.srt"), "1\n00:00:00,500 --> 00:00:39,000\nSubtitle check\n");
  // named as many Russian releases are: the season in the folder, the episode at the start of the name
  fs.mkdirSync(path.join(media, "Show", "Season_01"), { recursive: true });
  for (const [n, title] of [[1, "Пилот"], [2, "Теория квартирного хаоса"]])
    ff(...src(12, 300 + n * 100), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "25", "-c:a", "aac", path.join(media, "Show", "Season_01", `0${n}. ${title}.mkv`));
  fs.mkdirSync(path.join(media, "Silent"), { recursive: true });
  // four minutes, so that the player reads ahead only part of it and seeks back to pieces the buffer let go
  ff("-f", "lavfi", "-i", "testsrc=size=640x360:rate=25:duration=240,noise=alls=6:allf=t", "-f", "lavfi", "-i", "sine=f=440:sample_rate=48000:duration=240",
    "-f", "lavfi", "-i", "sine=f=880:sample_rate=48000:duration=240", "-map", "0:v", "-map", "1:a", "-map", "2:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p", "-g", "25", "-c:a", "ac3", "-ac", "6", "-metadata:s:a:0", "language=rus", "-metadata:s:a:0", "title=Дубляж",
    "-metadata:s:a:1", "language=eng", "-metadata:s:a:1", "title=Оригинал", path.join(media, "Silent", "Silent.2019.mkv"));
  fs.mkdirSync(path.join(media, "Old"), { recursive: true });
  ff(...src(10, 440), "-c:v", "mpeg4", "-c:a", "libmp3lame", path.join(media, "Old", "Old.2005.avi"));
}

/** Seeds a file or folder on 127.0.0.1 with engine/tools/seed; resolves to its magnet. */
async function seed(target) {
  const bin = path.join(userData, process.platform == "win32" ? "seed.exe" : "seed");
  if (!fs.existsSync(bin)) {
    const r = spawnSync("go", ["build", "-tags", "disable_libutp,nosqlite", "-o", bin, "./tools/seed"], { cwd: path.join(root, "..", "engine"), stdio: "inherit" });
    if (r.status != 0) throw new Error("seeder did not build");
  }
  const child = spawn(bin, [target, "64"], { stdio: ["pipe", "pipe", "ignore"] });
  seeders.push(child);
  return new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", d => {
      out += d;
      if (out.includes("\n")) resolve(out.trim());
    });
    child.once("exit", code => reject(new Error(`seeder exited: ${code}`)));
  });
}

const app = await electron.launch({
  executablePath: require("electron"),
  args: [root, "--no-sandbox"],
  env: { ...process.env, DPM_USER_DATA: userData, DPM_BUFFER_DIR: buffer },
});
const page = await app.firstWindow();
page.on("console", m => m.type() == "error" && console.log("[renderer]", m.text()));
await page.setViewportSize({ width: 1360, height: 860 });
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
const shot = async name => page.screenshot({ path: path.join(shots, `${name}.png`) });

try {
  // the first start copies the catalog into a fresh profile: give it time
  await page.waitForSelector(".movie-card .movie-card-title", { timeout: 90_000 });
  check("home renders shelves", (await page.locator(".shelf").count()) >= 3);
  await page.waitForTimeout(online ? 4000 : 800);
  await shot("01_home");

  await page.getByRole("tab", { name: "Аниме" }).click();
  await page.waitForTimeout(online ? 3000 : 800);
  check("anime tab", (await page.locator(".hero .page-title").textContent()) == "Аниме");
  await shot("02_home_anime");

  await page.locator(".nav-item", { hasText: "Каталог" }).click();
  await page.waitForSelector(".movie-grid .movie-card");
  check("catalog grid", (await page.locator(".movie-grid .movie-card").count()) >= 20);
  await shot("03_catalog");

  await page.locator(".main-head input").fill("матрица");
  await page.waitForSelector(".search .movie-card");
  check("offline search", (await page.locator(".search .movie-card-title").first().textContent())?.includes("Матрица"));
  await shot("04_search");

  // films, shows or anime only
  const titles = async () => page.locator(".search .movie-card-title").allTextContents();
  await page.locator(".main-head input").fill("наруто");
  await page.waitForTimeout(600);
  await page.locator(".search .segmented button", { hasText: "Сериалы" }).click();
  await page.waitForTimeout(600);
  const shows = await titles();
  check("search: shows only", shows.includes("Наруто") && !shows.includes("Наруто: Путь ниндзя"), shows.slice(0, 5).join(" | "));
  await shot("04b_search_series");
  await page.locator(".search .segmented button", { hasText: "Фильмы" }).click();
  await page.waitForTimeout(600);
  const films = await titles();
  check("search: films only", films.includes("Наруто: Путь ниндзя") && !films.includes("Наруто"), films.slice(0, 5).join(" | "));
  await page.locator(".search .segmented button", { hasText: "Все" }).click();
  await page.locator(".main-head input").fill("матрица");
  await page.waitForTimeout(600);
  await page.waitForSelector(".search .movie-card");

  await page.locator(".search .movie-card").first().click();
  await page.waitForSelector(".details-title");
  check("details", (await page.locator(".details-title").textContent()) == "Матрица");
  await page.waitForTimeout(online ? 5000 : 500);
  await shot("05_details");

  await page.locator(".nav-item", { hasText: "Настройки" }).click();
  await page.waitForSelector(".settings-page");
  await shot("06_settings");
  await page.locator(".segmented button", { hasText: "Тёмная" }).click();
  await page.locator(".nav-item", { hasText: "Главная" }).click();
  await page.waitForTimeout(online ? 3000 : 800);
  check("dark theme", (await page.evaluate(() => document.documentElement.dataset.theme)) == "dark");
  await shot("07_home_dark");

  if (torrents) await torrentChecks();
} catch (e) {
  check("no exceptions", false, String(e));
  await shot("zz_failure").catch(() => {});
} finally {
  await app.close();
  const leftovers = fs.existsSync(buffer) ? fs.readdirSync(buffer) : [];
  check("the buffer is gone after quitting", leftovers.length == 0, leftovers.join(", "));
  seeders.forEach(c => c.kill());
  fs.rmSync(userData, { recursive: true, force: true });
}

async function torrentChecks() {
  makeMedia();
  const [film, show, silent, old] = [await seed(path.join(media, "Film.2020")), await seed(path.join(media, "Show")), await seed(path.join(media, "Silent")), await seed(path.join(media, "Old"))];
  const phase = () => page.evaluate(() => document.querySelector(".player")?.dataset.phase ?? null);
  const time = () => page.evaluate(() => document.querySelector(".player-video")?.currentTime ?? 0);
  const waitFor = async (what, ok, ms = 60_000) => {
    const started = Date.now();
    while (Date.now() - started < ms) {
      if (await ok()) return true;
      await page.waitForTimeout(500);
    }
    console.log(`  (waited ${ms / 1000} s for ${what})`);
    return false;
  };
  const sessions = () => (fs.existsSync(buffer) ? fs.readdirSync(buffer) : []);

  // 1) a film: own magnet through the title page's dialog
  await page.evaluate(() => window.__dpmTestOpen?.(301));
  await page.waitForSelector(".details-title");
  await page.locator(".details-actions .btn", { hasText: "Выбрать раздачу" }).click();
  await page.waitForSelector(".source-dialog");
  // offline JacRed is unreachable: the dialog says so and offers a retry
  await waitFor("JacRed answer", async () => (await page.locator(".source-dialog .release-state").count()) > 0 || (await page.locator(".release-row").count()) > 0, 40_000);
  await shot("08_source_dialog");
  check("release search answers", (await page.locator(".source-dialog .release-state, .source-dialog .release-row").count()) > 0,
    (await page.locator(".source-dialog .release-state p, .release-row").first().textContent().catch(() => "")) ?? "");
  await page.locator(".source-dialog .btn", { hasText: "Своя раздача" }).click();
  await page.locator(".source-dialog input").fill("magnet:?xt=urn:btih:123");
  await page.locator(".source-dialog .btn", { hasText: "Добавить" }).click();
  check("a bad magnet is refused", (await page.locator(".source-dialog .form-error").textContent())?.includes("magnet"));
  await page.locator(".source-dialog input").fill(film);
  await shot("09_source_manual");
  await page.locator(".source-dialog .btn", { hasText: "Добавить" }).click();
  const plays = await waitFor("the film to play", async () => (await phase()) == "playing" && (await time()) > 2);
  check("film plays from the torrent", plays, `phase=${await phase()} t=${(await time()).toFixed(1)}`);
  check("a session folder holds the pieces", sessions().length == 1, sessions().join(", "));
  await page.mouse.move(600, 400);
  await page.waitForTimeout(400);
  await shot("10_player_torrent");
  const pills = await page.locator(".p-pill").allTextContents();
  check("voice-overs of the file", pills.some(p => p.includes("Дубляж")), pills.join(" | "));
  await page.locator(".p-pill", { hasText: "Дубляж" }).click();
  const voices = await page.locator(".player-panel .p-option .title").allTextContents();
  check("two voice-overs listed", voices.join(",") == "Дубляж,Оригинал", voices.join(","));
  await page.locator(".player-panel .p-option", { hasText: "Оригинал" }).click();
  await page.waitForTimeout(800);
  check("voice-over switched", await page.evaluate(() => document.querySelector(".player-video").audioTracks[1].enabled));
  await page.locator(".p-pill", { hasText: "Субтитры" }).click();
  const subs = await page.locator(".player-panel .p-option .title").allTextContents();
  check("subtitles from the torrent", subs.includes("rus") && subs.includes("Subs/English"), subs.join(","));
  await page.locator(".player-panel .p-option", { hasText: "rus" }).click();
  const cue = await waitFor("subtitle cues", () => page.evaluate(() => {
    const t = [...document.querySelector(".player-video").textTracks].find(x => x.mode == "showing");
    return !!t?.cues?.length && t.cues[0].text == "Проверка субтитров";
  }), 20_000);
  check("SRT shown as WebVTT", cue);
  await page.waitForTimeout(600);
  await shot("11_player_subtitles");
  // the external player gets the address and a title; the session stays for it
  const fake = path.join(userData, "vlc");
  const argsFile = path.join(userData, "player-args.txt");
  fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\n`, { mode: 0o755 });
  await page.evaluate(p => window.dpm.settings.set({ playerPath: p }), fake);
  await page.mouse.move(600, 420);
  await page.locator(".p-pill", { hasText: "Во внешнем" }).click();
  await waitFor("the external player", async () => (await phase()) == "external" && fs.existsSync(argsFile), 10_000);
  const passed = fs.existsSync(argsFile) ? fs.readFileSync(argsFile, "utf8").trim().split("\n") : [];
  check("external player gets the stream and the title", passed[0] == "--meta-title=Матрица" && /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/0\/stream\.mkv$/.test(passed[1] ?? ""), passed.join(" "));
  await shot("12_player_external");
  await page.locator(".player-state .btn", { hasText: "Смотреть здесь" }).click();
  check("back to the app's player", await waitFor("playback again", async () => (await phase()) == "playing" && (await time()) > 1, 20_000));
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  check("closing the player ends the session and its buffer", await waitFor("the buffer to go", async () => sessions().length == 0, 15_000), sessions().join(", "));
  // (a 40 s video counts as watched to the end, so the history shows the position rather than resume)
  const saved = await page.evaluate(async () => (await window.dpm.library.history()).find(h => h.movie.id == 301)?.positionSec ?? null);
  check("position saved for the film", saved != null && saved > 0, String(saved));

  // 2) a show: no file picker, the first episode starts, then the next one on its own; reopened, it
  //    goes on after the episode watched last
  await page.evaluate(m => window.dpm.torrent.attach(464963, m), show);
  await page.evaluate(() => window.__dpmTestPlay?.(464963));
  const subtitle = async () => (await page.locator(".player-subtitle").textContent().catch(() => "")) ?? "";
  const first = await waitFor("episode 1", async () => (await phase()) == "playing" && (await time()) > 1, 60_000);
  check("a show starts at its first episode, without the file picker", first && (await page.locator(".file-picker").count()) == 0 && (await subtitle()).includes("1 сезон · 1 серия"), await subtitle());
  await page.evaluate(() => { const v = document.querySelector(".player-video"); v.currentTime = v.duration - 1; });
  const next = await waitFor("episode 2", async () => (await subtitle()).includes("1 сезон · 2 серия") && (await time()) > 1, 40_000);
  check("next episode starts on its own", next, await subtitle());
  await page.mouse.move(600, 400);
  await page.locator(".p-pill", { hasText: "Серии" }).click();
  const episodes = await page.locator(".player-panel .p-option .title").allTextContents();
  check("episodes panel", episodes.join(",") == "1 серия,2 серия", episodes.join(","));
  await shot("13_player_episodes");
  await page.locator(".player-panel .p-option", { hasText: "1 серия" }).click();
  check("an episode picked in the panel plays", await waitFor("episode 1 again", async () => (await subtitle()).includes("1 сезон · 1 серия") && (await time()) > 1, 40_000), await subtitle());
  await waitFor("the episode to be saved", async () =>
    (await page.evaluate(() => window.dpm.library.history())).find(x => x.movie.id == 464963)?.lastEpisode == 1, 15_000);
  await page.keyboard.press("Escape");
  await waitFor("the player to close", async () => (await page.locator(".player").count()) == 0, 15_000);
  // a 12 s episode counts as watched to the end, so the show goes on with the next one
  await page.evaluate(() => window.__dpmTestPlay?.(464963));
  const resumed = await waitFor("the next episode", async () => (await phase()) == "playing" && (await time()) > 1, 60_000);
  check("reopened, the show goes on after the episode watched last", resumed && (await subtitle()).includes("1 сезон · 2 серия"), await subtitle());
  await shot("14_player_resumed");
  const mapped = await page.evaluate(() => window.dpm.torrent.mappings(464963));
  check("no numbers stored for the viewer", mapped.length == 0, JSON.stringify(mapped));
  await page.keyboard.press("Escape");

  // 3) AC3 sound (Chromium has no decoder for it): ffmpeg makes it AAC, the picture is copied
  const sound = () => page.evaluate(() => document.querySelector(".player-video")?.webkitAudioDecodedByteCount ?? 0);
  const ffmpegs = () => (process.platform == "linux" ? spawnSync("pgrep", ["-a", "ffmpeg"], { encoding: "utf8" }).stdout.split("\n").filter(l => l.includes("pipe:1")) : []);
  await page.evaluate(m => window.dpm.torrent.attach(326, m), silent);
  await page.evaluate(() => window.dpm.settings.set({ playerPath: "" }));
  await page.evaluate(() => window.__dpmTestPlay?.(326));
  const ac3 = await waitFor("AC3 sound to play", async () => (await phase()) == "playing" && (await time()) > 4 && (await sound()) > 0, 60_000);
  check("AC3 sound plays in the app's player", ac3, `phase=${await phase()} t=${(await time()).toFixed(1)} sound=${await sound()}`);
  check("through ffmpeg, without the no-sound notice", (await page.evaluate(() => document.querySelector(".player-video").src)).startsWith("blob:") && (await page.locator(".player-toast.warn").count()) == 0);
  await page.mouse.move(600, 400);
  await shot("15_player_ac3");
  await page.locator(".p-pill", { hasText: "Дубляж" }).click();
  const ac3Voices = await page.locator(".player-panel .p-option .title").allTextContents();
  check("AC3 voice-overs listed", ac3Voices.join(",") == "Дубляж,Оригинал", ac3Voices.join(","));
  const before = await sound();
  const at = await time();
  await page.locator(".player-panel .p-option", { hasText: "Оригинал" }).click();
  const switched = await waitFor("the other voice-over", async () => (await sound()) > before && (await time()) > at + 2 && (await page.locator(".p-pill", { hasText: "Оригинал" }).count()) == 1, 30_000);
  const maps = ffmpegs();
  check("AC3 voice-over switched where it was", switched && (await time()) < at + 15 && (process.platform != "linux" || (maps.length == 1 && maps[0].includes("0:a:1"))), `t=${at.toFixed(1)}→${(await time()).toFixed(1)} ${maps.join(" | ")}`);
  // the voice-over switch kept only what follows; before that a new ffmpeg starts
  await page.evaluate(() => (document.querySelector(".player-video").currentTime = 1));
  const back = await waitFor("playback after the seek back", async () => { const t = await time(); return t > 2 && t < 8; }, 30_000);
  check("a seek outside what is buffered plays from there", back && (await sound()) > before, `t=${(await time()).toFixed(1)}`);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await waitFor("ffmpeg to end", async () => ffmpegs().length == 0, 10_000);
  check("no ffmpeg left after the player closes", ffmpegs().length == 0, ffmpegs().join(" | "));

  // 4) a format Chromium cannot open at all (AVI, MPEG-4 Part 2): ffmpeg makes it H.264 and AAC
  await page.evaluate(m => window.dpm.torrent.attach(4374, m), old);
  await page.evaluate(() => window.__dpmTestPlay?.(4374));
  const avi = await waitFor("the AVI to play", async () => (await phase()) == "playing" && (await time()) > 2 && (await sound()) > 0, 60_000);
  const size = await page.evaluate(() => `${document.querySelector(".player-video")?.videoWidth}x${document.querySelector(".player-video")?.videoHeight}`);
  check("AVI plays in the app's player", avi && size == "640x360", `phase=${await phase()} t=${(await time()).toFixed(1)} ${size}`);
  await shot("16_player_avi");
  await page.keyboard.press("Escape");
  check("no session left", await waitFor("the buffer to go", async () => sessions().length == 0, 15_000), sessions().join(", "));
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
