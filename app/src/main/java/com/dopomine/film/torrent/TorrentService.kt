package com.dopomine.film.torrent

import android.app.*
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.dopomine.film.R
import com.dopomine.film.appContainer
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONObject
import java.io.File
import java.util.UUID

/** One native process per viewing session. Closing stdin also stops it if Android kills our process. */
class TorrentService : Service() {
    companion object {
        private val current = MutableStateFlow(TorrentState())
        val state = current.asStateFlow()
        private const val CHANNEL = "torrent_playback"
        private const val STOP = "stop"
        private const val EXTERNAL = "external"
        /** The session asked for last. Commands for any other key are stale: that session has already been replaced or has ended. */
        @Volatile private var requested = ""
        fun start(context: Context, movie: Int, source: String): String {
            val key = UUID.randomUUID().toString()
            requested = key
            ContextCompat.startForegroundService(context, Intent(context, TorrentService::class.java)
                .putExtra("key", key).putExtra("movie", movie).putExtra("source", source))
            return key
        }
        fun stop(context: Context, key: String) = command(context, key, STOP)
        fun external(context: Context, key: String) = command(context, key, EXTERNAL)
        private fun command(context: Context, key: String, action: String) {
            // Starting the service just to stop a finished session would create it for nothing, and
            // Android 8+ refuses background service starts: closing the player from PiP after an error crashed.
            if (key.isEmpty() || key != requested) return
            try {
                context.startService(Intent(context, TorrentService::class.java).setAction(action).putExtra("key", key))
            } catch (_: IllegalStateException) {}
        }
    }

    private class Session(val key: String) {
        @Volatile var externalAt = 0L
        @Volatile var closed = false
        private var child: Process? = null
        @Synchronized fun launch(builder: ProcessBuilder): Process {
            check(!closed)
            return builder.start().also { child = it }
        }
        @Synchronized fun close() {
            closed = true
            child?.let { runCatching { it.outputStream.close() }; it.destroy() }
        }
    }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    @Volatile private var active: Session? = null
    /** stopSelf(lastStartId) leaves the service running when a newer start is already queued. Plain
     * stopSelf() dropped that start, and Android then crashes the app for a startForegroundService()
     * that never reached startForeground(). */
    private var lastStartId = 0
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        val key = intent?.getStringExtra("key")
        if (intent == null || key == null) {
            if (active == null) stopSelf(startId)
            return START_NOT_STICKY
        }
        if (intent.action != null) {
            if (active?.key == key) when (intent.action) {
                // The session's coroutine cleans the buffer up and then stops the service.
                STOP -> active?.close()
                EXTERNAL -> active?.externalAt = System.currentTimeMillis()/1000
            } else if (active == null) stopSelf(startId)
            return START_NOT_STICKY
        }
        val session = Session(key)
        active?.close()
        active = session
        val movie = intent.getIntExtra("movie", 0)
        val source = intent.getStringExtra("source").orEmpty()
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(NotificationChannel(CHANNEL, "Просмотр раздачи", NotificationManager.IMPORTANCE_LOW))
        val stop = PendingIntent.getService(this, 0, Intent(this, javaClass).setAction(STOP).putExtra("key", key),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        startForeground(41, NotificationCompat.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_pip_play)
            .setContentTitle("dopamine · Торрент-просмотр").setOngoing(true)
            .addAction(0, "Остановить", stop).build())
        current.value = TorrentState(key, movie, "Подключаемся к раздаче")
        scope.launch {
            var dir: File? = null
            var process: Process? = null
            try {
                dir = TorrentBuffer.open(this@TorrentService)
                val settings = appContainer.settings.current()
                // A buffer larger than the free space failed mid-film with a write error: fit it to the disk instead.
                val limit = minOf(settings.bufferMiB * 1024L * 1024L, dir.usableSpace - 64L * 1024 * 1024)
                check(limit >= 32L * 1024 * 1024) { "Недостаточно места для буфера" }
                val options = JSONObject().put("Dir", dir.absolutePath).put("Limit", limit)
                    .put("Upload", settings.uploadKiB * 1024L)
                if (Magnets.valid(source)) options.put("Magnet", source) else {
                    require(source.startsWith("content://")) { "Некорректная magnet-ссылка" }
                    val doc = File(dir, "source.torrent")
                    // Access to the document can be revoked, or the file deleted, after it was attached.
                    val stream = try { contentResolver.openInputStream(Uri.parse(source)) }
                        catch (_: SecurityException) { null } catch (_: java.io.FileNotFoundException) { null }
                    stream?.use { input ->
                        doc.outputStream().use { out ->
                            val buffer = ByteArray(8192)
                            var total = 0
                            while (true) {
                                val count = input.read(buffer)
                                if (count < 0) break
                                total += count
                                require(total <= 16 * 1024 * 1024) { "Файл .torrent превышает 16 МиБ" }
                                out.write(buffer, 0, count)
                            }
                        }
                    } ?: error("Нет доступа к .torrent. Выберите файл снова")
                    options.put("Document", doc.absolutePath)
                }
                val builder = ProcessBuilder(File(applicationInfo.nativeLibraryDir, "libdopamine_stream.so").absolutePath)
                    .directory(dir).redirectError(File("/dev/null"))
                builder.environment()["TMPDIR"] = dir.absolutePath
                val child = session.launch(builder)
                process = child
                child.outputStream.write((options.toString() + "\n").toByteArray()); child.outputStream.flush()
                child.inputStream.bufferedReader().useLines { lines ->
                    var files = emptyList<TorrentFile>()
                    for (line in lines) {
                        if (session.closed || active !== session) break
                        val j = JSONObject(line)
                        j.optJSONArray("Files")?.let { a -> files = List(a.length()) { i ->
                            val f = a.getJSONObject(i)
                            TorrentFile(f.getInt("Index"), f.getString("Name"), f.getLong("Size"), f.getString("URL"))
                        } }
                        if (j.has("Error")) error(j.getString("Error"))
                        val next = TorrentState(key, movie, j.getString("State"), files, j.optInt("Seeds"), j.optInt("Peers"),
                            j.optLong("Down"), j.optLong("Up"), j.optLong("Used"))
                        current.update { if (it.session == key) next else it }
                        val last = maxOf(session.externalAt, j.optLong("LastRead"))
                        if (session.externalAt > 0 && j.optInt("Connections") == 0 && System.currentTimeMillis()/1000-last > 120) break
                    }
                }
                if (!session.closed && session.externalAt == 0L) error("Соединение с торрент-движком прервано")
            } catch (e: Exception) {
                if (!session.closed) current.update {
                    if (it.session == key) it.copy(error = e.localizedMessage ?: "Раздача недоступна") else it
                }
            } finally {
                session.close()
                process?.waitFor()
                val cleanupError = runCatching { dir?.let { TorrentBuffer.clean(it) } }.exceptionOrNull()
                withContext(NonCancellable + Dispatchers.Main) {
                    if (active === session) {
                        current.update {
                            if (it.session == key) TorrentState(key, movie, error = cleanupError?.localizedMessage ?: it.error ?: "Просмотр остановлен") else it
                        }
                        active = null
                        if (requested == key) requested = ""
                        stopSelf(lastStartId)
                    }
                }
            }
        }
        return START_NOT_STICKY
    }
    override fun onDestroy() {
        active?.close()
        super.onDestroy()
    }
}
