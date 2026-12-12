// Pure logic shared with the Android app: run with `npm test` (bundled by esbuild, run by node --test).
import assert from "node:assert/strict";
import { test } from "node:test";
import { merge, valid, inSegment, skipRequest } from "../src/shared/segments";
import type { Movie, Segment } from "../src/shared/types";
import { stubMovie } from "../src/shared/types";
import { consensus, parseAniSkip, parseIntroDb, parseTheIntroDb, SkipLookup } from "../src/main/skip";
import { mapSeason, pickAnime, type AnimeEntry } from "../src/main/animeIds";
import { HttpError } from "../src/main/net";
import { cleanShikimori, normalize, where } from "../src/main/catalog";
import { parseReleases, releaseQuery } from "../src/main/releases";
import { command, findPlayer, playerName } from "../src/main/external";
import { decode } from "../src/main/torrent";
import type { TorrentFile } from "../src/shared/torrent";
import { defaultAudio, ffmpegArgs, parseProbe, planFor, TS_OFFSET } from "../src/shared/media";
import { Fmp4Splitter } from "../src/shared/fmp4";
import { assToVtt, episodeList, episodeNumbers, infoHash, naturalCompare, nextEpisode, placeOf, progressKey, srtToVtt, startEpisode, streamFor, subtitleLabel, validMagnet } from "../src/shared/torrent";

const hour = 3_600_000;
const seg = (kind: Segment["kind"], startMs: number, endMs: number | null, source = "x"): Segment => ({ kind, startMs, endMs, source });

test("AniSkip answer becomes intro, credits and recap", () => {
  const s = parseAniSkip(`{"found":true,"results":[{"interval":{"startTime":6.576,"endTime":96.576},"skipType":"op"},
    {"interval":{"startTime":1460,"endTime":1550},"skipType":"ed"},{"interval":{"startTime":0,"endTime":40},"skipType":"recap"}]}`);
  assert.deepEqual(s.map(x => x.kind), ["INTRO", "CREDITS", "RECAP"]);
  assert.equal(s[0].startMs, 6576);
  assert.equal(s[0].endMs, 96576);
});

test("TheIntroDB open ends: intro from the start, credits to the end", () => {
  const s = parseTheIntroDb(`{"tmdb_id":603,"type":"movie","intro":[{"start_ms":null,"end_ms":40000}],"credits":[{"start_ms":7726802,"end_ms":null}]}`);
  assert.deepEqual(s[0], seg("INTRO", 0, 40000, "TheIntroDB"));
  assert.deepEqual(s[1], seg("CREDITS", 7726802, null, "TheIntroDB"));
});

test("IntroDB honours no_intro and tolerates errors", () => {
  const s = parseIntroDb(`{"intro":{"start_ms":2500,"end_ms":58000},"recap":null,"outro":{"start_ms":3431000,"end_ms":3500000},"no_intro":true}`);
  assert.deepEqual(s.map(x => x.kind), ["CREDITS"]);
  assert.deepEqual(parseIntroDb(`{"error":"not found"}`), []);
  assert.deepEqual(parseAniSkip("garbage"), []);
});

test("AniSkip: the submission of the closest cut; an ending past a shorter cut is moved", () => {
  const text = `{"found":true,"results":[
    {"interval":{"startTime":10,"endTime":100},"skipType":"op","episodeLength":1420},
    {"interval":{"startTime":70,"endTime":160},"skipType":"op","episodeLength":1440.4},
    {"interval":{"startTime":1430,"endTime":1500},"skipType":"ed","episodeLength":1510}]}`;
  assert.equal(parseAniSkip(text, 1_440_000).find(x => x.kind == "INTRO")?.startMs, 70_000);
  const shorter = parseAniSkip(text, 1_420_000).find(x => x.kind == "CREDITS")!;
  assert.deepEqual([shorter.startMs, shorter.endMs], [1_340_000, 1_410_000]);
  assert.equal(parseAniSkip(text, 1_510_000).find(x => x.kind == "CREDITS")?.startMs, 1_430_000);
});

test("neighbouring episodes must agree on the intro", () => {
  const intro = (a: number, b: number) => seg("INTRO", a, b, "TheIntroDB");
  const agreed = consensus([intro(0, 90_000), intro(30_000, 120_000), intro(1_500, 91_000)])!;
  assert.deepEqual([agreed.startMs, agreed.endMs, agreed.source], [1_500, 91_000, "TheIntroDB, по соседним сериям"]);
  assert.equal(consensus([intro(0, 90_000), intro(30_000, 120_000)]), null);
  assert.equal(consensus([intro(0, 90_000)]), null);
});

test("an anime's first season is found by title and year", () => {
  const results: AnimeEntry[] = [
    { id: 1, kind: "ona", airedOn: "2020-06-01", episodes: 1, names: ["Jujutsu Kaisen PV"] },
    { id: 40748, kind: "tv", airedOn: "2020-10-03", episodes: 24, names: ["Jujutsu Kaisen", "Магическая битва"] },
    { id: 48561, kind: "movie", airedOn: "2021-12-24", episodes: 1, names: ["Jujutsu Kaisen 0", "Магическая битва 0"] },
    { id: 51009, kind: "tv", airedOn: "2023-07-06", episodes: 23, names: ["Jujutsu Kaisen 2nd Season", "Магическая битва 2"] },
  ];
  assert.equal(pickAnime({ title: "Магическая битва", year: 2020, series: true }, "Магическая битва", results), 40748);
  assert.equal(pickAnime({ title: "Магическая битва 0", year: 2021, series: false }, "Магическая битва 0", results), 48561);
  assert.equal(pickAnime({ title: "Магическая битва", year: 2016, series: true }, "Магическая битва", results), null);
});

test("seasons are mapped to MyAnimeList entries by episode counts", () => {
  const chain: AnimeEntry[] = [26, 7, 11, 11, 8].map((n, i) => ({ id: 100 + i, kind: "tv", airedOn: null, episodes: n }));
  const sizes = [26, 18, 11, 8];
  assert.deepEqual(mapSeason(chain, 0, 26, sizes), [100, 26]);
  assert.deepEqual(mapSeason(chain, 1, 7, sizes), [101, 7]);
  assert.deepEqual(mapSeason(chain, 1, 10, sizes), [102, 3]);
  assert.deepEqual(mapSeason(chain, 3, 8, sizes), [104, 8]);
  assert.equal(mapSeason(chain, 1, 3, [26, 20, 11, 8]), null);
  assert.deepEqual(mapSeason(chain, 3, 5, [26, 18, 11, 5]), [104, 5]);
  const airing: AnimeEntry[] = [{ id: 1, kind: "tv", airedOn: null, episodes: 24 }, { id: 2, kind: "tv", airedOn: null, episodes: 0 }];
  assert.deepEqual(mapSeason(airing, 1, 7, [24, 9]), [2, 7]);
  assert.deepEqual(mapSeason(chain, 0, 30, []), [101, 4]);
  assert.equal(mapSeason(chain, 1, 4, []), null);
});

/** Canned answers by address; anything else is a 404, as the databases answer for unknown titles. */
function fakeWeb(routes: Record<string, string>, asked: string[] = []) {
  return async (url: string) => {
    const u = decodeURIComponent(url);
    asked.push(u);
    const hit = Object.entries(routes).find(([k]) => u.includes(k));
    if (!hit) throw new HttpError(404, url);
    return hit[1];
  };
}

test("an anime without an ID is found on Shikimori and its season located", async () => {
  const asked: string[] = [];
  const lookup = new SkipLookup(fakeWeb({
    "/api/animes?limit=20&search=Клинок, рассекающий демонов": `[{"id":38000,"name":"Kimetsu no Yaiba","russian":"Клинок, рассекающий демонов","kind":"tv","episodes":26,"aired_on":"2019-04-06"}]`,
    "/api/animes/38000/related": `[{"relation":"Sequel","anime":{"id":40456,"kind":"movie","episodes":1,"aired_on":"2020-10-16"}},
      {"relation":"Sequel","anime":{"id":49926,"kind":"tv","episodes":7,"aired_on":"2021-10-10"}}]`,
    "/api/animes/49926/related": `[{"relation":"Sequel","anime":{"id":47778,"kind":"tv","episodes":11,"aired_on":"2021-12-05"}}]`,
    "/api/animes/38000": `{"id":38000,"kind":"tv","episodes":26,"aired_on":"2019-04-06"}`,
    "skip-times/47778/3?": `{"found":true,"results":[{"interval":{"startTime":95,"endTime":185},"skipType":"op","episodeLength":1440}]}`,
  }, asked));
  const got = await lookup.fetch({
    season: 2, episode: 10, durationMs: 1_440_000,
    anime: { title: "Клинок, рассекающий демонов", original: "鬼滅の刃", year: 2019, series: true },
    seasonSizes: [26, 18],
  });
  assert.deepEqual(got, [seg("INTRO", 95_000, 185_000, "AniSkip")]);
  assert.ok(asked.some(u => u.includes("skip-times/47778/3?") && u.includes("episodeLength=0")));
  assert.ok(!asked.some(u => u.includes("/api/animes/47778/related")));
});

test("a caught episode of a show gets the intro its episodes agree on", async () => {
  const lookup = new SkipLookup(fakeWeb({
    "imdb_id=tt1&season=1&episode=1": `{"intro":[{"start_ms":60000,"end_ms":100000}]}`,
    "imdb_id=tt1&season=1&episode=2": `{"intro":[{"start_ms":61000,"end_ms":101500}]}`,
    "imdb_id=tt1&season=1&episode=3": `{"intro":[{"start_ms":200000,"end_ms":240000}]}`,
  }));
  const got = await lookup.fetch({ imdbId: "tt1", season: 1, episode: null, durationMs: 2_700_000, series: true });
  assert.deepEqual([got[0]?.startMs, got[0]?.source, got.length], [61_000, "TheIntroDB, по соседним сериям", 1]);
  assert.deepEqual(await lookup.fetch({ imdbId: "tt1", season: null, episode: null, durationMs: 2_700_000, series: true }), []);
  const fifth = await lookup.fetch({ imdbId: "tt1", season: 1, episode: 5, durationMs: 2_700_000 });
  assert.equal(fifth[0]?.source, "TheIntroDB, по соседним сериям");
});

test("skip request: the file's numbers and the torrent's seasons", () => {
  const show: Movie = { ...stubMovie(1, "Клинок, рассекающий демонов"), type: "SERIES", genres: ["Аниме"], year: 2019, seasons: 4, imdbId: "tt9335498" };
  const seasons = [{ number: 1, episodes: 26 }, { number: 2, episodes: 18 }];
  const own = skipRequest(show, seasons, 1_440_000, 2, 10);
  assert.deepEqual([own.season, own.episode, own.seasonIndex, own.seasonSizes, own.anime?.title], [2, 10, 1, [26, 18], "Клинок, рассекающий демонов"]);
  // several seasons and a file without numbers: no season is assumed
  assert.equal(skipRequest(show, [], 1_440_000, null, null).season, null);
  // a single season needs no telling
  assert.equal(skipRequest({ ...show, seasons: 1 }, [], 1_440_000, null, null).season, 1);
  // a torrent that skips a season number gives no counts to line up with
  assert.deepEqual(skipRequest(show, [seasons[1]], 1_440_000, 2, 3).seasonSizes, []);
});

test("merge takes the first plausible source per kind", () => {
  const merged = merge(1_560_000, [seg("INTRO", 1000, 89000, "TheIntroDB")], [seg("INTRO", 6000, 96000, "AniSkip"), seg("CREDITS", 1_460_000, 1_550_000, "AniSkip")]);
  assert.deepEqual(merged.map(x => x.source), ["TheIntroDB", "AniSkip"]);
});

test("implausible segments are dropped or clamped", () => {
  assert.equal(valid(seg("CREDITS", 600_000, null), hour), null);
  assert.equal(valid(seg("INTRO", 0, 3000), hour), null);
  assert.equal(valid(seg("INTRO", 0, 600_000), hour), null);
  assert.equal(valid(seg("CREDITS", 3_300_000, 4_000_000), hour)?.endMs, hour);
  assert.equal(merge(hour, [seg("INTRO", 0, 600_000, "bad")], [seg("INTRO", 30_000, 90_000, "good")])[0].source, "good");
  assert.ok(inSegment(seg("INTRO", 10_000, 70_000), 10_000, hour));
  assert.ok(!inSegment(seg("INTRO", 10_000, 70_000), 69_500, hour));
});

test("Shikimori markup becomes plain text", () => {
  assert.equal(
    cleanShikimori("Ремейк «[anime=121]Стальной алхимик[/anime]».\n\nСкучающий [[Синигами]] Рюк [リューク] бросает тетрадь. Детектив [character=71]L[/character] и [[Ягами|Лайт]]."),
    "Ремейк «Стальной алхимик».\nСкучающий Синигами Рюк бросает тетрадь. Детектив L и Лайт.",
  );
  assert.equal(cleanShikimori("[i]Нет[/i]"), null);
});

test("catalog queries match the Android app", () => {
  const [sql, args] = where({ kind: "FILMS", sort: "RATING", genre: "Комедия", yearFrom: 2000 });
  assert.ok(sql.startsWith("type = 0"));
  assert.ok(sql.includes("kp_votes >= ?"));
  assert.ok(sql.includes("duration >= 40"));
  assert.deepEqual(args, [2, 2000, 20000, 2 ** 18]);
  assert.ok(where({ kind: "ANIME", sort: "TREND" })[0].includes(`(genres & ${2 ** 12}) != 0`));
  assert.equal(normalize("Ёлки-палки: 2!"), "елки палки 2");
});

// ---- torrents (the same cases as the Android app's TorrentLayerTest and ReleaseSearchTest) ----

const HASH = "c9e15763f722f23e98a29decdfae341b98d53056";
const file = (index: number, name: string, size = 1): TorrentFile => ({ index, name, size, url: `http://127.0.0.1:1/t/${index}/stream` });

test("magnets: a valid hash is required, trackers and case do not matter", () => {
  assert.ok(validMagnet(`magnet:?xt=urn:btih:${HASH}&dn=x`));
  assert.ok(validMagnet("magnet:?dn=x&xt=urn:btih:MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U"));
  assert.ok(!validMagnet("magnet:?xt=urn:btih:123"));
  assert.ok(!validMagnet(`https://example.com/?xt=urn:btih:${HASH}`));
  assert.ok(!validMagnet(`magnet:?xt=urn:btih:${HASH}&dn=${"x".repeat(17000)}`));
  assert.equal(infoHash(`magnet:?xt=urn:btih:${HASH.toUpperCase()}&tr=udp://a`), HASH);
  assert.equal(infoHash(`magnet:?tr=udp://b&xt=urn%3Abtih%3A${HASH}`), HASH);
  // the base32 form of a hash is the same release
  assert.equal(infoHash("magnet:?xt=urn:btih:WRN7ZT6NKMA6SSXYKAFRUGDDIFJUNKI2"), "b45bfccfcd5301e94af8500b1a1863415346a91a");
  assert.equal(infoHash("magnet:?xt=urn:btih:short"), null);
});

test("JacRed: seeded first, then Russian, then by seeds; one row per hash", () => {
  const magnet = (h: string, tr = "") => `magnet:?xt=urn:btih:${h.repeat(40).slice(0, 40)}${tr}`;
  const rows = parseReleases(JSON.stringify({ Results: [
    { Title: "Dead", MagnetUri: magnet("a"), Seeders: 0, languages: ["rus"] },
    { Title: "Eng", MagnetUri: magnet("b"), Seeders: 100, languages: ["eng"], info: { quality: 2160, sizeName: "40 GB" } },
    { Title: "Rus", MagnetUri: magnet("c"), Seeders: 5, languages: ["rus"], info: { quality: 1080, voices: ["Дубляж", "LostFilm"] } },
    { Title: "Many", MagnetUri: magnet("d", "&tr=x"), Seeders: 40, languages: ["rus"] },
    { Title: "Many again", MagnetUri: magnet("d", "&tr=y"), Seeders: 30, languages: ["rus"] },
    { Title: "", MagnetUri: magnet("e"), Seeders: 9 },
    { Title: "Bad", MagnetUri: "magnet:?xt=urn:btih:zz", Seeders: 9 },
  ] }));
  assert.deepEqual(rows.map(r => r.title), ["Many", "Rus", "Eng", "Dead"]);
  assert.equal(rows[1].description, "1080p · Дубляж, LostFilm · rus · Сиды 5");
  assert.equal(rows[2].description, "2160p · eng · 40 GB · Сиды 100");
  assert.throws(() => parseReleases("{}"));
  const q = new URL(releaseQuery({ ...stubMovie(1, "Матрица"), originalTitle: "The Matrix", year: 1999 }));
  assert.deepEqual([q.searchParams.get("Query"), q.searchParams.get("title"), q.searchParams.get("year"), q.searchParams.get("is_serial")], ["The Matrix", "Матрица", "1999", "1"]);
  assert.equal(new URL(releaseQuery({ ...stubMovie(2, "Тьма"), type: "SERIES" })).searchParams.get("Query"), "Тьма");
});

test("episode numbers prefer the file name over the folder", () => {
  assert.deepEqual(episodeNumbers("Show.S01E01-E08/Show.S01E05.1080p.mkv"), [1, 5]);
  assert.deepEqual(episodeNumbers("Show/Season 2/Show.2x07.mkv"), [2, 7]);
  assert.deepEqual(episodeNumbers("Show.S03/[Group] Show - 05 [1080p].mkv"), [3, 5]);
  assert.deepEqual(episodeNumbers("Сезон 2/Шоу - 12v2.mkv"), [2, 12]);
  assert.deepEqual(episodeNumbers("[Group] Title - 07.mkv"), [1, 7]);
  assert.deepEqual(episodeNumbers("Show.S02E03/video.mkv"), [2, 3]);
  assert.equal(episodeNumbers("Movie.2019.1080p.mkv"), null);
  assert.equal(episodeNumbers("Title - Part One.mkv"), null);
});

test("episode numbers without a season in the name", () => {
  assert.deepEqual(episodeNumbers("The Big Bang Theory/Season_01/01. Пилот.mkv"), [1, 1]);
  assert.deepEqual(episodeNumbers("The Big Bang Theory/Season_01/02. Теория квартирного хаоса.mkv"), [1, 2]);
  assert.deepEqual(episodeNumbers("Show/Сезон 2/10 - Title.mkv"), [2, 10]);
  assert.deepEqual(episodeNumbers("Show/Серия 4.mkv"), [1, 4]);
  assert.deepEqual(episodeNumbers("Show/Season 3/4 серия.avi"), [3, 4]);
  assert.deepEqual(episodeNumbers("Show/Show.E07.1080p.mkv"), [1, 7]);
  assert.deepEqual(episodeNumbers("[Group] Title 09 [1080p].mkv"), [1, 9]);
  assert.equal(episodeNumbers("Movie 2049 (2017).mkv"), null);
  assert.equal(episodeNumbers("1917.2019.1080p.mkv"), null);
  assert.equal(episodeNumbers("Title.1080p.WEB-DL.H.265.EAC3.mkv"), null);
});

test("a show gets every video as an episode and starts where it was left", () => {
  const f = (i: number, name: string, size = 100): TorrentFile => ({ index: i, name, size, url: "" });
  const files = [f(0, "Show/Season 2/Finale.mkv"), f(1, "Show/Season 1/10. Ten.mkv"), f(2, "Show/Season 1/2. Two.mkv"),
    f(3, "Show/Season 1/Pilot.mkv"), f(4, "Show/Sample/sample.mkv", 1), f(5, "Show/Season 1/2. Two.sample.mkv", 1), f(6, "Show/Season 1/2. Two.srt")];
  const list = episodeList(files, []);
  // numbered ones keep their numbers, "Pilot" follows them; the larger "2. Two" wins over its sample
  assert.deepEqual(list.map(s => [s.number, s.episodes.map(e => [e.number, e.file.index])]), [[1, [[2, 2], [10, 1], [11, 3]]], [2, [[1, 0]]]]);
  assert.deepEqual(placeOf(list, files[3]), [1, 11]);
  assert.equal(startEpisode(list, null)?.file.index, 2);
  assert.equal(startEpisode(list, { season: 1, episode: 10, finished: false })?.file.index, 1);
  assert.equal(startEpisode(list, { season: 1, episode: 11, finished: true })?.file.index, 0);
  assert.equal(startEpisode(list, { season: 2, episode: 1, finished: true })?.file.index, 0);
  assert.equal(startEpisode(list, { season: 5, episode: 1, finished: false })?.file.index, 2);
  // specials (season 0) are not where a show starts
  assert.equal(startEpisode(episodeList([f(0, "S00E01.mkv"), f(1, "S01E01.mkv")], []), null)?.file.index, 1);
  // a film gets episodes only when it holds two numbered videos
  assert.deepEqual(episodeList([f(0, "Movie (2010)/300.mkv")], [], false), []);
  assert.deepEqual(episodeList([f(0, "Movie.mkv")], []).map(s => s.episodes.map(e => e.number)), [[1]]);
  assert.deepEqual(["a10", "10", "2", "a2", "1"].sort(naturalCompare), ["1", "2", "10", "a2", "a10"]);
});

test("episode list: mappings win, one file per number, seasons in order", () => {
  const files = [file(0, "S/Show.S02E01.mkv"), file(1, "S/Show.S01E02.mkv"), file(2, "S/Show.S01E01.mkv"), file(3, "S/extra.mkv"), file(4, "S/Show.S01E01.srt"), file(5, "S/Show.S01E02.copy.mkv")];
  const list = episodeList(files, [{ fileIndex: 3, season: 1, episode: 3 }]);
  assert.deepEqual(list.map(s => [s.number, s.episodes.map(e => [e.number, e.file.index])]), [[1, [[1, 2], [2, 1], [3, 3]]], [2, [[1, 0]]]]);
  assert.equal(nextEpisode(list, 1, 3)?.file.index, 0);
  assert.equal(nextEpisode(list, 2, 1), null);
  assert.equal(nextEpisode(list, null, null), null);
});

test("subtitles: by name or episode, all of them for a single video", () => {
  const files = [file(0, "Show.S01E01.mkv"), file(1, "Show.S01E02.mkv"), file(2, "Subs/Show.S01E01.rus.srt"), file(3, "Show.S01E02.ass"), file(4, "Show.S01E01.eng.srt"), file(5, "notes.txt")];
  assert.deepEqual(streamFor(files[0], files).subtitles.map(f => f.index), [2, 4]);
  assert.deepEqual(streamFor(files[1], files).subtitles.map(f => f.index), [3]);
  const film = [file(0, "Film/Film.mkv"), file(1, "Film/Subs/Forced.srt"), file(2, "Film/Film.eng.srt")];
  assert.deepEqual(streamFor(film[0], film).subtitles.map(f => f.index), [1, 2]);
  assert.equal(subtitleLabel(film[2], film[0]), "eng");
  assert.equal(subtitleLabel(film[1], film[0]), "Subs/Forced");
});

test("progress keys: episode numbers, a lone video as the film, else the file name", () => {
  const one = [file(0, "Film.mkv"), file(1, "Film.srt")];
  assert.equal(progressKey(one[0], null, one), "movie");
  const two = [file(0, "a.mkv"), file(1, "b.mkv")];
  assert.equal(progressKey(two[1], null, two), "file:b.mkv");
  assert.equal(progressKey(two[1], [2, 5], two), "s2e5");
});

test("SRT and ASS become WebVTT", () => {
  assert.equal(srtToVtt("\uFEFF1\r\n00:00:01,500 --> 00:00:03,000\r\n{\\an8}Привет\r\n\r\n2\r\n00:01:02,05 --> 00:01:04,100\r\nВ 10:30:00,5 встреча\r\n"),
    "WEBVTT\n\n1\n00:00:01.500 --> 00:00:03.000\nПривет\n\n2\n00:01:02.050 --> 00:01:04.100\nВ 10:30:00,5 встреча\n");
  const ass = `[Script Info]\nTitle: x\n\n[V4+ Styles]\nFormat: Name, Fontname\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n` +
    `Dialogue: 0,0:00:05.20,0:00:07.00,Default,,0,0,0,,{\\i1}Первая,\\Nстрока <b>\n` +
    `Dialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,Раньше\nComment: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,нет\n`;
  assert.equal(assToVtt(ass), "WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nРаньше\n\n00:00:05.200 --> 00:00:07.000\nПервая,\nстрока &lt;b&gt;\n");
});

test("subtitle files in UTF-8 or Windows-1251", () => {
  assert.equal(decode(Buffer.from("Привет", "utf8")), "Привет");
  assert.equal(decode(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])), "Привет");
  assert.equal(decode(Buffer.from([0xff, 0xfe, 0x1f, 0x04, 0x40, 0x04])), "Пр");
});

test("external player: found where it is installed, given the title", () => {
  const env = { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", PATH: "" };
  const vlc = "C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe";
  assert.deepEqual(findPlayer("win32", env, f => f == vlc), { name: "VLC", path: vlc });
  assert.equal(findPlayer("win32", env, () => false), null);
  assert.deepEqual(findPlayer("darwin", {}, f => f == "/Applications/IINA.app"), { name: "IINA", path: "/Applications/IINA.app" });
  assert.deepEqual(findPlayer("linux", { PATH: "/nonexistent:/opt/bin" }, f => f == "/opt/bin/mpv"), { name: "mpv", path: "/opt/bin/mpv" });
  assert.deepEqual(findPlayer("win32", { PATH: "C:\\bin;D:\\Tools" }, f => f == "D:\\Tools\\mpv.exe"), { name: "mpv", path: "D:\\Tools\\mpv.exe" });
  assert.equal(playerName("C:\\Tools\\mpc-hc64.exe"), "MPC-HC");
  assert.equal(playerName("/usr/bin/celluloid"), "Celluloid");
  const url = "http://127.0.0.1:5/x/0/stream.mkv";
  assert.deepEqual(command({ name: "VLC", path: vlc }, url, "Матрица", "win32"), [vlc, ["--meta-title=Матрица", url]]);
  assert.deepEqual(command({ name: "mpv", path: "/usr/bin/mpv" }, url, "Тьма", "linux"), ["/usr/bin/mpv", ["--force-media-title=Тьма", url]]);
  assert.deepEqual(command({ name: "VLC", path: "/Applications/VLC.app" }, url, "T", "darwin"), ["/Applications/VLC.app/Contents/MacOS/VLC", ["--meta-title=T", url]]);
  assert.deepEqual(command({ name: "Infuse", path: "/Applications/Infuse.app" }, url, "T", "darwin"), ["open", ["-a", "/Applications/Infuse.app", url]]);
});

const PROBE = `Input #0, matroska,webm, from 'http://127.0.0.1:5000/stream/0':
  Metadata:
    ENCODER         : Lavf60.16.100
  Duration: 00:42:10.50, start: -0.005000, bitrate: 984 kb/s
  Chapters:
    Chapter #0:0: start 0.000000, end 90.000000
      Metadata:
        title           : Заставка
  Stream #0:0: Video: h264 (High), yuv420p(tv, bt709, progressive), 1920x1080 [SAR 1:1 DAR 16:9], 23.98 fps, 23.98 tbr, 1k tbn (default)
    Metadata:
      DURATION        : 00:42:10.500000000
  Stream #0:1(rus): Audio: ac3, 48000 Hz, 5.1(side), fltp, 384 kb/s (default)
    Metadata:
      title           : 01. Дубляж (Пифагор)
  Stream #0:2(eng): Audio: dts (DTS), 48000 Hz, 5.1(side), fltp, 1536 kb/s
    Metadata:
      title           : Оригинал
  Stream #0:3(eng): Subtitle: subrip
  Stream #0:4: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 600x882, 90k tbr, 90k tbn (attached pic)
    Metadata:
      filename        : cover.jpg
At least one output file must be specified
`;

test("ffmpeg's stream list: container, duration, picture and every voice-over", () => {
  const info = parseProbe(PROBE)!;
  assert.equal(info.container, "matroska,webm");
  assert.equal(info.duration, 42 * 60 + 10.5);
  assert.equal(info.start, -0.005);
  assert.deepEqual(info.video, { codec: "h264", profile: "High", pixFmt: "yuv420p", width: 1920, height: 1080 });
  assert.deepEqual(info.audio.map(a => [a.index, a.codec, a.language, a.title, a.channels, a.default]), [
    [0, "ac3", "rus", "01. Дубляж (Пифагор)", "5.1(side)", true],
    [1, "dts", "eng", "Оригинал", "5.1(side)", false],
  ]);
  assert.equal(defaultAudio(info), 0);
  assert.equal(parseProbe("http://x: Connection refused"), null);
});

test("ffmpeg plays only what Chromium cannot", () => {
  const all = () => true;
  const info = parseProbe(PROBE)!;
  // AC3: the picture is copied, the sound made AAC
  assert.deepEqual(planFor(info, 0, all), { mode: "ffmpeg", video: "copy", type: 'video/mp4; codecs="avc1.640033,mp4a.40.2"' });
  const aac = { ...info, audio: info.audio.map(a => ({ ...a, codec: "aac" })) };
  assert.deepEqual(planFor(aac, 1, all), { mode: "native" });
  assert.equal(planFor(aac, 1, all, true).mode, "ffmpeg");
  // a picture Chromium cannot show, or one it failed on, is made H.264
  const hevc = { ...aac, video: { ...aac.video!, codec: "hevc", pixFmt: "yuv420p10le" } };
  assert.deepEqual(planFor(hevc, 0, t => !t.includes("hvc1")), { mode: "ffmpeg", video: "encode", type: 'video/mp4; codecs="avc1.640033,mp4a.40.2"' });
  assert.deepEqual(planFor(hevc, 0, all), { mode: "native" });
  assert.deepEqual(planFor({ ...hevc, audio: info.audio }, 0, all), { mode: "ffmpeg", video: "copy", type: 'video/mp4; codecs="hvc1.2.4.L153.B0,mp4a.40.2"' });
  assert.equal((planFor(aac, 0, all, true, true) as { video: string }).video, "encode");
  const avi = { ...aac, container: "avi", video: { ...aac.video!, codec: "mpeg4", profile: "Advanced Simple Profile" } };
  assert.equal((planFor(avi, 0, all) as { video: string }).video, "encode");
  const radio = { ...info, video: null };
  assert.deepEqual(planFor(radio, 1, all), { mode: "ffmpeg", video: "none", type: 'audio/mp4; codecs="mp4a.40.2"' });
});

test("ffmpeg's fragments keep the file's timestamps", () => {
  const args = ffmpegArgs("http://127.0.0.1:5000/stream/0", 61.5, 1, "copy", "hevc");
  const at = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(at("-ss"), "61.500");
  assert.ok(args.indexOf("-ss") < args.indexOf("-i") && args.indexOf("-copyts") < args.indexOf("-i"));
  assert.deepEqual(args.filter((a, i) => args[i - 1] == "-map"), ["0:v:0", "0:a:1"]);
  assert.equal(at("-tag:v"), "hvc1");
  assert.equal(at("-output_ts_offset"), String(TS_OFFSET));
  assert.match(at("-movflags"), /frag_discont/);
  assert.equal(args.at(-1), "pipe:1");
  const encoded = ffmpegArgs("u", 0, null, "encode", "mpeg4");
  assert.ok(!encoded.includes("-ss") && !encoded.includes("-c:a"));
  assert.equal(encoded[encoded.indexOf("-c:v") + 1], "libx264");
  assert.equal(encoded[encoded.indexOf("-vf") + 1], "scale=-2:'min(1080,ih)'");
});

test("fragmented MP4 is cut into whole pieces however it arrives", () => {
  const box = (type: string, body: number, big = false) => {
    const size = body + (big ? 16 : 8);
    const b = new Uint8Array(size);
    const v = new DataView(b.buffer);
    if (big) {
      v.setUint32(0, 1);
      v.setBigUint64(8, BigInt(size));
    } else v.setUint32(0, size);
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    b.fill(type.charCodeAt(0), big ? 16 : 8);
    return b;
  };
  const parts = [box("ftyp", 20), box("moov", 700), box("moof", 90), box("mdat", 3_000_000, true), box("moof", 90), box("mdat", 500)];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (all.set(p, at), at + p.length), 0);
  for (const step of [1, 7, 4096, all.length]) {
    const s = new Fmp4Splitter();
    const out: Uint8Array[] = [];
    for (let i = 0; i < all.length; i += step) out.push(...s.push(all.subarray(i, i + step)));
    assert.deepEqual(out.map(p => p.length), [28 + 708, 98 + 3_000_016, 98 + 508], `step ${step}`);
    assert.equal(String.fromCharCode(...out[1].subarray(102, 106)), "mdat");
  }
  assert.throws(() => new Fmp4Splitter().push(new Uint8Array([0, 0, 0, 2, 109, 111, 111, 118])));
});
