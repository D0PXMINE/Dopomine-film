package com.dopomine.film

import android.content.Context
import androidx.room.Room
import com.dopomine.film.data.db.AppDatabase
import com.dopomine.film.data.db.TorrentSource
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class RoomUpgradeTest {
    @Test fun migrateOldestVersion() = upgrade(1)
    @Test fun migratePreviousRelease() = upgrade(2)

    private fun upgrade(version: Int) = runBlocking {
        val context: Context = RuntimeEnvironment.getApplication()
        val name = "upgrade-$version.db"
        val schema = javaClass.classLoader!!.getResourceAsStream("com.dopomine.film.data.db.AppDatabase/$version.json")!!
            .bufferedReader().use { JSONObject(it.readText()).getJSONObject("database") }
        context.openOrCreateDatabase(name, Context.MODE_PRIVATE, null).use { db ->
            val entities = schema.getJSONArray("entities")
            for (i in 0 until entities.length()) {
                val table = entities.getJSONObject(i)
                db.execSQL(table.getString("createSql").replace("${'$'}{TABLE_NAME}", table.getString("tableName")))
            }
            db.execSQL("INSERT INTO favorites(id,title,type,genres,addedAt) VALUES (1,'Тайтл','FILM','',10)")
            db.execSQL("INSERT INTO history(id,title,type,genres,watchedAt,positionSec,durationSec) VALUES (1,'Тайтл','FILM','',10,122,5000)")
            if (version == 1) db.execSQL("INSERT INTO progress VALUES(1,5000,122,10)")
            else db.execSQL("INSERT INTO progress VALUES(1,'s2e3',122,5000,10)")
            db.version = version
        }
        val db = Room.databaseBuilder(context, AppDatabase::class.java, name)
            .addMigrations(AppDatabase.MIGRATION_1_2, AppDatabase.MIGRATION_2_3).build()
        try {
            assertTrue(db.favorites().isFavorite(1))
            assertEquals(122, db.history().get(1)?.positionSec)
            assertEquals(122, db.progress().get(1, if (version == 1) "d5000" else "s2e3")?.positionSec)
            val source = TorrentSource(1, "magnet:?xt=urn:btih:" + "a".repeat(40))
            db.torrents().attach(source)
            assertEquals(source, db.torrents().source(1))
        } finally { db.close() }
    }
}
