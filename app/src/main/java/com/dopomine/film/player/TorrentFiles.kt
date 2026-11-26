package com.dopomine.film.player

import androidx.compose.runtime.Immutable
import com.dopomine.film.data.db.EpisodeMapping
import com.dopomine.film.torrent.TorrentFile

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

fun episodeList(files: List<TorrentFile>, mappings: List<EpisodeMapping>): EpisodeList {
    val episodes = files.filter { it.video }.mapNotNull { f ->
        val numbers = mappings.firstOrNull { it.fileIndex == f.index }?.let { it.season to it.episode } ?: f.episode()
        numbers?.let { Episode(it.first, it.second, f.name, streamFor(f, files)) }
    }
    return EpisodeList(episodes.groupBy { it.season }.toSortedMap().map { (n, eps) ->
        Season(n, eps.sortedBy { it.number }.distinctBy { it.number })
    })
}
