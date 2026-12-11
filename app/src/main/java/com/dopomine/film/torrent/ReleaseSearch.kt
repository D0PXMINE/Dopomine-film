package com.dopomine.film.torrent

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.dopomine.film.appContainer
import com.dopomine.film.data.model.Movie
import com.dopomine.film.data.net.HttpStatusException
import com.dopomine.film.data.net.text
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject

internal data class Release(val title: String, val magnet: String, val description: String, val seeds: Int, val russian: Boolean)

internal fun releaseQuery(movie: Movie): String {
    val original = movie.originalTitle?.takeIf { it.isNotBlank() } ?: movie.title
    return "https://jac.red/api/v2.0/indexers/all/results".toHttpUrl().newBuilder()
        .addQueryParameter("Query", original)
        .addQueryParameter("title", movie.title)
        .addQueryParameter("title_original", original)
        .apply { movie.year?.let { addQueryParameter("year", it.toString()) } }
        .addQueryParameter("is_serial", if (movie.type.isSeries) "2" else "1").build().toString()
}

private fun JSONArray?.strings() = (0 until (this?.length() ?: 0)).mapNotNull { this?.optString(it)?.takeIf(String::isNotBlank) }

internal fun parseReleases(body: String): List<Release> {
    val rows = JSONObject(body).getJSONArray("Results")
    return (0 until rows.length()).mapNotNull { i ->
        val row = rows.optJSONObject(i) ?: return@mapNotNull null
        val magnet = row.optString("MagnetUri")
        val title = row.optString("Title")
        if (title.isBlank() || !Magnets.valid(magnet)) return@mapNotNull null
        val info = row.optJSONObject("info")
        val langs = row.optJSONArray("languages").strings()
        val seeds = row.optInt("Seeders", -1)
        val details = listOfNotNull(
            info?.optInt("quality")?.takeIf { it > 0 }?.let { "${it}p" },
            info?.optJSONArray("voices").strings().joinToString(", ").ifBlank { null },
            langs.joinToString("/").ifBlank { null },
            info?.optString("sizeName")?.takeIf(String::isNotBlank),
            seeds.takeIf { it >= 0 }?.let { "Сиды $it" },
        )
        Release(title, magnet, details.joinToString(" · "), seeds, langs.any { it.equals("rus", true) || it.equals("ru", true) })
    }.sortedWith(compareByDescending<Release> { it.seeds > 0 }.thenByDescending { it.russian }.thenByDescending { it.seeds })
        // Trackers list one release under different magnets (other trackers, names): keep the best-ranked row.
        .distinctBy { Magnets.infoHash(it.magnet) ?: it.magnet }
}

@Composable
internal fun ReleaseList(movie: Movie, select: (String) -> Unit) {
    val client = LocalContext.current.appContainer.httpClient
    var attempt by rememberSaveable(movie.id) { mutableIntStateOf(0) }
    var rows by remember(movie.id, attempt) { mutableStateOf<List<Release>?>(null) }
    var failure by remember(movie.id, attempt) { mutableStateOf<String?>(null) }
    LaunchedEffect(movie.id, attempt) {
        try {
            rows = withContext(Dispatchers.IO) { parseReleases(client.text(releaseQuery(movie))) }
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) {
            failure = if ((e as? HttpStatusException)?.code == 429) "Слишком много запросов. Повторите поиск позже."
                else "JacRed не ответил или вернул некорректный список."
        }
    }
    when {
        failure != null || rows?.isEmpty() == true -> Column {
            Text(failure ?: "Для этого тайтла раздач не найдено.")
            TextButton(onClick = { attempt++ }) { Text("Повторить поиск") }
        }
        rows == null -> Text("Ищем раздачи в JacRed…")
        else -> LazyColumn(Modifier.fillMaxWidth().heightIn(max = 360.dp)) {
            items(rows.orEmpty(), key = { it.magnet }) { row ->
                Column(Modifier.fillMaxWidth().clickable { select(row.magnet) }.padding(vertical = 10.dp)) {
                    Text(row.title, maxLines = 3, overflow = TextOverflow.Ellipsis)
                    Text(row.description, style = MaterialTheme.typography.bodySmall)
                }
                HorizontalDivider()
            }
        }
    }
}
