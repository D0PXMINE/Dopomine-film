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
}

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
    fun episode(): Pair<Int,Int>? {
        val hit = Regex("(?i)(?:s(\\d{1,3})[ ._-]*e(\\d{1,4})|(?<!\\d)(\\d{1,2})x(\\d{1,3})(?!\\d))").find(name) ?: return null
        val numbers = hit.groupValues.drop(1).mapNotNull(String::toIntOrNull)
        return numbers[0] to numbers[1]
    }
}

data class TorrentState(
    val session: String = "", val movieId: Int = 0, val message: String = "",
    val files: List<TorrentFile> = emptyList(), val seeds: Int = 0, val peers: Int = 0,
    val down: Long = 0, val up: Long = 0, val used: Long = 0, val error: String? = null,
) {
    fun summary() = "$message · Сиды $seeds · Пиры $peers · ↓ ${down / 1024} КиБ/с · ↑ ${up / 1024} КиБ/с"
}
