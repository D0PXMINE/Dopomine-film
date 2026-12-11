package com.dopomine.film.player

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.dopomine.film.data.db.EpisodeMapping
import com.dopomine.film.torrent.TorrentFile

@Composable
fun FilePicker(files: List<TorrentFile>, mappings: List<EpisodeMapping>, series: Boolean, last: Pair<Int,Int>?,
               numbersOf: (TorrentFile) -> Pair<Int,Int>?, onPick: (TorrentFile, Pair<Int,Int>?) -> Unit, onDismiss: () -> Unit) {
    fun numbers(f: TorrentFile) = mappings.firstOrNull { it.fileIndex == f.index }?.let { it.season to it.episode } ?: numbersOf(f) ?: f.episode()
    val previous = files.firstOrNull { last != null && numbers(it) == last }
    var index by rememberSaveable { mutableIntStateOf(previous?.index ?: files.first().index) }
    val selected = files.firstOrNull { it.index == index } ?: files.first()
    val n = numbers(selected)
    var season by rememberSaveable(index) { mutableStateOf(n?.first?.toString().orEmpty()) }
    var episode by rememberSaveable(index) { mutableStateOf(n?.second?.toString().orEmpty()) }
    val mapping = season.toIntOrNull()?.takeIf { it >= 0 }?.let { s -> episode.toIntOrNull()?.takeIf { it > 0 }?.let { s to it } }
    val conflict = mapping != null && mappings.any { it.fileIndex != index && (it.season to it.episode) == mapping }
    AlertDialog(onDismissRequest = onDismiss, title = { Text("Файл для просмотра") }, text = {
        Column {
            LazyColumn(Modifier.heightIn(max = 160.dp)) {
                items(files, key = { it.index }) { f ->
                    Row(Modifier.fillMaxWidth().clickable { index = f.index }.padding(6.dp)) {
                        RadioButton(selected = f.index == index, onClick = null)
                        Text(f.name, modifier = Modifier.padding(start = 8.dp))
                    }
                }
            }
            if (series) {
                Row {
                    OutlinedTextField(season, { season = it.filter(Char::isDigit).take(3) }, Modifier.weight(1f), label = { Text("Сезон") })
                    OutlinedTextField(episode, { episode = it.filter(Char::isDigit).take(4) }, Modifier.weight(1f), label = { Text("Серия") })
                }
                if (conflict) Text("Этот номер уже привязан к другому файлу")
            }
        }
    }, confirmButton = { TextButton(onClick = { onPick(selected, if (series) mapping else null) }, enabled = !series || mapping != null && !conflict) { Text("Смотреть") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Назад") } })
}
