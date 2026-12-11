package com.dopomine.film

import com.dopomine.film.player.*
import com.dopomine.film.torrent.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class TorrentLayerTest {
    @get:Rule val tmp = TemporaryFolder()
    @Test fun acceptsHashesAndRejectsBrokenMagnets() {
        assertTrue(Magnets.valid("magnet:?dn=x&xt=urn%3Abtih%3A" + "a".repeat(40)))
        assertTrue(Magnets.valid("magnet:?xt=urn:btih:" + "A".repeat(32)))
        assertTrue(Magnets.valid("magnet:?xt=urn:btmh:1220" + "c".repeat(64)))
        assertFalse(Magnets.valid("magnet:?xt=urn:btih:short"))
        assertFalse(Magnets.valid("https://example.org/?xt=urn:btih:" + "a".repeat(40)))
    }
    @Test fun removesOnlySessionFilesAndToleratesSecondCleanup() {
        val dir = tmp.newFolder("torrent-stream")
        dir.resolve("a/b").mkdirs()
        dir.resolve("a/b/0.piece").writeBytes(ByteArray(4096))
        val poster = tmp.newFile("poster")
        TorrentBuffer.clean(dir)
        TorrentBuffer.clean(dir)
        assertFalse(dir.exists())
        assertTrue(poster.exists())
    }
    @Test fun episodeNumbersFromPaths() {
        assertEquals(2 to 7, TorrentFile(0,"Show.S02E07.mkv",1,"").episode())
        assertEquals(3 to 12, TorrentFile(0,"Show 3x12.mp4",1,"").episode())
        assertNull(TorrentFile(0,"Pilot.mkv",1,"").episode())
    }
    @Test fun episodeNumbersPreferTheFileName() {
        // the pack's folder used to give every file S01E01
        assertEquals(1 to 5, episodeNumbers("Show.S01E01-E08.1080p/Show.S01E05.mkv"))
        assertEquals(1 to 5, episodeNumbers("[Group] Title - 05 [1080p].mkv"))
        assertEquals(1 to 5, episodeNumbers("[Group] Title - 05 - The Return [1080p].mkv"))
        assertEquals(2 to 12, episodeNumbers("Title S2/[Group] Title - 12v2 (1080p).mkv"))
        assertEquals(3 to 3, episodeNumbers("Kimetsu Season 3/[Group] Kimetsu - 03 [1080p].mkv"))
        assertEquals(2 to 7, episodeNumbers("Сезон 2/Название - 07.mkv"))
        assertNull(episodeNumbers("Movie - 2012 [1080p].mkv"))
        assertNull(episodeNumbers("Movie.1920x1080.x264.mkv"))
    }
    @Test fun episodeNumbersWithoutSeasonInTheName() {
        assertEquals(1 to 1, episodeNumbers("The Big Bang Theory/Season_01/01. Пилот.mkv"))
        assertEquals(1 to 2, episodeNumbers("The Big Bang Theory/Season_01/02. Теория квартирного хаоса.mkv"))
        assertEquals(2 to 10, episodeNumbers("Show/Сезон 2/10 - Title.mkv"))
        assertEquals(1 to 4, episodeNumbers("Show/Серия 4.mkv"))
        assertEquals(3 to 4, episodeNumbers("Show/Season 3/4 серия.avi"))
        assertEquals(1 to 7, episodeNumbers("Show/Show.E07.1080p.mkv"))
        assertEquals(1 to 9, episodeNumbers("[Group] Title 09 [1080p].mkv"))
        assertNull(episodeNumbers("Movie 2049 (2017).mkv"))
        assertNull(episodeNumbers("1917.2019.1080p.mkv"))
        assertNull(episodeNumbers("Title.1080p.WEB-DL.H.265.EAC3.mkv"))
    }
    @Test fun showsGetEveryVideoAsAnEpisode() {
        fun f(i: Int, name: String, size: Long = 100) = TorrentFile(i, name, size, "")
        val files = listOf(
            f(0, "Show/Season 2/Finale.mkv"), f(1, "Show/Season 1/10. Ten.mkv"), f(2, "Show/Season 1/2. Two.mkv"),
            f(3, "Show/Season 1/Pilot.mkv"), f(4, "Show/Sample/sample.mkv", 1), f(5, "Show/Season 1/2. Two.sample.mkv", 1),
            f(6, "Show/Season 1/2. Two.srt"),
        )
        val list = episodeList(files, emptyList(), series = true)
        assertEquals(listOf(1, 2), list.seasons.map { it.number })
        // numbered ones keep their numbers, "Pilot" follows them; the larger "2. Two" wins over its sample
        assertEquals(listOf(2 to "2. Two", 10 to "10. Ten", 11 to "Pilot"), list.seasons[0].episodes.map { it.number to it.title })
        assertEquals(2, list.seasons[0].episodes[0].stream.file.index)
        assertEquals(listOf(1 to "Finale"), list.seasons[1].episodes.map { it.number to it.title })
        // a film gets episodes only when it holds two numbered videos
        assertTrue(episodeList(listOf(f(0, "Movie (2010)/300.mkv")), emptyList(), series = false).seasons.isEmpty())
        assertTrue(episodeList(listOf(f(0, "Movie.mkv")), emptyList(), series = true).seasons.single().episodes.single().number == 1)
        assertEquals(listOf("1", "2", "10", "a2", "a10"), listOf("a10", "10", "2", "a2", "1").sortedWith(naturalOrder))
    }
    @Test fun infoHashIgnoresTrackersAndCase() {
        val hash = "A".repeat(40)
        assertEquals("a".repeat(40), Magnets.infoHash("magnet:?xt=urn:btih:$hash&tr=udp%3A%2F%2Fone"))
        assertEquals(Magnets.infoHash("magnet:?dn=x&xt=urn%3Abtih%3A$hash"), Magnets.infoHash("magnet:?xt=urn:btih:$hash"))
        assertNull(Magnets.infoHash("magnet:?xt=urn:btih:short"))
        // the base32 form of a hash is the same release
        assertEquals("b45bfccfcd5301e94af8500b1a1863415346a91a", Magnets.infoHash("magnet:?xt=urn:btih:WRN7ZT6NKMA6SSXYKAFRUGDDIFJUNKI2"))
    }
}
