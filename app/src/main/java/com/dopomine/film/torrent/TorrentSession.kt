package com.dopomine.film.torrent

import android.content.Context
import kotlinx.coroutines.*
import java.io.File
import java.net.URI
import java.net.URLDecoder
import java.util.UUID

object TorrentBuffer {
    private var startup: Deferred<Unit>? = null
    fun startCleanup(context: Context) {
        val base = File(context.cacheDir, "torrent-stream")
        startup = CoroutineScope(Dispatchers.IO).async { clean(base) }
    }
    fun clean(directory: File) {
        if (directory.exists() && !directory.deleteRecursively()) error("Не удалось очистить буфер")
    }
    suspend fun open(context: Context): File {
        startup?.await()
        val dir = File(context.cacheDir, "torrent-stream/${UUID.randomUUID()}")
        check(dir.mkdirs()) { "Не удалось создать папку буфера" }
        return dir
    }
}

object Magnets {
    private val hash = Regex("(?i)urn:btih:([0-9a-f]{40}|[a-z2-7]{32})|urn:btmh:1220[0-9a-f]{64}")
    fun valid(text: String): Boolean = runCatching {
        val uri = URI(text)
        uri.scheme.equals("magnet", true) && text.length <= 16384 &&
            uri.rawSchemeSpecificPart.removePrefix("?").split('&').any {
                it.substringBefore('=').equals("xt", true) &&
                    hash.matches(URLDecoder.decode(it.substringAfter('=', ""), "UTF-8"))
            }
    }.getOrDefault(false)

    /** The info hash in hex, lowercased: the same release listed with other trackers, names or a
     *  base32 hash is one row. A v2 (btmh) magnet gives its multihash. */
    fun infoHash(text: String): String? = runCatching {
        URI(text).rawSchemeSpecificPart.removePrefix("?").split('&').firstNotNullOfOrNull {
            if (!it.substringBefore('=').equals("xt", true)) null
            else URLDecoder.decode(it.substringAfter('=', ""), "UTF-8").takeIf { hash.matches(it) }?.lowercase()
        }?.let { urn ->
            val value = urn.substringAfterLast(':')
            if (urn.startsWith("urn:btmh:") || value.length == 40) value
            else value.map { BASE32.indexOf(it).toString(2).padStart(5, '0') }.joinToString("")
                .chunked(4).joinToString("") { it.toInt(2).toString(16) }
        }
    }.getOrNull()

    private const val BASE32 = "abcdefghijklmnopqrstuvwxyz234567"
}

private val seasonEpisode = Regex("(?i)(?:s(\\d{1,3})[ ._-]*e(\\d{1,4})|(?<!\\d)(\\d{1,2})x(\\d{1,3})(?!\\d))")
/** "[Group] Title - 05 [1080p].mkv", "Title - 12v2.mkv": episodes numbered within one season, as anime releases do. */
private val dashEpisode = Regex("\\s[-–]\\s(\\d{1,3})(?:v\\d)?(?=\\s*(?:[\\[(.]|[-–]\\s|$))")
/** "Title S2/", "Season 3/", "Season_01/", "Сезон 2/" in the folders above such a file. */
private val folderSeason = Regex("(?iu)(?:season|сезон)[ ._-]*(\\d{1,2})(?!\\d)|(?<![a-z0-9])s(\\d{1,2})(?![0-9e])")
/** "Show.E05.mkv", "Episode 5", "Серия 5", "5 серия". */
private val namedEpisode = Regex("(?iu)(?<![\\p{L}\\d])(?:e|ep|episode|серия|эпизод)[ ._-]*(\\d{1,4})(?!\\d)|(?<!\\d)(\\d{1,4})[ ._-]*(?:серия|эпизод)")
/** "01. Пилот.mkv", "01 - Pilot.mkv", "001.mkv": the number the name starts with. */
private val leadingEpisode = Regex("^(\\d{1,3})(?=[ ._)\\]-]|$)")
/** "[Group] Title 05 [1080p].mkv", "Title 05.mkv": a number alone at the end of the name. */
private val trailingEpisode = Regex("(?<=[\\s_])(\\d{1,3})(?:v\\d)?(?=\\s*(?:[\\[(]|$))")

/** Season and episode from a path inside a torrent: the file name first, since a pack's folder
 * ("Show.S01E01-E08/") would give every file the same numbers; then the whole path. A name with only
 * an episode number ("Season_01/01. Пилот.mkv") takes its season from the folders, or season 1. */
fun episodeNumbers(path: String): Pair<Int, Int>? {
    val base = path.substringAfterLast('/')
    for (text in listOf(base, path)) {
        val hit = seasonEpisode.find(text) ?: continue
        val numbers = hit.groupValues.drop(1).mapNotNull(String::toIntOrNull)
        return numbers[0] to numbers[1]
    }
    val stem = base.substringBeforeLast('.')
    val episode = (dashEpisode.find(base) ?: namedEpisode.find(stem) ?: leadingEpisode.find(stem) ?: trailingEpisode.find(stem))
        ?.groupValues?.drop(1)?.firstNotNullOfOrNull(String::toIntOrNull)?.takeIf { it > 0 } ?: return null
    return (seasonOfFolder(path) ?: 1) to episode
}

/** The season named by the folders above a file, if any. */
fun seasonOfFolder(path: String): Int? = folderSeason.findAll(path.substringBeforeLast('/', "")).lastOrNull()
    ?.groupValues?.drop(1)?.firstNotNullOfOrNull(String::toIntOrNull)

data class TorrentFile(val index: Int, val name: String, val size: Long, val url: String) {
    val extension get() = name.substringAfterLast('.', "").lowercase()
    val video get() = extension in listOf("mkv","mp4","webm","avi","mov","m4v","ts","m2ts","mpeg","mpg","3gp")
    val subtitleMime get() = when (extension) {
        "srt" -> "application/x-subrip"
        "vtt" -> "text/vtt"
        "ssa", "ass" -> "text/x-ssa"
        "ttml" -> "application/ttml+xml"
        else -> null
    }
    fun episode(): Pair<Int,Int>? = episodeNumbers(name)
}

data class TorrentState(
    val session: String = "", val movieId: Int = 0, val message: String = "",
    val files: List<TorrentFile> = emptyList(), val seeds: Int = 0, val peers: Int = 0,
    val down: Long = 0, val up: Long = 0, val used: Long = 0, val error: String? = null,
) {
    fun summary() = "$message · Сиды $seeds · Пиры $peers · ↓ ${down / 1024} КиБ/с · ↑ ${up / 1024} КиБ/с"
}
