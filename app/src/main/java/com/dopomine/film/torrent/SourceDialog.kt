package com.dopomine.film.torrent

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.dopomine.film.appContainer
import com.dopomine.film.data.db.TorrentSource
import com.dopomine.film.data.model.Movie
import kotlinx.coroutines.launch

class SharedMagnet(val value: String, val consume: () -> Unit)
val LocalSharedMagnet = compositionLocalOf<SharedMagnet?> { null }

@Composable
fun SourceDialog(movie: Movie, initial: String = "", onSaved: () -> Unit, onDismiss: () -> Unit) {
    val id = movie.id
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var text by rememberSaveable(id, initial) { mutableStateOf(initial) }
    var error by rememberSaveable(id, initial) { mutableStateOf<String?>(null) }
    var manual by rememberSaveable(id, initial) { mutableStateOf(initial.isNotEmpty()) }
    var saving by remember(id) { mutableStateOf(false) }
    fun save(source: String) {
        if (saving) return
        saving = true
        scope.launch {
            try {
                context.appContainer.database.torrents().attach(TorrentSource(id, source))
                onSaved()
            } catch (e: Exception) { error = e.localizedMessage } finally { saving = false }
        }
    }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        if (uri != null) try {
            context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            save(uri.toString())
        } catch (e: SecurityException) { error = "Провайдер не дал постоянный доступ. Выберите .torrent через «Файлы»" }
    }
    AlertDialog(onDismissRequest = onDismiss, title = { Text("Выбрать раздачу") }, text = {
        Column {
            Text(movie.title)
            if (!manual) ReleaseList(movie, ::save) else {
            OutlinedTextField(value = text, onValueChange = { text = it; error = null }, label = { Text("Magnet-ссылка") })
            TextButton(onClick = { pick.launch(arrayOf("*/*")) }) { Text("Выбрать .torrent-файл") }
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
    }, confirmButton = { if (!manual) TextButton(onClick = { manual = true }) { Text("Своя раздача") } else TextButton(onClick = {
        if (Magnets.valid(text.trim())) save(text.trim()) else error = "Проверьте magnet-ссылку и её хеш"
    }) { Text("Добавить") } }, dismissButton = { TextButton(onClick = onDismiss) { Text("Отмена") } })
}

@Composable
fun TorrentCard(movie: Movie, onWatch: () -> Unit) {
    val id = movie.id
    val shared = LocalSharedMagnet.current
    var open by rememberSaveable(id) { mutableStateOf(false) }
    val state by TorrentService.state.collectAsState()
    Column(Modifier.padding(horizontal = 16.dp)) {
        TextButton(onClick = { open = true }) { Text("Выбрать раздачу") }
        if (state.movieId == id) Text(state.error ?: state.summary())
    }
    if (open || shared != null) {
        val close = { open = false; shared?.consume(); Unit }
        SourceDialog(movie, shared?.value.orEmpty(), { close(); onWatch() }, close)
    }
}
