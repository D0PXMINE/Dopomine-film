import { useEffect, useMemo, useState } from "react";
import type { EpisodeMapping, TorrentFile } from "../../shared/torrent";
import { baseName, numbersOf } from "../../shared/torrent";
import { bytes } from "../lib/format";
import { Modal } from "../components/primitives";

const natural = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });

/**
 * The video of a multi-file torrent to watch; for a show also its season and episode, guessed from
 * the name and fixed by hand where it is wrong (a number already given to another file is refused).
 */
export function FilePicker({ open, files, mappings, series, last, place, onPick, onClose }: {
  open: boolean;
  files: TorrentFile[];
  mappings: EpisodeMapping[];
  series: boolean;
  last: [number, number] | null;
  /** The numbers the player gives a file (from its name, or its place among the show's videos). */
  place?: (file: TorrentFile) => [number, number] | null;
  onPick: (file: TorrentFile, numbers: [number, number] | null) => void;
  onClose: () => void;
}) {
  const guess = (f: TorrentFile) => mappings.some(m => m.fileIndex == f.index) ? numbersOf(f, mappings) : place?.(f) ?? numbersOf(f, mappings);
  const sorted = useMemo(() => [...files].sort((a, b) => natural.compare(a.name, b.name)), [files]);
  const initial = () => {
    const previous = last && sorted.find(f => { const n = guess(f); return n?.[0] == last[0] && n?.[1] == last[1]; });
    return (previous ?? sorted[0])?.index ?? -1;
  };
  const [index, setIndex] = useState(initial);
  const selected = sorted.find(f => f.index == index) ?? sorted[0];
  const [season, setSeason] = useState("");
  const [episode, setEpisode] = useState("");

  useEffect(() => {
    if (open) setIndex(initial());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => {
    const n = selected ? guess(selected) : null;
    setSeason(n ? String(n[0]) : "");
    setEpisode(n ? String(n[1]) : "");
  }, [selected, mappings]);

  if (!selected) return null;
  const s = /^\d+$/.test(season) ? Number(season) : NaN;
  const e = /^\d+$/.test(episode) ? Number(episode) : NaN;
  const mapping: [number, number] | null = s >= 0 && e > 0 ? [s, e] : null;
  const conflict = mapping != null && mappings.some(m => m.fileIndex != selected.index && m.season == mapping[0] && m.episode == mapping[1]);
  const ready = !series || (mapping != null && !conflict);

  return (
    <Modal open={open} onClose={onClose} className="wide file-picker" label="Файл для просмотра">
      <div className="modal-body">
        <h2 className="modal-title">Файл для просмотра</h2>
        <p className="modal-subtitle">{series ? "Выберите видео и проверьте сезон и серию" : "В раздаче несколько видео"}</p>
        <div className="file-list scroll" role="radiogroup" aria-label="Видео раздачи">
          {sorted.map(f => {
            const n = guess(f);
            return (
              <button key={f.index} type="button" role="radio" aria-checked={f.index == selected.index} className={`file-row ${f.index == selected.index ? "selected" : ""}`}
                onClick={() => setIndex(f.index)} onDoubleClick={() => !series && onPick(f, null)}>
                <span className="radio" />
                <span className="file-name" title={f.name}>{baseName(f.name)}{f.name.includes("/") && <span className="muted"> · {f.name.slice(0, f.name.lastIndexOf("/"))}</span>}</span>
                <span className="mono muted">{series && n ? `S${n[0]}E${n[1]} · ` : ""}{bytes(f.size)}</span>
              </button>
            );
          })}
        </div>
        {series && (
          <div className="episode-fields">
            <label className="field"><span className="caps">Сезон</span><input inputMode="numeric" value={season} onChange={ev => setSeason(ev.target.value.replace(/\D/g, "").slice(0, 3))} /></label>
            <label className="field"><span className="caps">Серия</span><input inputMode="numeric" value={episode} onChange={ev => setEpisode(ev.target.value.replace(/\D/g, "").slice(0, 4))} /></label>
            {conflict && <span className="form-error">Этот номер уже привязан к другому файлу</span>}
          </div>
        )}
        <div className="modal-footer">
          <button type="button" className="btn" onClick={onClose}>Назад</button>
          <button type="button" className="btn primary" disabled={!ready} onClick={() => onPick(selected, series ? mapping : null)}>Смотреть</button>
        </div>
      </div>
    </Modal>
  );
}
