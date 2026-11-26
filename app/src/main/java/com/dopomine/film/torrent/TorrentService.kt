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
        fun start(context: Context, movie: Int, source: String): String {
            val key = UUID.randomUUID().toString()
            ContextCompat.startForegroundService(context, Intent(context, TorrentService::class.java)
                .putExtra("key", key).putExtra("movie", movie).putExtra("source", source))
            return key
        }
        fun stop(context: Context, key: String) = command(context, key, STOP)
        fun external(context: Context, key: String) = command(context, key, EXTERNAL)
        private fun command(context: Context, key: String, action: String) {
            if (key.isNotEmpty()) context.startService(Intent(context, TorrentService::class.java).setAction(action).putExtra("key", key))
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
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val key = intent?.getStringExtra("key") ?: return START_NOT_STICKY
        if (intent.action != null) {
            if (active?.key == key) when (intent.action) {
                STOP -> { active?.close(); stopSelf() }
                EXTERNAL -> active?.externalAt = System.currentTimeMillis()/1000
            } else if (active == null) stopSelf()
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
                check(dir.usableSpace > 8L * 1024 * 1024) { "Недостаточно места для буфера" }
                val options = JSONObject().put("Dir", dir.absolutePath).put("Limit", settings.bufferMiB * 1024L * 1024L)
                    .put("Upload", settings.uploadKiB * 1024L)
                if (Magnets.valid(source)) options.put("Magnet", source) else {
                    require(source.startsWith("content://")) { "Некорректная magnet-ссылка" }
                    val doc = File(dir, "source.torrent")
                    contentResolver.openInputStream(Uri.parse(source))?.use { input ->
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
                        stopSelf()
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
