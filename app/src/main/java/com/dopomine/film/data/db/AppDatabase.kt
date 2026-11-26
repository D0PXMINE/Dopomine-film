package com.dopomine.film.data.db

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [FavoriteEntity::class, HistoryEntity::class, ProgressEntity::class, TorrentSource::class, EpisodeMapping::class],
    version = 3,
    exportSchema = true,
)
abstract class AppDatabase : RoomDatabase() {
    abstract fun favorites(): FavoriteDao
    abstract fun history(): HistoryDao
    abstract fun progress(): ProgressDao

    abstract fun torrents(): TorrentDao

    companion object {
        /** v2: positions are keyed by episode, history remembers the last episode. Favorites survive. */
        internal val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE history ADD COLUMN lastSeason INTEGER")
                db.execSQL("ALTER TABLE history ADD COLUMN lastEpisode INTEGER")
                db.execSQL("ALTER TABLE progress RENAME TO progress_v1")
                db.execSQL(
                    "CREATE TABLE IF NOT EXISTS progress (movieId INTEGER NOT NULL, item TEXT NOT NULL, " +
                        "positionSec INTEGER NOT NULL, durationSec INTEGER NOT NULL, updatedAt INTEGER NOT NULL, " +
                        "PRIMARY KEY(movieId, item))"
                )
                db.execSQL("INSERT INTO progress SELECT movieId, 'd' || durationSec, positionSec, durationSec, updatedAt FROM progress_v1")
                db.execSQL("DROP TABLE progress_v1")
            }
        }

        internal val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("CREATE TABLE IF NOT EXISTS torrent_sources (movieId INTEGER NOT NULL PRIMARY KEY, source TEXT NOT NULL)")
                db.execSQL("CREATE TABLE IF NOT EXISTS torrent_episodes (movieId INTEGER NOT NULL, fileIndex INTEGER NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL, PRIMARY KEY(movieId, fileIndex))")
            }
        }

        fun create(context: Context): AppDatabase =
            Room.databaseBuilder(context.applicationContext, AppDatabase::class.java, "dopomine.db")
                .addMigrations(MIGRATION_1_2, MIGRATION_2_3)
                .build()
    }
}
