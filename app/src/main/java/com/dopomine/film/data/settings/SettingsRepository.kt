package com.dopomine.film.data.settings

import android.content.Context
import androidx.compose.runtime.Immutable
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import androidx.datastore.preferences.core.intPreferencesKey
import com.dopomine.film.ui.theme.ThemeMode
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn

private val Context.dataStore by preferencesDataStore(name = "settings")

@Immutable
data class AppSettings(
    val theme: ThemeMode = ThemeMode.SYSTEM,
    val animations: Boolean = true,
    val bufferMiB: Int = 512,
    val uploadKiB: Int = 0,
    val externalPlayer: Boolean = false,
    val landscapePlayer: Boolean = true,
    val autoResume: Boolean = true,
    val gestures: Boolean = true,
    val autoNext: Boolean = true,
    /** Skip intros and recaps on their own, and go to the next episode at the credits. */
    val autoSkip: Boolean = false,
    val catalogCheckedAt: Long = 0L,
)

class SettingsRepository(context: Context, scope: CoroutineScope) {
    private val store = context.applicationContext.dataStore

    private object Keys {
        val theme = stringPreferencesKey("theme")
        val animations = booleanPreferencesKey("animations")
        val buffer = intPreferencesKey("torrent_buffer_mib")
        val upload = intPreferencesKey("torrent_upload_kib")
        val external = booleanPreferencesKey("external_player")
        val landscape = booleanPreferencesKey("landscape_player")
        val autoResume = booleanPreferencesKey("auto_resume")
        val gestures = booleanPreferencesKey("gestures")
        val autoNext = booleanPreferencesKey("auto_next")
        val autoSkip = booleanPreferencesKey("auto_skip")
        fun introMark(movieId: Int) = stringPreferencesKey("intro_mark_$movieId")
        val catalogCheckedAt = longPreferencesKey("catalog_checked_at")
    }

    private fun Preferences.toSettings(): AppSettings {
        val d = AppSettings()
        return AppSettings(
            theme = this[Keys.theme]?.let { runCatching { ThemeMode.valueOf(it) }.getOrNull() } ?: d.theme,
            animations = this[Keys.animations] ?: d.animations,
            bufferMiB = (this[Keys.buffer] ?: d.bufferMiB).coerceIn(128, 2048),
            uploadKiB = (this[Keys.upload] ?: 0).coerceIn(0, 65536),
            externalPlayer = this[Keys.external] ?: false,
            landscapePlayer = this[Keys.landscape] ?: d.landscapePlayer,
            autoResume = this[Keys.autoResume] ?: d.autoResume,
            gestures = this[Keys.gestures] ?: d.gestures,
            autoNext = this[Keys.autoNext] ?: d.autoNext,
            autoSkip = this[Keys.autoSkip] ?: d.autoSkip,
            catalogCheckedAt = this[Keys.catalogCheckedAt] ?: 0L,
        )
    }

    /** `null` until the first read from disk completes. */
    val state: StateFlow<AppSettings?> = store.data
        .map { it.toSettings() }
        .stateIn(scope, SharingStarted.Eagerly, null)

    suspend fun current(): AppSettings = state.filterNotNull().first()

    suspend fun setTheme(mode: ThemeMode) = store.edit { it[Keys.theme] = mode.name }
    suspend fun setAnimations(value: Boolean) = store.edit { it[Keys.animations] = value }
    suspend fun setBuffer(v: Int) = store.edit { it[Keys.buffer] = v.coerceIn(128, 2048) }
    suspend fun setUpload(v: Int) = store.edit { it[Keys.upload] = v.coerceIn(0, 65536) }
    suspend fun setExternal(v: Boolean) = store.edit { it[Keys.external] = v }
    suspend fun setLandscapePlayer(value: Boolean) = store.edit { it[Keys.landscape] = value }
    suspend fun setAutoResume(value: Boolean) = store.edit { it[Keys.autoResume] = value }
    suspend fun setGestures(value: Boolean) = store.edit { it[Keys.gestures] = value }
    suspend fun setAutoNext(value: Boolean) = store.edit { it[Keys.autoNext] = value }
    suspend fun setAutoSkip(value: Boolean) = store.edit { it[Keys.autoSkip] = value }

    /** The intro a viewer marked by hand for a title (seconds), used when no database knows it. */
    suspend fun introMark(movieId: Int): Pair<Int, Int>? =
        store.data.first()[Keys.introMark(movieId)]?.split(',')?.mapNotNull { it.toIntOrNull() }
            ?.takeIf { it.size == 2 && it[1] > it[0] }?.let { it[0] to it[1] }

    suspend fun setIntroMark(movieId: Int, mark: Pair<Int, Int>?) = store.edit {
        if (mark == null) it.remove(Keys.introMark(movieId)) else it[Keys.introMark(movieId)] = "${mark.first},${mark.second}"
    }

    suspend fun setCatalogCheckedAt(value: Long) = store.edit { it[Keys.catalogCheckedAt] = value }

}
