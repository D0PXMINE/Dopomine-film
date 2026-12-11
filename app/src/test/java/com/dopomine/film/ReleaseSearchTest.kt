package com.dopomine.film

import com.dopomine.film.data.model.ContentType
import com.dopomine.film.data.model.Movie
import com.dopomine.film.torrent.parseReleases
import com.dopomine.film.torrent.releaseQuery
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class ReleaseSearchTest {
    @Test fun passesCardFieldsAndLampaType() {
        val film = Movie(1, "Тест & фильм", "Test + Film", 2024)
        val url = releaseQuery(film).toHttpUrl()
        assertEquals(film.title, url.queryParameter("title"))
        assertEquals(film.originalTitle, url.queryParameter("Query"))
        assertEquals("2024", url.queryParameter("year"))
        assertEquals("1", url.queryParameter("is_serial"))
        assertEquals("2", releaseQuery(film.copy(type = ContentType.SERIES)).toHttpUrl().queryParameter("is_serial"))
    }

    @Test fun filtersInvalidRowsAndPrefersAvailableRussianTracks() {
        val a = "magnet:?xt=urn:btih:" + "a".repeat(40)
        val b = "magnet:?xt=urn:btih:" + "b".repeat(40)
        val rows = parseReleases("""{"Results":[
          {"Title":"EN","MagnetUri":"$a","Seeders":90},
          {"Title":"RU","MagnetUri":"$b","Seeders":2,"languages":["rus"],"info":{"voices":["Дубляж"],"quality":1080}},
          {"Title":"Copy","MagnetUri":"$b"},{"Title":"Broken","MagnetUri":"magnet:?bad"}]}""")
        assertEquals(listOf("RU", "EN"), rows.map { it.title })
        assertTrue(rows.first().description.contains("Дубляж"))
        assertTrue(parseReleases("""{"Results":[]}""").isEmpty())
        // one release from two trackers is one row, the better-seeded one
        val c = "magnet:?xt=urn:btih:" + "c".repeat(40)
        val same = parseReleases("""{"Results":[
          {"Title":"Few","MagnetUri":"$c&tr=udp%3A%2F%2Fa","Seeders":1},
          {"Title":"Many","MagnetUri":"$c&tr=udp%3A%2F%2Fb","Seeders":40}]}""")
        assertEquals(listOf("Many"), same.map { it.title })
    }
}
