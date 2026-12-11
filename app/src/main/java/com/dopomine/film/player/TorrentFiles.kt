package com.dopomine.film.player

import androidx.compose.runtime.Immutable
import com.dopomine.film.data.db.EpisodeMapping
import com.dopomine.film.torrent.TorrentFile
import com.dopomine.film.torrent.seasonOfFolder

@Immutable data class Stream(val file: TorrentFile, val subtitles: List<TorrentFile>) { val url get() = file.url }
@Immutable data class Episode(val season: Int, val number: Int, val title: String, val stream: Stream)
@Immutable data class Season(val number: Int, val episodes: List<Episode>)
@Immutable data class EpisodeList(val seasons: List<Season>)

fun streamFor(file: TorrentFile, files: List<TorrentFile>): Stream {
    val stem = file.name.substringBeforeLast('.')
    val videos = files.filter { it.video }
    val subs = files.filter { sub ->
        sub.subtitleMime != null && (videos.size == 1 || sub.name.startsWith("$stem.", true) ||
            file.episode()?.let { it == sub.episode() } == true)
    }
    return Stream(file, subs)
}

/** Samples and trailers are left out of a show's numbering. */
private val extra = Regex("(?iu)(?<![\\p{L}])(?:sample|trailer|трейлер)(?![\\p{L}])")

/** Names compared as people read them: "2. …" before "10. …". */
val naturalOrder: Comparator<String> = Comparator { a, b ->
    val chunk = Regex("\\d+|\\D+")
    val x = chunk.findAll(a.lowercase()).map { it.value }.toList()
    val y = chunk.findAll(b.lowercase()).map { it.value }.toList()
    for (i in 0 until minOf(x.size, y.size)) {
        val p = x[i]; val q = y[i]
        val c = if (p[0].isDigit() && q[0].isDigit()) {
            val u = p.trimStart('0'); val v = q.trimStart('0')
            if (u.length != v.length) u.length - v.length else u.compareTo(v)
        } else p.compareTo(q)
        if (c != 0) return@Comparator c
    }
    x.size - y.size
}

/** A show's episodes: the numbers the user gave a file, else those in its name; videos without any
 * ("Pilot.mkv") follow in name order within their folder's season, so every episode can be picked.
 * Of two files with the same numbers the larger one plays (a sample is not the episode). A film has
 * episodes only when two or more of its videos are numbered. */
fun episodeList(files: List<TorrentFile>, mappings: List<EpisodeMapping>, series: Boolean): EpisodeList {
    val videos = files.filter { it.video }
    val known = videos.mapNotNull { f ->
        (mappings.firstOrNull { it.fileIndex == f.index }?.let { it.season to it.episode } ?: f.episode())?.let { f to it }
    }
    if (!series && known.size < 2) return EpisodeList(emptyList())
    val last = known.groupBy({ it.second.first }, { it.second.second }).mapValues { (_, e) -> e.max() }.toMutableMap()
    val rest = if (!series) emptyList() else videos.filter { f -> known.none { it.first == f } && !extra.containsMatchIn(f.name) }
        .sortedWith(compareBy(naturalOrder) { it.name })
        .map { f ->
            val season = seasonOfFolder(f.name) ?: 1
            val episode = (last[season] ?: 0) + 1
            last[season] = episode
            f to (season to episode)
        }
    val episodes = (known + rest).map { (f, n) ->
        Episode(n.first, n.second, f.name.substringAfterLast('/').substringBeforeLast('.'), streamFor(f, files))
    }
    return EpisodeList(episodes.groupBy { it.season }.toSortedMap().map { (n, eps) ->
        Season(n, eps.sortedWith(compareBy<Episode> { it.number }.thenByDescending { it.stream.file.size }).distinctBy { it.number })
    })
}
