import express from "express";
import http from "node:http";
import { WebSocketServer } from "ws";
import Database from "better-sqlite3";
import { XMLParser } from "fast-xml-parser";
import PDFDocument from "pdfkit";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const KAVITA_OPDS_URL = (process.env.KAVITA_OPDS_URL || "").replace(/\/+$/, "");
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const PAGE_CACHE_DIR = path.join(DATA_DIR, "page_cache");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PAGE_CACHE_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, "eidolon.db"));

db.exec(`
  CREATE TABLE IF NOT EXISTS series (
    id TEXT PRIMARY KEY,
    library_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT DEFAULT '',
    cover_path TEXT DEFAULT '',
    updated_at TEXT DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS chapters (
    id TEXT PRIMARY KEY,
    series_id TEXT NOT NULL,
    volume_id TEXT DEFAULT '',
    title TEXT NOT NULL,
    summary TEXT DEFAULT '',
    cover_path TEXT DEFAULT '',
    stream_template TEXT NOT NULL,
    page_count INTEGER DEFAULT 1,
    sort_order INTEGER DEFAULT 0,
    updated_at TEXT DEFAULT '',
    FOREIGN KEY (series_id) REFERENCES series(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS progress (
    device_id TEXT NOT NULL,
    chapter_id TEXT NOT NULL,
    page_number INTEGER DEFAULT 0,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (device_id, chapter_id)
  );
  CREATE TABLE IF NOT EXISTS page_views (
    chapter_id TEXT NOT NULL,
    page_number INTEGER NOT NULL,
    views INTEGER DEFAULT 0,
    PRIMARY KEY (chapter_id, page_number)
  );
`);

try { db.exec("ALTER TABLE chapters ADD COLUMN views INTEGER DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE chapters ADD COLUMN pdf_downloads INTEGER DEFAULT 0"); } catch {}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  isArray: (name) => ["entry", "link"].includes(name),
});

function getKavitaOrigin() {
  if (!KAVITA_OPDS_URL) return "";
  const u = new URL(KAVITA_OPDS_URL);
  return u.origin;
}

async function fetchXml(targetUrl) {
  const res = await fetch(targetUrl, {
    headers: { Accept: "application/atom+xml, application/xml, text/xml" },
  });
  if (!res.ok) throw new Error(`Kavita OPDS error ${res.status} on ${targetUrl}`);
  const text = await res.text();
  return xmlParser.parse(text);
}

function findLink(links, relMatch) {
  if (!Array.isArray(links)) return null;
  return links.find((l) => l["@_rel"] && l["@_rel"].includes(relMatch)) || null;
}

function cleanTitle(raw) {
  return String(raw || "")
    .replace(/^[⭘⬤◐◑◒◓\s]+/, "")
    .trim();
}

function extractChapterNumber(title) {
  const m = title.match(/(?:cap[ií]tulo|cap|ch|chapter|ep)\s*0*(\d+)/i) || title.match(/(\d+)/);
  return m ? Number(m[1]) : 9999;
}

async function syncFromKavita() {
  if (!KAVITA_OPDS_URL) {
    throw new Error("KAVITA_OPDS_URL no está configurada");
  }
  const origin = getKavitaOrigin();
  const libsFeed = await fetchXml(`${KAVITA_OPDS_URL}/libraries`);
  const libEntries = libsFeed?.feed?.entry || [];

  const upsertSeries = db.prepare(`
    INSERT INTO series (id, library_id, title, summary, cover_path, updated_at)
    VALUES (@id, @library_id, @title, @summary, @cover_path, @updated_at)
    ON CONFLICT(id) DO UPDATE SET
      library_id = excluded.library_id,
      title = excluded.title,
      summary = excluded.summary,
      cover_path = excluded.cover_path,
      updated_at = excluded.updated_at
  `);

  const upsertChapter = db.prepare(`
    INSERT INTO chapters (id, series_id, volume_id, title, summary, cover_path, stream_template, page_count, sort_order, updated_at)
    VALUES (@id, @series_id, @volume_id, @title, @summary, @cover_path, @stream_template, @page_count, @sort_order, @updated_at)
    ON CONFLICT(id) DO UPDATE SET
      series_id = excluded.series_id,
      volume_id = excluded.volume_id,
      title = excluded.title,
      summary = excluded.summary,
      cover_path = excluded.cover_path,
      stream_template = excluded.stream_template,
      page_count = excluded.page_count,
      sort_order = excluded.sort_order,
      updated_at = excluded.updated_at
  `);

  const activeSeriesIds = [];
  const activeChapterIds = [];

  for (const lib of libEntries) {
    const libId = String(lib.id);
    const libSub = findLink(lib.link, "subsection");
    if (!libSub) continue;

    const seriesFeed = await fetchXml(`${origin}${libSub["@_href"]}`);
    const seriesEntries = seriesFeed?.feed?.entry || [];

    for (const s of seriesEntries) {
      const seriesId = String(s.id);
      activeSeriesIds.push(seriesId);
      const coverLink = findLink(s.link, "opds-spec.org/image");
      upsertSeries.run({
        id: seriesId,
        library_id: libId,
        title: String(s.title || "Sin título"),
        summary: String(s.summary?.["#text"] || s.summary || ""),
        cover_path: coverLink ? coverLink["@_href"] : "",
        updated_at: String(s.updated || ""),
      });

      const seriesSub = findLink(s.link, "subsection");
      if (!seriesSub) continue;

      const chFeed = await fetchXml(`${origin}${seriesSub["@_href"]}`);
      const chEntries = chFeed?.feed?.entry || [];

      const seen = new Set();
      for (const ch of chEntries) {
        const rawTitle = String(ch.title || "");
        if (rawTitle.toLowerCase().startsWith("continuar leyendo")) continue;
        const chId = String(ch.id);
        if (seen.has(chId)) continue;
        seen.add(chId);
        activeChapterIds.push(chId);

        const streamLink = findLink(ch.link, "opds-pse/stream");
        if (!streamLink) continue;

        const chCover = findLink(ch.link, "opds-spec.org/image");
        const pageCount = Number(streamLink["@_count"] || 1);
        const title = cleanTitle(rawTitle);
        const volMatch = streamLink["@_href"].match(/volumeId=(\d+)/);

        upsertChapter.run({
          id: chId,
          series_id: seriesId,
          volume_id: volMatch ? volMatch[1] : "",
          title,
          summary: String(ch.summary?.["#text"] || ch.summary || ""),
          cover_path: chCover ? chCover["@_href"] : "",
          stream_template: streamLink["@_href"],
          page_count: pageCount,
          sort_order: extractChapterNumber(title),
          updated_at: String(ch.updated || ""),
        });
      }
    }
  }

  if (activeSeriesIds.length > 0) {
    const placeholders = activeSeriesIds.map(() => "?").join(",");
    db.prepare(`DELETE FROM series WHERE id NOT IN (${placeholders})`).run(...activeSeriesIds);
  } else {
    db.prepare("DELETE FROM series").run();
  }
  if (activeChapterIds.length > 0) {
    const placeholders = activeChapterIds.map(() => "?").join(",");
    db.prepare(`DELETE FROM chapters WHERE id NOT IN (${placeholders})`).run(...activeChapterIds);
  } else {
    db.prepare("DELETE FROM chapters").run();
  }
}

const app = express();
app.use(express.json());

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, opdsConfigured: Boolean(KAVITA_OPDS_URL) });
});

app.get("/api/series", async (req, res) => {
  try {
    const count = db.prepare("SELECT COUNT(*) as c FROM series").get().c;
    if (count === 0 || req.query.sync === "1") {
      await syncFromKavita();
    }
    const rows = db.prepare(`
      SELECT s.*,
        (SELECT COUNT(*) FROM chapters c WHERE c.series_id = s.id) as chapter_count,
        (SELECT COALESCE(SUM(c.views), 0) FROM chapters c WHERE c.series_id = s.id) as total_views,
        (SELECT COALESCE(SUM(c.pdf_downloads), 0) FROM chapters c WHERE c.series_id = s.id) as total_pdf_downloads
      FROM series s
      ORDER BY s.title ASC
    `).all();
    res.json({ series: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/series/:id", async (req, res) => {
  try {
    let series = db.prepare("SELECT * FROM series WHERE id = ?").get(req.params.id);
    if (!series || req.query.sync === "1") {
      await syncFromKavita();
      series = db.prepare("SELECT * FROM series WHERE id = ?").get(req.params.id);
    }
    if (!series) return res.status(404).json({ error: "Serie no encontrada" });

    const chapters = db
      .prepare("SELECT * FROM chapters WHERE series_id = ? ORDER BY sort_order ASC, CAST(id AS INTEGER) ASC")
      .all(series.id);
    res.json({ series, chapters });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/image", async (req, res) => {
  try {
    const rel = String(req.query.path || "");
    if (!rel.startsWith("/api/")) {
      return res.status(400).send("Invalid image path");
    }
    const upstream = await fetch(`${getKavitaOrigin()}${rel}`);
    if (!upstream.ok) return res.status(upstream.status).send("Upstream image error");
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "image/jpeg");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post("/api/chapter/:chapterId/view", (req, res) => {
  db.prepare("UPDATE chapters SET views = COALESCE(views, 0) + 1 WHERE id = ?").run(req.params.chapterId);
  res.json({ ok: true });
});

app.get("/api/stats", (_req, res) => {
  const seriesStats = db.prepare(`
    SELECT s.id, s.title,
      COALESCE(SUM(c.views), 0) as total_views,
      COALESCE(SUM(c.pdf_downloads), 0) as total_pdf_downloads
    FROM series s
    LEFT JOIN chapters c ON c.series_id = s.id
    GROUP BY s.id
  `).all();
  const chapterStats = db.prepare(`
    SELECT id, series_id, title, COALESCE(views, 0) as views, COALESCE(pdf_downloads, 0) as pdf_downloads
    FROM chapters
    ORDER BY sort_order ASC, id ASC
  `).all();
  const pageStats = db.prepare(`
    SELECT chapter_id, page_number, views FROM page_views ORDER BY chapter_id ASC, page_number ASC
  `).all();
  res.json({ series: seriesStats, chapters: chapterStats, pages: pageStats });
});

async function getPageBuffer(ch, pageNum) {
  const safeCh = String(ch.id).replace(/[^a-zA-Z0-9_-]/g, "_");
  const cacheFile = path.join(PAGE_CACHE_DIR, `${safeCh}_${pageNum}.bin`);
  const metaFile = path.join(PAGE_CACHE_DIR, `${safeCh}_${pageNum}.meta`);

  if (fs.existsSync(cacheFile)) {
    const contentType = fs.existsSync(metaFile)
      ? fs.readFileSync(metaFile, "utf8")
      : "image/jpeg";
    return { buf: fs.readFileSync(cacheFile), contentType };
  }

  const pagePath = ch.stream_template.replace("{pageNumber}", String(pageNum));
  const upstream = await fetch(`${getKavitaOrigin()}${pagePath}`);
  if (!upstream.ok) {
    throw new Error(`Upstream ${upstream.status}`);
  }
  const contentType = upstream.headers.get("content-type") || "image/jpeg";
  const buf = Buffer.from(await upstream.arrayBuffer());
  fs.writeFileSync(cacheFile, buf);
  fs.writeFileSync(metaFile, contentType);
  return { buf, contentType };
}

app.get("/api/page/:chapterId/:pageNum", async (req, res) => {
  try {
    const ch = db.prepare("SELECT * FROM chapters WHERE id = ?").get(req.params.chapterId);
    if (!ch) return res.status(404).send("Capítulo no encontrado");

    const pageNum = Number(req.params.pageNum || 0);
    db.prepare(`
      INSERT INTO page_views (chapter_id, page_number, views)
      VALUES (?, ?, 1)
      ON CONFLICT(chapter_id, page_number) DO UPDATE SET views = views + 1
    `).run(ch.id, pageNum);

    const { buf, contentType } = await getPageBuffer(ch, pageNum);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(buf);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

async function buildPdfFromChapters(chapters, filename, res) {
  const origin = getKavitaOrigin();
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0 });
  const safeName = filename.replace(/[^a-zA-Z0-9._-]+/g, "_");

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${safeName}.pdf"`);
  doc.pipe(res);

  for (const ch of chapters) {
    const total = Math.max(1, Number(ch.page_count || 1));
    for (let p = 0; p < total; p++) {
      try {
        const { buf: imgBuf } = await getPageBuffer(ch, p);
        const img = doc.openImage(imgBuf);
        doc.addPage({ size: [img.width, img.height], margin: 0 });
        doc.image(img, 0, 0, { width: img.width, height: img.height });
      } catch {
        // Skip failed or unsupported image
      }
    }
  }
  doc.end();
}

app.get("/api/chapter/:chapterId/pdf", async (req, res) => {
  try {
    const ch = db.prepare("SELECT * FROM chapters WHERE id = ?").get(req.params.chapterId);
    if (!ch) return res.status(404).json({ error: "Capítulo no encontrado" });
    db.prepare("UPDATE chapters SET pdf_downloads = COALESCE(pdf_downloads, 0) + 1 WHERE id = ?").run(ch.id);
    await buildPdfFromChapters([ch], ch.title, res);
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

app.get("/api/series/:seriesId/pdf", async (req, res) => {
  try {
    const series = db.prepare("SELECT * FROM series WHERE id = ?").get(req.params.seriesId);
    if (!series) return res.status(404).json({ error: "Serie no encontrada" });
    db.prepare("UPDATE chapters SET pdf_downloads = COALESCE(pdf_downloads, 0) + 1 WHERE series_id = ?").run(series.id);
    const chapters = db
      .prepare("SELECT * FROM chapters WHERE series_id = ? ORDER BY sort_order ASC, CAST(id AS INTEGER) ASC")
      .all(series.id);
    await buildPdfFromChapters(chapters, `${series.title}_Completo`, res);
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

app.post("/api/progress", (req, res) => {
  const { deviceId, chapterId, pageNumber } = req.body || {};
  if (!deviceId || !chapterId) return res.status(400).json({ error: "Missing fields" });
  db.prepare(`
    INSERT INTO progress (device_id, chapter_id, page_number, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(device_id, chapter_id) DO UPDATE SET
      page_number = excluded.page_number,
      updated_at = CURRENT_TIMESTAMP
  `).run(String(deviceId), String(chapterId), Number(pageNumber || 0));
  res.json({ ok: true });
});

app.get("/api/progress/:deviceId", (req, res) => {
  const rows = db
    .prepare("SELECT chapter_id, page_number, updated_at FROM progress WHERE device_id = ?")
    .all(req.params.deviceId);
  res.json({ progress: rows });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

function getLibrarySnapshot() {
  const s = db.prepare("SELECT id, title, cover_path, updated_at FROM series ORDER BY id ASC").all();
  const c = db.prepare("SELECT id, title, page_count, updated_at FROM chapters ORDER BY id ASC").all();
  return JSON.stringify({ s, c });
}

function broadcastLibraryUpdate() {
  const payload = JSON.stringify({ type: "library-updated", ts: Date.now() });
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(payload);
    }
  }
}

async function syncAndBroadcastIfChanged(forceBroadcast = false) {
  if (!KAVITA_OPDS_URL) return false;
  const before = getLibrarySnapshot();
  await syncFromKavita();
  const after = getLibrarySnapshot();
  const changed = before !== after;
  if (changed || forceBroadcast) {
    broadcastLibraryUpdate();
  }
  return changed;
}

app.post("/api/sync-notify", async (_req, res) => {
  try {
    const changed = await syncAndBroadcastIfChanged(true);
    res.json({ ok: true, changed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const clientDist = path.join(__dirname, "client", "dist");
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(clientDist, "index.html"));
  });
}

server.listen(PORT, () => {
  console.log(`EIDOLON Reader listening on port ${PORT}`);
  if (KAVITA_OPDS_URL) {
    syncFromKavita().catch((e) => console.error("Initial OPDS sync error:", e.message));
    setInterval(() => {
      syncAndBroadcastIfChanged(false).catch(() => {});
    }, 30000);
  }
});
