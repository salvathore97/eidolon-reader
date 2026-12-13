import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  FileDown,
  RefreshCw,
  ScrollText,
} from "lucide-react";

function getDeviceId() {
  let id = localStorage.getItem("eidolon_device_id");
  if (!id) {
    id = "dev_" + Math.random().toString(36).slice(2, 11);
    localStorage.setItem("eidolon_device_id", id);
  }
  return id;
}

export default function App() {
  const [view, setView] = useState("library"); // library | series | reader
  const [seriesList, setSeriesList] = useState([]);
  const [activeSeries, setActiveSeries] = useState(null);
  const [chapters, setChapters] = useState([]);
  const [activeChapterIdx, setActiveChapterIdx] = useState(0);
  const [readerMode, setReaderMode] = useState("vertical"); // vertical | paged
  const [pageIdx, setPageIdx] = useState(0);
  const [showHud, setShowHud] = useState(true);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState("");
  const [progressMap, setProgressMap] = useState({});
  const [coverVersion, setCoverVersion] = useState(() => Date.now());

  const deviceId = useMemo(() => getDeviceId(), []);

  async function loadLibrary(sync = false) {
    try {
      setError("");
      if (sync) setSyncing(true);
      else setLoading(true);
      const res = await fetch(`/api/series${sync ? "?sync=1" : ""}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Error cargando biblioteca");
      setSeriesList(data.series || []);
      if (sync) setCoverVersion(Date.now());
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
      setSyncing(false);
    }
  }

  async function loadProgress() {
    try {
      const res = await fetch(`/api/progress/${deviceId}`);
      const data = await res.json();
      const map = {};
      for (const p of data.progress || []) map[p.chapter_id] = p.page_number;
      setProgressMap(map);
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    loadLibrary(false);
    loadProgress();
  }, []);

  useEffect(() => {
    let ws;
    let reconnectTimer;
    let closedByCleanup = false;

    function connectWs() {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg?.type === "library-updated") {
            setCoverVersion(Date.now());
            loadLibrary(false);
            if (activeSeries?.id) {
              fetch(`/api/series/${activeSeries.id}`)
                .then((r) => (r.ok ? r.json() : null))
                .then((data) => {
                  if (data?.series) setActiveSeries(data.series);
                  if (data?.chapters) setChapters(data.chapters);
                })
                .catch(() => {});
            }
          }
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        if (!closedByCleanup) {
          reconnectTimer = setTimeout(connectWs, 5000);
        }
      };
    }

    connectWs();
    return () => {
      closedByCleanup = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) ws.close();
    };
  }, [activeSeries?.id]);

  async function openSeries(s, sync = false) {
    try {
      setError("");
      setLoading(true);
      const res = await fetch(`/api/series/${s.id}${sync ? "?sync=1" : ""}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Error cargando serie");
      setActiveSeries(data.series);
      setChapters(data.chapters || []);
      setView("series");
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  function openChapter(idx) {
    setActiveChapterIdx(idx);
    setPageIdx(0);
    setShowHud(true);
    setView("reader");
    const ch = chapters[idx];
    if (ch) {
      fetch(`/api/chapter/${ch.id}/view`, { method: "POST" }).catch(() => {});
      fetch("/api/progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId, chapterId: ch.id, pageNumber: 1 }),
      }).catch(() => {});
      setProgressMap((prev) => ({ ...prev, [ch.id]: 1 }));
      setChapters((prev) =>
        prev.map((item, i) => (i === idx ? { ...item, views: (item.views || 0) + 1 } : item))
      );
    }
  }

  const activeChapter = chapters[activeChapterIdx] || null;
  const pageNumbers = useMemo(() => {
    if (!activeChapter) return [];
    const total = Math.max(1, Number(activeChapter.page_count || 1));
    return Array.from({ length: total }, (_, i) => i);
  }, [activeChapter]);

  // Preload next 2 pages in paged mode so turning pages is instant
  useEffect(() => {
    if (view !== "reader" || !activeChapter || readerMode !== "paged") return;
    const total = pageNumbers.length;
    for (const nextP of [pageIdx + 1, pageIdx + 2]) {
      if (nextP < total) {
        const img = new Image();
        img.src = `/api/page/${activeChapter.id}/${nextP}`;
      }
    }
  }, [view, activeChapter, readerMode, pageIdx, pageNumbers.length]);

  if (view === "reader" && activeChapter) {
    const hasPrev = activeChapterIdx > 0;
    const hasNext = activeChapterIdx < chapters.length - 1;

    return (
      <div className="min-h-screen bg-black text-slate-100 flex flex-col select-none">
        {showHud && (
          <header
            style={{ paddingTop: "max(0.75rem, env(safe-area-inset-top))" }}
            className="fixed top-0 inset-x-0 z-30 bg-black/90 backdrop-blur-md border-b border-white/10 px-3 pb-2.5 flex items-center justify-between gap-2"
          >
            <button
              onClick={() => setView("series")}
              className="p-2 rounded-xl bg-white/10 hover:bg-white/20 active:scale-95 transition"
              aria-label="Volver"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div className="min-w-0 flex-1 text-center">
              <p className="text-xs text-violet-400 font-medium truncate">{activeSeries?.title}</p>
              <h1 className="text-sm font-semibold truncate">{activeChapter.title}</h1>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => setReaderMode((m) => (m === "vertical" ? "paged" : "vertical"))}
                className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs flex items-center gap-1"
                title="Cambiar modo de lectura"
              >
                {readerMode === "vertical" ? <ScrollText className="w-4 h-4" /> : <BookOpen className="w-4 h-4" />}
              </button>
              <a
                href={`/api/chapter/${activeChapter.id}/pdf`}
                className="p-2 rounded-xl bg-violet-600 hover:bg-violet-500 text-white"
                title="Descargar PDF"
              >
                <Download className="w-4 h-4" />
              </a>
            </div>
          </header>
        )}

        <main
          onClick={() => setShowHud((s) => !s)}
          className="flex-1 pt-14 pb-20 flex flex-col items-center justify-center"
        >
          {readerMode === "vertical" ? (
            <div className="w-full max-w-2xl mx-auto flex flex-col gap-1">
              {pageNumbers.map((p) => (
                <div
                  key={`${activeChapter.id}-${p}`}
                  className="w-full min-h-[65vh] bg-zinc-950 flex items-center justify-center relative"
                >
                  <span className="absolute text-xs text-zinc-600 pointer-events-none">
                    Cargando página {p + 1}...
                  </span>
                  <img
                    src={`/api/page/${activeChapter.id}/${p}`}
                    alt={`Página ${p + 1}`}
                    loading={p < 3 ? "eager" : "lazy"}
                    decoding="async"
                    className="relative z-10 w-full h-auto"
                  />
                </div>
              ))}
            </div>
          ) : (
            <div className="w-full max-w-2xl mx-auto flex flex-col items-center px-2">
              <div className="min-h-[75vh] w-full flex items-center justify-center relative">
                <span className="absolute text-xs text-zinc-500 pointer-events-none">
                  Cargando página {pageIdx + 1}...
                </span>
                <img
                  key={`${activeChapter.id}-${pageIdx}`}
                  src={`/api/page/${activeChapter.id}/${pageIdx}`}
                  alt={`Página ${pageIdx + 1}`}
                  className="relative z-10 max-h-[82vh] w-auto object-contain rounded"
                />
              </div>
              <div
                onClick={(e) => e.stopPropagation()}
                className="mt-3 flex items-center gap-4 text-xs text-slate-300"
              >
                <button
                  disabled={pageIdx <= 0}
                  onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
                  className="px-3 py-1.5 rounded-lg bg-white/10 disabled:opacity-30"
                >
                  Ant. Pág
                </button>
                <span>
                  {pageIdx + 1} / {pageNumbers.length}
                </span>
                <button
                  disabled={pageIdx >= pageNumbers.length - 1}
                  onClick={() => setPageIdx((p) => Math.min(pageNumbers.length - 1, p + 1))}
                  className="px-3 py-1.5 rounded-lg bg-white/10 disabled:opacity-30"
                >
                  Sig. Pág
                </button>
              </div>
            </div>
          )}
        </main>

        {showHud && (
          <footer
            style={{ paddingBottom: "max(0.75rem, env(safe-area-inset-bottom))" }}
            className="fixed bottom-0 inset-x-0 z-30 bg-black/90 backdrop-blur-md border-t border-white/10 px-4 pt-3 flex items-center justify-between gap-3"
          >
            <button
              disabled={!hasPrev}
              onClick={() => openChapter(activeChapterIdx - 1)}
              className="flex-1 py-2.5 px-3 rounded-xl bg-white/10 disabled:opacity-30 flex items-center justify-center gap-1.5 text-sm font-medium"
            >
              <ChevronLeft className="w-4 h-4" /> Anterior
            </button>
            <button
              disabled={!hasNext}
              onClick={() => openChapter(activeChapterIdx + 1)}
              className="flex-1 py-2.5 px-3 rounded-xl bg-violet-600 hover:bg-violet-500 disabled:opacity-30 flex items-center justify-center gap-1.5 text-sm font-medium"
            >
              Siguiente <ChevronRight className="w-4 h-4" />
            </button>
          </footer>
        )}
      </div>
    );
  }

  if (view === "series" && activeSeries) {
    return (
      <div className="min-h-screen bg-[#090b10] text-slate-100 pb-10">
        <header
          style={{ paddingTop: "max(0.75rem, env(safe-area-inset-top))" }}
          className="sticky top-0 z-20 bg-[#090b10]/90 backdrop-blur border-b border-white/10 px-4 pb-3 flex items-center justify-between"
        >
          <button
            onClick={() => setView("library")}
            className="flex items-center gap-2 text-sm text-slate-300 hover:text-white"
          >
            <ArrowLeft className="w-5 h-5" /> Biblioteca
          </button>
          <button
            onClick={() => openSeries(activeSeries, true)}
            className="p-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300"
            title="Actualizar capítulos"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </header>

        <div className="max-w-2xl mx-auto px-4 pt-5">
          <div className="flex gap-4 items-start">
            {activeSeries.cover_path && (
              <img
                src={`/api/image?path=${encodeURIComponent(activeSeries.cover_path)}&v=${encodeURIComponent(activeSeries.updated_at || "")}&t=${coverVersion}`}
                alt={activeSeries.title}
                className="w-28 sm:w-36 aspect-[2/3] object-cover rounded-xl shadow-lg border border-white/10 shrink-0"
              />
            )}
            <div className="flex-1 min-w-0">
              <h1 className="text-2xl font-bold tracking-tight">{activeSeries.title}</h1>
              <p className="text-xs text-cyan-400 mt-1">{chapters.length} capítulos disponibles</p>
              <a
                href={`/api/series/${activeSeries.id}/pdf`}
                className="mt-4 inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-violet-600 to-cyan-600 hover:opacity-95 text-sm font-semibold shadow-lg shadow-violet-950/40"
              >
                <FileDown className="w-4 h-4" />
                Descargar Tomo Completo (PDF)
              </a>
            </div>
          </div>

          <h2 className="mt-7 mb-3 text-sm font-semibold uppercase tracking-wider text-slate-400">
            Capítulos en orden
          </h2>
          <div className="space-y-2.5">
            {chapters.map((ch, idx) => {
              const read = Boolean(progressMap[ch.id]);
              return (
                <div
                  key={ch.id}
                  className="flex items-center justify-between gap-3 p-3 rounded-2xl bg-white/[0.04] border border-white/10 hover:border-violet-500/40 transition"
                >
                  <button
                    onClick={() => openChapter(idx)}
                    className="flex-1 text-left min-w-0 flex items-center gap-3"
                  >
                    <span className="w-8 h-8 rounded-lg bg-violet-500/20 text-violet-300 text-xs font-bold flex items-center justify-center shrink-0">
                      {idx + 1}
                    </span>
                    <div className="min-w-0">
                      <p className={`text-sm font-medium truncate ${read ? "text-slate-400" : "text-white"}`}>
                        {ch.title}
                      </p>
                      <p className="text-[11px] text-slate-500 flex items-center gap-2">
                        <span>{ch.page_count} pág.</span>
                        <span className="inline-flex items-center gap-1">
                          <Eye className="w-3 h-3" /> {ch.views || 0}
                        </span>
                        {read ? <span>• Leído</span> : null}
                      </p>
                    </div>
                  </button>
                  <a
                    href={`/api/chapter/${ch.id}/pdf`}
                    className="px-3 py-2 rounded-xl bg-white/5 hover:bg-violet-600/30 border border-white/10 text-xs font-medium flex items-center gap-1.5 shrink-0"
                    title="Descargar capítulo en PDF"
                  >
                    <Download className="w-3.5 h-3.5" /> PDF
                  </a>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#090b10] text-slate-100 pb-12">
      <header
        style={{ paddingTop: "max(0.875rem, env(safe-area-inset-top))" }}
        className="sticky top-0 z-20 bg-[#090b10]/90 backdrop-blur border-b border-white/10 px-4 pb-3.5 flex items-center justify-between"
      >
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-violet-500 to-cyan-500 flex items-center justify-center font-black text-sm">
            E
          </div>
          <div>
            <h1 className="text-base font-bold leading-none">EIDOLON Reader</h1>
            <p className="text-[11px] text-slate-400 mt-0.5">Biblioteca Manga &amp; PDF</p>
          </div>
        </div>
        <button
          onClick={() => loadLibrary(true)}
          disabled={syncing}
          className="px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium flex items-center gap-1.5"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${syncing ? "animate-spin" : ""}`} />
          {syncing ? "Sincronizando..." : "Sincronizar"}
        </button>
      </header>

      <main className="max-w-3xl mx-auto px-4 pt-6">
        {error && (
          <div className="mb-4 p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300 text-xs">
            {error}
          </div>
        )}

        {loading ? (
          <div className="py-20 text-center text-sm text-slate-400">Cargando biblioteca desde Kavita...</div>
        ) : seriesList.length === 0 ? (
          <div className="py-20 text-center text-sm text-slate-400">
            No se encontraron mangas publicados. Pulsa <b>Sincronizar</b>.
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
            {seriesList.map((s) => (
              <div
                key={s.id}
                className="group rounded-2xl bg-white/[0.04] border border-white/10 overflow-hidden flex flex-col hover:border-violet-500/50 transition"
              >
                <button onClick={() => openSeries(s)} className="text-left flex-1 flex flex-col">
                  <div className="aspect-[2/3] w-full bg-zinc-900 overflow-hidden">
                    {s.cover_path ? (
                      <img
                        src={`/api/image?path=${encodeURIComponent(s.cover_path)}&v=${encodeURIComponent(s.updated_at || "")}&t=${coverVersion}`}
                        alt={s.title}
                        className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-slate-600 text-xs">
                        Sin portada
                      </div>
                    )}
                  </div>
                  <div className="p-3">
                    <h2 className="text-sm font-semibold line-clamp-1">{s.title}</h2>
                    <p className="text-[11px] text-slate-400 mt-0.5 flex items-center gap-2">
                      <span>{s.chapter_count} cap.</span>
                      <span className="inline-flex items-center gap-1 text-cyan-400">
                        <Eye className="w-3 h-3" /> {s.total_views || 0}
                      </span>
                    </p>
                  </div>
                </button>
                <a
                  href={`/api/series/${s.id}/pdf`}
                  className="mx-3 mb-3 py-2 rounded-xl bg-violet-600/20 hover:bg-violet-600/40 border border-violet-500/30 text-violet-200 text-xs font-medium flex items-center justify-center gap-1.5"
                >
                  <FileDown className="w-3.5 h-3.5" /> PDF Completo
                </a>
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
