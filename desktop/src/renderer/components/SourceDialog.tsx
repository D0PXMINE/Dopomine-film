import { useEffect, useMemo, useState } from "react";
import type { Movie } from "../../shared/types";
import type { Release, TorrentState } from "../../shared/torrent";
import { infoHash, summary, validMagnet } from "../../shared/torrent";
import { api } from "../lib/api";
import { Icon } from "./icons";
import { Modal, Spinner } from "./primitives";

/**
 * "Выбрать раздачу": the releases JacRed lists for the title (best first), or the viewer's own
 * magnet or .torrent file. Saving a release calls [onSaved]; the player starts it.
 */
export function SourceDialog({ movie, open, onSaved, onClose }: { movie: Movie; open: boolean; onSaved: () => void; onClose: () => void }) {
  const [manual, setManual] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [current, setCurrent] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setManual(false);
    setText("");
    setError(null);
    void api.torrent.source(movie.id).then(setCurrent);
  }, [open, movie.id]);

  const save = async (run: () => Promise<unknown>) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const r = await run();
      if (r !== null) onSaved();
    } catch (e) {
      setError(String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
    } finally {
      setSaving(false);
    }
  };

  const add = () => {
    const magnet = text.trim();
    if (!validMagnet(magnet)) {
      setError("Проверьте magnet-ссылку и её хеш");
      return;
    }
    void save(() => api.torrent.attach(movie.id, magnet));
  };

  return (
    <Modal open={open} onClose={onClose} className="wide source-dialog" label="Выбрать раздачу">
      <div className="modal-body">
        <h2 className="modal-title">Выбрать раздачу</h2>
        <p className="modal-subtitle">{[movie.title, movie.year].filter(Boolean).join(" · ")}</p>
        {!manual
          ? <ReleaseList movie={movie} current={current} disabled={saving} onPick={r => void save(() => api.torrent.attach(movie.id, r.magnet))} />
          : (
            <div className="manual-source">
              <label className="field block">
                <input data-autofocus value={text} spellCheck={false} placeholder="magnet:?xt=urn:btih:…" aria-label="Magnet-ссылка"
                  onChange={e => { setText(e.target.value); setError(null); }} onKeyDown={e => e.key == "Enter" && add()} />
              </label>
              <button type="button" className="btn" disabled={saving} onClick={() => void save(() => api.torrent.attachFile(movie.id))}>
                <Icon name="folder-open" size={14} /> Выбрать .torrent-файл
              </button>
              <p className="muted small">Приложение сохранит ссылку или копию .torrent и номера серий. Во время просмотра куски хранятся во временном буфере и раздаются другим участникам.</p>
            </div>
          )}
        {error && <div className="form-error"><Icon name="triangle-alert" size={14} /> {error}</div>}
        <div className="modal-footer">
          {manual
            ? <button type="button" className="btn ghost" onClick={() => { setManual(false); setError(null); }}>Раздачи JacRed</button>
            : <button type="button" className="btn ghost" onClick={() => setManual(true)}><Icon name="link" size={14} /> Своя раздача</button>}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Отмена</button>
          {manual && <button type="button" className="btn primary" disabled={saving} onClick={add}>{saving ? <Spinner size={14} /> : null} Добавить</button>}
        </div>
      </div>
    </Modal>
  );
}

function ReleaseList({ movie, current, disabled, onPick }: { movie: Movie; current: string | null; disabled: boolean; onPick: (r: Release) => void }) {
  const [attempt, setAttempt] = useState(0);
  const [rows, setRows] = useState<Release[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    let alive = true;
    setRows(null);
    setFailure(null);
    api.torrent.releases(movie).then(
      r => alive && (r.rows ? setRows(r.rows) : setFailure(r.error)),
      () => alive && setFailure("JacRed не ответил или вернул некорректный список."),
    );
    return () => {
      alive = false;
    };
  }, [movie, attempt]);

  const shown = useMemo(() => {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
    return (rows ?? []).filter(r => words.every(w => `${r.title} ${r.description}`.toLowerCase().includes(w)));
  }, [rows, filter]);
  const currentHash = current ? infoHash(current) : null;

  if (failure != null || rows?.length === 0) {
    return (
      <div className="release-state">
        <p>{failure ?? "Для этого тайтла раздач не найдено."}</p>
        <button type="button" className="btn" onClick={() => setAttempt(a => a + 1)}><Icon name="refresh-cw" size={14} /> Повторить поиск</button>
      </div>
    );
  }
  if (rows == null) return <div className="release-state mono muted"><Spinner size={14} /> Ищем раздачи в JacRed…</div>;
  return (
    <>
      <label className="field block release-filter">
        <Icon name="search" size={14} />
        <input data-autofocus value={filter} spellCheck={false} placeholder="Фильтр: 1080p, дубляж, сезон 2…" aria-label="Фильтр раздач" onChange={e => setFilter(e.target.value)} />
      </label>
      <div className="release-list scroll" role="list">
        {shown.map(r => {
          const selected = currentHash != null && infoHash(r.magnet) == currentHash;
          return (
            <button key={r.magnet} type="button" role="listitem" className={`release-row ${selected ? "selected" : ""}`} disabled={disabled} onClick={() => onPick(r)}>
              <span className="release-title">{r.title}</span>
              <span className="mono release-detail">{r.description}{selected ? " · выбрана" : ""}</span>
            </button>
          );
        })}
        {shown.length == 0 && <div className="release-state muted">Ничего не подходит под фильтр</div>}
      </div>
      <div className="mono muted small release-count">{shown.length == rows.length ? `${rows.length} раздач` : `${shown.length} из ${rows.length}`} · JacRed</div>
    </>
  );
}

/** The state of the title's running session, if one runs (on the title's page). */
export function TorrentStatus({ movieId }: { movieId: number }) {
  const [state, setState] = useState<TorrentState | null>(null);
  useEffect(() => {
    void api.torrent.state().then(setState);
    return api.torrent.onState(setState);
  }, []);
  if (!state || state.movieId != movieId || !state.session || state.error == "Просмотр остановлен") return null;
  return (
    <div className="torrent-status mono">
      <span className="truncate">{state.error ?? summary(state)}</span>
      {!state.error && <button type="button" className="btn sm" onClick={() => void api.torrent.stop(state.session)}><Icon name="square" size={12} /> Остановить</button>}
    </div>
  );
}
