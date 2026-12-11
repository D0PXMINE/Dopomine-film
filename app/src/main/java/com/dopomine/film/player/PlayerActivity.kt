package com.dopomine.film.player

import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.Icon
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Rational
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.annotation.OptIn
import androidx.annotation.RequiresApi
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import com.dopomine.film.R
import com.dopomine.film.appContainer
import com.dopomine.film.data.model.ContentType
import com.dopomine.film.data.model.Movie
import com.dopomine.film.data.settings.AppSettings
import com.dopomine.film.player.skip.AnimeTitle
import com.dopomine.film.player.skip.Segment
import com.dopomine.film.player.skip.SegmentKind
import com.dopomine.film.player.skip.SegmentRules
import com.dopomine.film.player.skip.SkipRequest
import com.dopomine.film.player.ui.PlayerControls
import com.dopomine.film.player.ui.PlayerScreen
import com.dopomine.film.ui.components.Format
import com.dopomine.film.ui.theme.DopomineTheme
import com.dopomine.film.ui.theme.ThemeMode
import kotlin.math.roundToInt
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.dopomine.film.torrent.*
import com.dopomine.film.data.db.EpisodeMapping

@OptIn(UnstableApi::class)
class PlayerActivity : ComponentActivity(), PlayerControls {

    companion object {
        private const val EXTRA_ID = "id"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_ORIGINAL = "original"
        private const val EXTRA_YEAR = "year"
        private const val EXTRA_TYPE = "type"
        private const val EXTRA_IMDB = "imdb"
        private const val EXTRA_MAL = "mal"
        private const val EXTRA_ANIME = "anime"
        private const val EXTRA_KP = "kp"
        private const val EXTRA_IMDB_RATING = "imdb_rating"
        private const val EXTRA_SEASONS = "seasons"
        private const val ACTION_PIP_TOGGLE = "com.dopomine.film.PIP_TOGGLE"
        private const val NEXT_COUNTDOWN = 5

        fun intent(context: Context, movie: Movie): Intent =
            Intent(context, PlayerActivity::class.java)
                .putExtra(EXTRA_ID, movie.id)
                .putExtra(EXTRA_TITLE, movie.title)
                .putExtra(EXTRA_ORIGINAL, movie.originalTitle)
                .putExtra(EXTRA_YEAR, movie.year ?: 0)
                .putExtra(EXTRA_TYPE, movie.type.name)
                .putExtra(EXTRA_IMDB, movie.imdbId)
                .putExtra(EXTRA_MAL, movie.malId ?: 0)
                .putExtra(EXTRA_ANIME, movie.isAnime)
                .putExtra(EXTRA_KP, movie.ratingKp ?: 0.0)
                .putExtra(EXTRA_IMDB_RATING, movie.ratingImdb ?: 0.0)
                .putExtra(EXTRA_SEASONS, movie.seasons ?: 0)

        private fun Intent.toMovie(): Movie? {
            val id = getIntExtra(EXTRA_ID, 0).takeIf { it > 0 } ?: return null
            return Movie(
                id = id,
                title = getStringExtra(EXTRA_TITLE) ?: "Кинопоиск #$id",
                originalTitle = getStringExtra(EXTRA_ORIGINAL),
                year = getIntExtra(EXTRA_YEAR, 0).takeIf { it > 0 },
                type = runCatching { ContentType.valueOf(getStringExtra(EXTRA_TYPE) ?: "") }.getOrDefault(ContentType.FILM),
                imdbId = getStringExtra(EXTRA_IMDB),
                malId = getIntExtra(EXTRA_MAL, 0).takeIf { it > 0 },
                genres = if (getBooleanExtra(EXTRA_ANIME, false)) listOf(Movie.ANIME) else emptyList(),
                ratingKp = getDoubleExtra(EXTRA_KP, 0.0).takeIf { it > 0 },
                ratingImdb = getDoubleExtra(EXTRA_IMDB_RATING, 0.0).takeIf { it > 0 },
                seasons = getIntExtra(EXTRA_SEASONS, 0).takeIf { it > 0 },
            )
        }
    }

    private val container by lazy { appContainer }
    private val session = PlayerSession()


    private lateinit var movie: Movie
    private lateinit var settings: AppSettings
    private lateinit var native: NativePlayer
    private lateinit var root: FrameLayout
    private lateinit var playerView: PlayerView
    private lateinit var overlayView: ComposeView
    private val audio by lazy { getSystemService(Context.AUDIO_SERVICE) as AudioManager }
    private var itemKey: String? = null
    private var itemSeason: Int? = null
    private var itemEpisode: Int? = null
    private var sourceSegments: List<Segment> = emptyList()
    private var segmentsRequested = false
    private var segmentsGeneration = 0
    private var segmentsJob: Job? = null
    private var countdownJob: Job? = null
    /** Segments skipped (or declined) in the current video: never skipped automatically again. */
    private val doneSegments = HashSet<Segment>()
    private var gestureHideJob: Job? = null
    private var pipReceiverRegistered = false

    private var sessionKey = ""
    private var files by mutableStateOf(emptyList<TorrentFile>())
    private var mappings by mutableStateOf(emptyList<EpisodeMapping>())
    private var showSource by mutableStateOf(false)
    private var showFiles by mutableStateOf(false)
    private var external = false
    private var lastEpisode: Pair<Int, Int>? = null
    private var currentStream: Stream? = null
    /** The release this player was started with: picking another one on the title's card restarts it. */
    private var currentSource: String? = null
    private var openedAt = 0L
    private var legacyResume = false
    private var resolveJob: Job? = null
    private val externalLaunch = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (external && android.os.SystemClock.elapsedRealtime() - openedAt > 1500) finish()
    }
    private val notifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    /** Android 13+ hides the service notification, and its «Остановить» button, until the app may post
     * notifications. Asked once, before the first torrent session. */
    private fun askForNotifications() {
        if (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(this, android.Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED) return
        val prefs = getSharedPreferences("permissions", MODE_PRIVATE)
        if (prefs.getBoolean("notifications_asked", false)) return
        prefs.edit().putBoolean("notifications_asked", true).apply()
        notifications.launch(android.Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun begin() {
        resolveJob?.cancel()
        if (sessionKey.isNotEmpty()) TorrentService.stop(this, sessionKey)
        sessionKey = ""
        currentSource = null
        session.mode = Mode.RESOLVING
        session.error = null
        external = false
        showFiles = false
        files = emptyList()
        itemKey = null
        currentStream = null
        native.exo.stop()
        resolveJob = lifecycleScope.launch {
            runCatching { container.catalogDb.byId(movie.id) }.getOrNull()?.let { movie = it }
            session.title = movie.title
            settings = container.settings.current()
            session.autoSkip = settings.autoSkip
            session.introMark = container.settings.introMark(movie.id)
            val dao = container.database.torrents()
            val source = dao.source(movie.id) ?: run { showSource = true; return@launch }
            showSource = false
            currentSource = source.source
            askForNotifications()
            mappings = dao.episodes(movie.id)
            lastEpisode = container.library.lastEpisode(movie.id)
            sessionKey = TorrentService.start(this@PlayerActivity, movie.id, source.source)
            TorrentService.state.collect { state ->
                if (state.session != sessionKey) return@collect
                session.status = state.summary()
                if (state.error != null) {
                    if (session.mode == Mode.ERROR && state.error == "Просмотр остановлен") return@collect
                    native.exo.pause()
                    session.error = state.error
                    session.mode = Mode.ERROR
                } else if (state.files.isNotEmpty() && files.isEmpty()) {
                    files = state.files
                    session.playable = episodeList(files, mappings, movie.type.isSeries)
                    val videos = files.filter { it.video }
                    when {
                        videos.isEmpty() -> { session.error = "В раздаче нет видеофайлов"; session.mode = Mode.ERROR; TorrentService.stop(this@PlayerActivity, sessionKey) }
                        movie.type.isSeries -> startSeries()
                        videos.size == 1 -> selectFile(videos.first(), null)
                        else -> showFiles = true
                    }
                }
            }
        }
    }

    /** A show starts where it was left: the episode watched last (the next one once it was watched to
     * the end), else the first episode of the first season. Other episodes are in «Серии». */
    private suspend fun startSeries() {
        val episodes = session.playable?.seasons.orEmpty().flatMap { it.episodes }
        if (episodes.isEmpty()) { showFiles = true; return }
        val last = container.library.lastWatched(movie.id)
        val at = last?.let { (s, e, _) -> episodes.indexOfFirst { it.season == s && it.number == e } } ?: -1
        val episode = when {
            at < 0 -> episodes.firstOrNull { it.season >= 1 } ?: episodes.first()
            last?.third == true -> episodes.getOrNull(at + 1) ?: episodes[at]
            else -> episodes[at]
        }
        selectFile(episode.stream.file, episode.season to episode.number, remember = false)
    }

    /** [remember]: the numbers were given by the user for this file, and are kept for the release. */
    private fun selectFile(file: TorrentFile, numbers: Pair<Int, Int>?, remember: Boolean = true) {
        showFiles = false
        lifecycleScope.launch {
            saveProgress()
            if (numbers != null && remember) {
                val mapping = EpisodeMapping(movie.id, file.index, numbers.first, numbers.second)
                container.database.torrents().mapEpisode(mapping)
                mappings = mappings.filterNot { it.fileIndex == file.index } + mapping
            }
            session.playable = episodeList(files, mappings, movie.type.isSeries)
            val stream = streamFor(file, files)
            val key = when {
                numbers != null -> "s${numbers.first}e${numbers.second}"
                files.count { it.video } == 1 -> "movie"
                else -> "file:${file.name}"
            }
            itemSeason = numbers?.first
            itemEpisode = numbers?.second
            session.season = itemSeason ?: 0
            session.episode = itemEpisode ?: 0
            itemKey = key
            currentStream = stream
            session.subtitle = file.name.substringAfterLast('/')
            resetSegments(emptyList())
            val position = if (settings.autoResume) container.library.position(movie.id, key) else null
            legacyResume = settings.autoResume && position == null
            session.resumedAt = position
            session.mode = Mode.NATIVE
            session.controlsVisible = true
            container.library.markOpened(movie)
            if (settings.externalPlayer && openExternalPlayer()) return@launch
            native.play(stream, (position ?: 0) * 1000L)
        }
    }

    override fun chooseFile() { showFiles = true }

    /** A file's place in the show as the player numbers it. */
    private fun numbersOf(file: TorrentFile): Pair<Int, Int>? = session.playable?.seasons.orEmpty()
        .firstNotNullOfOrNull { s -> s.episodes.firstOrNull { it.stream.file.index == file.index }?.let { s.number to it.number } }
    override fun openExternal() { openExternalPlayer() }
    private fun openExternalPlayer(): Boolean {
        val stream = currentStream ?: return false
        saveProgress()
        val view = Intent(Intent.ACTION_VIEW).setDataAndType(android.net.Uri.parse(stream.url), "video/*")
        return try {
            openedAt = android.os.SystemClock.elapsedRealtime()
            externalLaunch.launch(view)
            external = true
            native.exo.pause()
            TorrentService.external(this, sessionKey)
            true
        } catch (_: android.content.ActivityNotFoundException) {
            android.widget.Toast.makeText(this, "Внешний видеоплеер не найден", android.widget.Toast.LENGTH_LONG).show()
            false
        }
    }
    override fun retry() { begin() }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        movie = intent.toMovie() ?: run { finish(); return }
        settings = container.settings.state.value ?: AppSettings()

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        hideSystemBars()
        requestedOrientation = if (settings.landscapePlayer) ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        else ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED

        session.title = movie.title
        session.canPip = packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
        session.autoSkip = settings.autoSkip

        native = NativePlayer(this, container.mediaClient).apply {
            onEnded = ::onItemEnded
            onError = { session.error = state.error; session.mode = Mode.ERROR }
            onPlayingChanged = { updatePipParams() }
            preferredVoice = getSharedPreferences("voices", MODE_PRIVATE).getString(movie.id.toString(), null)
        }

        root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        playerView = PlayerView(this).apply {
            useController = false
            player = native.exo
            setShutterBackgroundColor(Color.BLACK)
            setBackgroundColor(Color.BLACK)
            resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
            setKeepContentOnPlayerReset(true)
        }
        overlayView = ComposeView(this).apply {
            setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnViewTreeLifecycleDestroyed)
            setContent {
                val appSettings by container.settings.state.collectAsStateWithLifecycle()
                // the player is always dark, whatever the app theme
                DopomineTheme(ThemeMode.DARK) {
                    if (showSource) SourceDialog(movie, onSaved = { showSource = false; begin() }, onDismiss = { finish() })
                    if (showFiles && files.any { it.video }) FilePicker(files.filter { it.video }, mappings, movie.type.isSeries,
                        itemSeason?.let { s -> itemEpisode?.let { s to it } } ?: lastEpisode, ::numbersOf,
                        onPick = { file, numbers -> selectFile(file, numbers) }, onDismiss = { showFiles = false; if (currentStream == null) finish() })
                    PlayerScreen(session, native.state, this@PlayerActivity, gesturesEnabled = appSettings?.gestures ?: true)
                }
            }
        }
        root.addView(playerView, matchParent())
        root.addView(overlayView, matchParent())
        setContentView(root)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    session.sheet != null -> session.sheet = null
                    else -> finish()
                }
            }
        })

        registerPipReceiver()
        startTicker()
        begin()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val next = intent.toMovie() ?: return
        if (next.id == movie.id) {
            // A release picked on this title's card while the player stays open (in PiP, say) was ignored.
            lifecycleScope.launch {
                val source = container.database.torrents().source(movie.id)?.source
                if (source != null && source != currentSource) {
                    saveProgress()
                    begin()
                }
            }
            return
        }
        saveProgress()
        movie = next
        session.title = movie.title
        native.preferredVoice = getSharedPreferences("voices", MODE_PRIVATE).getString(movie.id.toString(), null)
        begin()
    }

    override fun onResume() {
        super.onResume()
        hideSystemBars()
    }

    override fun onStop() {
        super.onStop()
        saveProgress()
        if (!isInPictureInPictureMode) {
            native.exo.pause()
        }
    }

    override fun onDestroy() {
        if (pipReceiverRegistered) runCatching { unregisterReceiver(pipReceiver) }
        if (::native.isInitialized) native.release()
        if (sessionKey.isNotEmpty() && (!external || isFinishing)) TorrentService.stop(this, sessionKey)
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    private fun startTicker() {
        lifecycleScope.launch {
            var sinceSave = 0
            while (isActive) {
                delay(500)
                if (session.mode != Mode.NATIVE) continue
                native.tick()
                if (legacyResume && native.state.durationMs > 0) {
                    legacyResume = false
                    val duration = (native.state.durationMs / 1000).toInt()
                    val saved = (-5..5).firstNotNullOfOrNull { container.library.position(movie.id, "d${duration + it}") }
                    if (saved != null && saved in 31 until duration - 90 && native.exo.currentPosition < 15000) native.seekTo(saved * 1000L)
                }
                if (!segmentsRequested && native.state.durationMs > 0) {
                    segmentsRequested = true
                    loadSegments(native.exo.duration, itemSeason, itemEpisode)
                }
                checkSegments(native.exo.currentPosition, native.exo.duration, native.state.isPlaying)
                sinceSave++
                if (sinceSave >= 10 && native.state.isPlaying) {
                    sinceSave = 0
                    saveProgress()
                }
            }
        }
    }
    private fun resetSegments(own: List<Segment>) {
        sourceSegments = own
        segmentsRequested = false
        segmentsJob?.cancel()
        doneSegments.clear()
        cancelCountdown()
        session.segments = emptyList()
        session.activeSegment = null
        session.skipped = null
    }

    /** Asks the intro databases once the duration is known (it tells their cuts apart). */
    private fun loadSegments(duration: Long, season: Int?, episode: Int?) {
        if (duration <= 0) return
        val own = sourceSegments
        val mark = session.introMark?.let { (a, b) -> listOf(Segment(SegmentKind.INTRO, a * 1000L, b * 1000L, "Ваша разметка")) }.orEmpty()
        val request = skipRequest(duration, season, episode)
        val generation = ++segmentsGeneration
        segmentsJob = lifecycleScope.launch {
            val found = runCatching { container.skipSegments.fetch(request) }.getOrDefault(emptyList())
            if (generation != segmentsGeneration) return@launch
            session.segments = SegmentRules.merge(duration, own, found, mark)
        }
    }
    private fun skipRequest(duration: Long, itemSeason: Int?, itemEpisode: Int?): SkipRequest {
        val series = movie.type.isSeries
        val season = itemSeason
        val episode = itemEpisode
        val seasons = session.playable?.seasons.orEmpty()
        // episode counts line seasons up with MyAnimeList's entries only when they are numbered 1, 2, 3…
        val numbered = seasons.isNotEmpty() && seasons.map { it.number } == (1..seasons.size).toList()
        return SkipRequest(
            imdbId = movie.imdbId,
            malId = null,
            season = season,
            episode = episode,
            durationMs = duration,
            series = series,
            baseMalId = movie.malId,
            anime = if (movie.isAnime) AnimeTitle(movie.title, movie.originalTitle, movie.year, series) else null,
            seasonIndex = (season ?: 1) - 1,
            seasonSizes = if (numbered) seasons.map { s -> s.episodes.maxOfOrNull { it.number } ?: 0 } else emptyList(),
        )
    }

    private fun checkSegments(position: Long, duration: Long, playing: Boolean) {
        if (duration <= 0) return
        val segment = session.segments.firstOrNull { it.contains(position, duration) }
        if (segment?.kind != SegmentKind.CREDITS && session.nextCountdown != null) cancelCountdown()
        when {
            segment == null -> session.activeSegment = null
            // a film's credits lead nowhere; a show's lead to the next episode
            segment.kind == SegmentKind.CREDITS -> {
                if (nextEpisodeRef() == null) {
                    session.activeSegment = null
                } else {
                    session.activeSegment = segment
                    if (session.autoSkip && segment !in doneSegments && countdownJob == null && playing) startCountdown(segment)
                }
            }
            session.autoSkip && segment !in doneSegments -> {
                doneSegments += segment
                seekCurrent(segment.end(duration))
                session.activeSegment = null
                session.skipped = segment
            }
            else -> session.activeSegment = segment
        }
    }

    private fun startCountdown(segment: Segment) {
        countdownJob = lifecycleScope.launch {
            for (left in NEXT_COUNTDOWN downTo 1) {
                session.nextCountdown = left
                delay(1_000)
                if (!native.state.isPlaying) {
                    cancelCountdown()
                    return@launch
                }
            }
            countdownJob = null
            session.nextCountdown = null
            doneSegments += segment
            nextEpisode()
        }
    }

    private fun cancelCountdown() {
        countdownJob?.cancel()
        countdownJob = null
        session.nextCountdown = null
    }

    override fun skipSegment() {
        val segment = session.activeSegment ?: return
        doneSegments += segment
        session.activeSegment = null
        if (segment.kind == SegmentKind.CREDITS && nextEpisodeRef() != null) {
            cancelCountdown()
            nextEpisode()
        } else {
            seekCurrent(segment.end(native.exo.duration))
        }
    }

    override fun undoSkip() {
        val segment = session.skipped ?: return
        session.skipped = null
        seekCurrent(segment.startMs)
    }

    private fun seekCurrent(ms: Long) {
        native.seekTo(ms)
    }

    override fun cancelNextEpisode() {
        session.activeSegment?.let { doneSegments += it }
        cancelCountdown()
    }

    override fun toggleAutoSkip() {
        val value = !session.autoSkip
        session.autoSkip = value
        flash(if (value) "Автопропуск заставок включён" else "Автопропуск заставок выключен")
        lifecycleScope.launch { container.settings.setAutoSkip(value) }
    }

    /** First tap marks where the intro starts, the second where it ends; it then applies to every episode. */
    override fun markIntro() {
        val position = ((native.exo.currentPosition) / 1000).toInt()
        val start = session.markStart
        if (start == null || position <= start + 3) {
            session.markStart = position
            return
        }
        val mark = start to position
        session.markStart = null
        session.introMark = mark
        lifecycleScope.launch { container.settings.setIntroMark(movie.id, mark) }
        segmentsRequested = false
    }

    override fun clearIntroMark() {
        session.introMark = null
        session.markStart = null
        lifecycleScope.launch { container.settings.setIntroMark(movie.id, null) }
        segmentsRequested = false
    }

    private fun flash(text: String) {
        session.seekHint = text
        lifecycleScope.launch {
            delay(1_200)
            if (session.seekHint == text) session.seekHint = null
        }
    }
    private fun saveProgress() {
        val key = itemKey ?: return
        if (!::native.isInitialized) return
        val pos = native.exo.currentPosition
        val dur = native.exo.duration
        if (dur <= 0 || pos <= 0) return
        val season = itemSeason
        val episode = itemEpisode
        val id = movie.id
        container.appScope.launch { container.library.saveProgress(id, key, pos, dur, season, episode) }
    }

    private fun onItemEnded() {
        saveProgress()
        if (settings.autoNext && nextEpisodeRef() != null) nextEpisode() else session.controlsVisible = true
    }
    override fun close() = finish()

    override fun togglePlay() {
        native.toggle()
        session.controlsVisible = true
    }

    override fun seekBy(ms: Long) = native.seekBy(ms)
    override fun seekTo(ms: Long) = native.seekTo(ms)

    override fun selectAudio(key: String) {
        val label = native.selectAudio(key) ?: return
        getSharedPreferences("voices", MODE_PRIVATE).edit().putString(movie.id.toString(), label).apply()
        session.sheet = null
    }

    override fun selectQuality(key: String) { native.selectQuality(key); session.sheet = null }
    override fun selectText(key: String) { native.selectText(key); session.sheet = null }
    override fun setSpeed(speed: Float) { native.setSpeed(speed); session.sheet = null }

    override fun playEpisode(season: Int, episode: Int) {
        session.sheet = null
        val file = session.playable?.seasons?.firstOrNull { it.number == season }?.episodes?.firstOrNull { it.number == episode }?.stream?.file ?: return
        selectFile(file, season to episode, remember = false)
    }

    private fun nextEpisodeRef(): Pair<Int, Int>? {
        val series = session.playable ?: return null
        val seasons = series.seasons
        val si = seasons.indexOfFirst { it.number == session.season }.takeIf { it >= 0 } ?: return null
        val eps = seasons[si].episodes
        val ei = eps.indexOfFirst { it.number == session.episode }
        return when {
            ei in 0 until eps.lastIndex -> seasons[si].number to eps[ei + 1].number
            si < seasons.lastIndex -> seasons[si + 1].number to seasons[si + 1].episodes.first().number
            else -> null
        }
    }

    override fun hasNextEpisode(): Boolean = nextEpisodeRef() != null

    override fun nextEpisode() {
        val (s, e) = nextEpisodeRef() ?: return
        playEpisode(s, e)
    }

    override fun openSheet(sheet: Sheet?) {
        session.sheet = sheet
    }

    override fun restartFromBeginning() {
        native.seekTo(0)
        session.resumedAt = null
    }

    override fun cycleResize() {
        session.resize = (session.resize + 1) % 3
        playerView.resizeMode = when (session.resize) {
            1 -> AspectRatioFrameLayout.RESIZE_MODE_ZOOM
            2 -> AspectRatioFrameLayout.RESIZE_MODE_FILL
            else -> AspectRatioFrameLayout.RESIZE_MODE_FIT
        }
    }

    override fun rotate() {
        val landscape = resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
        requestedOrientation = if (landscape) ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
        else ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    }
    override fun readLevel(kind: GestureKind): Float = when (kind) {
        GestureKind.BRIGHTNESS -> {
            val current = window.attributes.screenBrightness
            if (current >= 0f) current else {
                runCatching { Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS) / 255f }.getOrDefault(0.5f)
            }
        }
        GestureKind.VOLUME -> {
            val max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
            audio.getStreamVolume(AudioManager.STREAM_MUSIC).toFloat() / max
        }
    }

    override fun setLevel(kind: GestureKind, value: Float) {
        gestureHideJob?.cancel()
        when (kind) {
            GestureKind.BRIGHTNESS -> window.attributes = window.attributes.apply { screenBrightness = value.coerceIn(0.01f, 1f) }
            GestureKind.VOLUME -> {
                val max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                runCatching { audio.setStreamVolume(AudioManager.STREAM_MUSIC, (value * max).roundToInt(), 0) }
            }
        }
        session.gesture = GestureHint(kind, value)
    }

    override fun gestureEnd() {
        gestureHideJob?.cancel()
        gestureHideJob = lifecycleScope.launch {
            delay(700)
            session.gesture = null
        }
    }

    // ---- System UI and PiP --------------------------------------------------------------------------

    private fun hideSystemBars() {
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    private fun matchParent() = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)

    override fun enterPip() {
        if (!session.canPip || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        runCatching { enterPictureInPictureMode(buildPipParams()) }
    }

    @RequiresApi(Build.VERSION_CODES.O)
    private fun buildPipParams(): PictureInPictureParams {
        val playing = native.exo.isPlaying
        val action = RemoteAction(
            Icon.createWithResource(this, if (playing) R.drawable.ic_pip_pause else R.drawable.ic_pip_play),
            getString(if (playing) R.string.pip_pause else R.string.pip_play),
            getString(if (playing) R.string.pip_pause else R.string.pip_play),
            PendingIntent.getBroadcast(this, 1, Intent(ACTION_PIP_TOGGLE).setPackage(packageName),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE),
        )
        val aspect = native.state.aspect.takeIf { it in 0.42f..2.38f } ?: (16f / 9f)
        return PictureInPictureParams.Builder()
            .setAspectRatio(Rational((aspect * 1000).roundToInt(), 1000))
            .setActions(if (session.mode == Mode.NATIVE) listOf(action) else emptyList())
            .apply {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    setAutoEnterEnabled(playing && session.mode == Mode.NATIVE)
                    setSeamlessResizeEnabled(true)
                }
            }
            .build()
    }

    private fun updatePipParams() {
        if (!session.canPip || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        runCatching { setPictureInPictureParams(buildPipParams()) }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (native.exo.isPlaying && Build.VERSION.SDK_INT in Build.VERSION_CODES.O until Build.VERSION_CODES.S) enterPip()
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        session.inPip = isInPictureInPictureMode
        if (!isInPictureInPictureMode && lifecycle.currentState == Lifecycle.State.CREATED) finish()
    }

    private val pipReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == ACTION_PIP_TOGGLE) {
                native.toggle()
                updatePipParams()
            }
        }
    }

    private fun registerPipReceiver() {
        if (!session.canPip) return
        ContextCompat.registerReceiver(this, pipReceiver, IntentFilter(ACTION_PIP_TOGGLE), ContextCompat.RECEIVER_NOT_EXPORTED)
        pipReceiverRegistered = true
    }

}
