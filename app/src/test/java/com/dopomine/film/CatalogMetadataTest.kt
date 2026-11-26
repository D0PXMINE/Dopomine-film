package com.dopomine.film

import androidx.media3.common.util.UnstableApi
import com.dopomine.film.data.catalog.ShikimoriClient
import com.dopomine.film.data.catalog.WikiClient
import com.dopomine.film.data.net.Http
import com.dopomine.film.player.skip.SegmentKind
import com.dopomine.film.player.skip.AnimeTitle
import com.dopomine.film.player.skip.SkipRequest
import com.dopomine.film.player.skip.SkipSegmentsProvider
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.nio.file.Files

@UnstableApi
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class CatalogMetadataTest {
    @Test
    fun descriptionsAnswerToTheNamedApp() = runBlocking {
        assumeTrue(System.getProperty("dpm.online") == "true")
        val named = Http.client(Files.createTempDirectory("http").toFile())
        val wiki = WikiClient(named).summary("Матрица (фильм)")
        println("wiki: ${wiki?.take(120)}")
        assertTrue(wiki != null && wiki.length > 100)
        val anime = ShikimoriClient(named).description(52991)
        println("shikimori: ${anime?.take(120)}")
        assertTrue(anime != null && "[character" !in anime)
    }

    // ---- intro skipping -------------------------------------------------------------------------

    @Test
    fun introDatabasesAnswer() = runBlocking {
        assumeTrue(System.getProperty("dpm.online") == "true")
        // named to the open APIs as the app is (Shikimori asks it of its users)
        val provider = SkipSegmentsProvider(Http.client(kotlin.io.path.createTempDirectory("dpm-http").toFile()))
        val got = provider.fetch(SkipRequest("tt0944947", null, 1, 3, 3_440_000)) { println(it) }
        println("GoT s1e3: $got")
        assertTrue(got.any { it.kind == SegmentKind.INTRO && it.endMs!! in 60_000..140_000 })
        val frieren = provider.fetch(SkipRequest(null, 52991, 1, 2, 1_560_000)) { println(it) }
        println("Frieren e2: $frieren")
        assertEquals("AniSkip", frieren.first { it.kind == SegmentKind.INTRO }.source)
        val matrix = provider.fetch(SkipRequest("tt0133093", null, null, null, 8_160_000)) { println(it) }
        println("Matrix: $matrix")
        assertTrue(matrix.isNotEmpty())
        // no MyAnimeList ID in the catalog: found on Shikimori, the season located by episode counts
        val demonSlayer = provider.fetch(
            SkipRequest(
                null, null, 2, 10, 1_440_000,
                anime = AnimeTitle("Клинок, рассекающий демонов", null, 2019, true),
                seasonSizes = listOf(26, 18),
            ),
        ) { println(it) }
        println("Demon Slayer s2e10: $demonSlayer")
        assertTrue(demonSlayer.any { it.kind == SegmentKind.INTRO && it.source.startsWith("AniSkip") })
    }
}
