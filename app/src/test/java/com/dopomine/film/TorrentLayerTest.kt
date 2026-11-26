package com.dopomine.film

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
}
