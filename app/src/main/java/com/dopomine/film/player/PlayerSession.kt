package com.dopomine.film.player

import androidx.compose.runtime.Immutable
import com.dopomine.film.player.skip.Segment
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
enum class Mode { RESOLVING, NATIVE, ERROR }
enum class Sheet { EPISODES, AUDIO, QUALITY, SUBTITLES, SPEED, SKIP }

@Immutable
data class GestureHint(val kind: GestureKind, val value: Float)

/** Everything the player screen shows, besides the playback state itself. */
@Stable
class PlayerSession {
    var title by mutableStateOf("")
    var subtitle by mutableStateOf<String?>(null)
    var mode by mutableStateOf(Mode.RESOLVING)
    var status by mutableStateOf("Ищем видео…")
    var error by mutableStateOf<String?>(null)
    var playable by mutableStateOf<EpisodeList?>(null)
    var season by mutableIntStateOf(0)
    var episode by mutableIntStateOf(0)

    var controlsVisible by mutableStateOf(true)
    var sheet by mutableStateOf<Sheet?>(null)
    var resumedAt by mutableStateOf<Int?>(null)
    var gesture by mutableStateOf<GestureHint?>(null)
    var seekHint by mutableStateOf<String?>(null)
    var inPip by mutableStateOf(false)
    var canPip by mutableStateOf(false)
    var resize by mutableIntStateOf(0)

    // intro skipping
    var segments by mutableStateOf<List<Segment>>(emptyList())
    /** The segment playing right now, offered with a "skip" button. */
    var activeSegment by mutableStateOf<Segment?>(null)
    /** Shown after an automatic skip, with a way back. */
    var skipped by mutableStateOf<Segment?>(null)
    /** Seconds left before the next episode starts on its own (credits with auto-skip on). */
    var nextCountdown by mutableStateOf<Int?>(null)
    var autoSkip by mutableStateOf(false)
    /** The viewer's own intro mark for this title, seconds; [markStart] while marking. */
    var introMark by mutableStateOf<Pair<Int, Int>?>(null)
    var markStart by mutableStateOf<Int?>(null)
    val isSeries: Boolean get() = playable?.seasons?.isNotEmpty() == true
}
