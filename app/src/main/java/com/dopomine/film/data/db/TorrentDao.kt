package com.dopomine.film.data.db

import androidx.room.*
import kotlinx.coroutines.flow.Flow

@Entity(tableName = "torrent_sources")
data class TorrentSource(@PrimaryKey val movieId: Int, val source: String)

@Entity(tableName = "torrent_episodes", primaryKeys = ["movieId", "fileIndex"])
data class EpisodeMapping(val movieId: Int, val fileIndex: Int, val season: Int, val episode: Int)

@Dao
abstract class TorrentDao {
    @Query("SELECT * FROM torrent_sources WHERE movieId = :id")
    abstract suspend fun source(id: Int): TorrentSource?

    @Query("SELECT * FROM torrent_sources WHERE movieId = :id")
    abstract fun observe(id: Int): Flow<TorrentSource?>

    @Query("SELECT * FROM torrent_episodes WHERE movieId = :id")
    abstract suspend fun episodes(id: Int): List<EpisodeMapping>

    @Upsert
    abstract suspend fun mapEpisode(mapping: EpisodeMapping)

    @Upsert
    protected abstract suspend fun save(source: TorrentSource)

    @Query("DELETE FROM torrent_episodes WHERE movieId = :id")
    protected abstract suspend fun clearEpisodes(id: Int)

    @Transaction
    open suspend fun attach(value: TorrentSource) {
        if (source(value.movieId) == value) return
        clearEpisodes(value.movieId)
        save(value)
    }
}
