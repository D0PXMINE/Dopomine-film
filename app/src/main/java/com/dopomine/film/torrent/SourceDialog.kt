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
import kotlinx.coroutines.launch

class SharedMagnet(val value: String, val consume: () -> Unit)
val LocalSharedMagnet = compositionLocalOf<SharedMagnet?> { null }

@Composable
fun SourceDialog(id: Int, title: String, initial: String = "", onSaved: () -> Unit, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var text by rememberSaveable(id, initial) { mutableStateOf(initial) }
    var error by rememberSaveable { mutableStateOf<String?>(null) }
    fun save(source: String) {
        scope.launch {
            try {
                context.appContainer.database.torrents().attach(TorrentSource(id, source))
                onSaved()
            } catch (e: Exception) { error = e.localizedMessage }
        }
    }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        if (uri != null) try {
            context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            save(uri.toString())
        } catch (e: SecurityException) { error = "Провайдер не дал постоянный доступ. Выберите .torrent через «Файлы»" }
    }
    AlertDialog(onDismissRequest = onDismiss, title = { Text("Добавить раздачу") }, text = {
        Column {
            Text(title)
            OutlinedTextField(value = text, onValueChange = { text = it; error = null }, label = { Text("Magnet-ссылка") })
            TextButton(onClick = { pick.launch(arrayOf("*/*")) }) { Text("Выбрать .torrent-файл") }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
    }, confirmButton = { TextButton(onClick = {
        if (Magnets.valid(text.trim())) save(text.trim()) else error = "Проверьте magnet-ссылку и её хеш"
    }) { Text("Добавить") } }, dismissButton = { TextButton(onClick = onDismiss) { Text("Отмена") } })
}

@Composable
fun TorrentCard(id: Int, title: String) {
    val context = LocalContext.current
    val source by remember(id) { context.appContainer.database.torrents().observe(id) }.collectAsState(initial = null)
    val shared = LocalSharedMagnet.current
    var open by rememberSaveable(id) { mutableStateOf(false) }
    val state by TorrentService.state.collectAsState()
    Column(Modifier.padding(horizontal = 16.dp)) {
        TextButton(onClick = { open = true }) { Text(if (source == null) "Добавить раздачу" else "Добавить другую раздачу") }
        if (state.movieId == id) Text(state.error ?: state.summary())
    }
    if (open || shared != null) {
        val close = { open = false; shared?.consume(); Unit }
        SourceDialog(id, title, shared?.value.orEmpty(), close, close)
    }
}
