import express from "express";
import multer from "multer";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as mupdf from "mupdf";
import { PDFDocument, rgb, degrees } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { applyTextEdits, updateToUnicode } from "./text-edit.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB) || 50;
const MAX_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const DOC_TTL_MS = 60 * 60 * 1000;
// Open-licensed fonts shipped with the app (OFL); system fonts are optional extras.
const BUNDLED_FONT_DIR = path.join(__dirname, "fonts");
const SYSTEM_FONT_DIR = process.env.FONT_DIR || (process.platform === "win32" ? "C:\\Windows\\Fonts" : null);

// family -> [regular, bold, italic, bolditalic]
const FONT_FILES = {
  inter: ["Inter-Regular.ttf", "Inter-Bold.ttf", "Inter-Italic.ttf", "Inter-BoldItalic.ttf"],
  sans: ["NotoSans-Regular.ttf", "NotoSans-Bold.ttf", "NotoSans-Italic.ttf", "NotoSans-BoldItalic.ttf"],
  serif: ["NotoSerif-Regular.ttf", "NotoSerif-Bold.ttf", "NotoSerif-Italic.ttf", "NotoSerif-BoldItalic.ttf"],
  mono: ["NotoSansMono-Regular.ttf", "NotoSansMono-Bold.ttf", "NotoSansMono-Regular.ttf", "NotoSansMono-Bold.ttf"],
  // Windows-only extras
  arial: ["arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf"],
  segoe: ["segoeui.ttf", "segoeuib.ttf", "segoeuii.ttf", "segoeuiz.ttf"],
  calibri: ["calibri.ttf", "calibrib.ttf", "calibrii.ttf", "calibriz.ttf"],
  tahoma: ["tahoma.ttf", "tahomabd.ttf", "tahoma.ttf", "tahomabd.ttf"],
  verdana: ["verdana.ttf", "verdanab.ttf", "verdanai.ttf", "verdanaz.ttf"],
  times: ["times.ttf", "timesbd.ttf", "timesi.ttf", "timesbi.ttf"],
  georgia: ["georgia.ttf", "georgiab.ttf", "georgiai.ttf", "georgiaz.ttf"],
  courier: ["cour.ttf", "courbd.ttf", "couri.ttf", "courbi.ttf"],
};
const FONT_LABELS = {
  inter: "Inter", sans: "Noto Sans", serif: "Noto Serif", mono: "Noto Sans Mono",
  arial: "Arial", segoe: "Segoe UI", calibri: "Calibri", tahoma: "Tahoma", verdana: "Verdana",
  times: "Times New Roman", georgia: "Georgia", courier: "Courier New",
};
function fontPath(file) {
  for (const dir of [BUNDLED_FONT_DIR, SYSTEM_FONT_DIR]) {
    if (dir && fs.existsSync(path.join(dir, file))) return path.join(dir, file);
  }
  return null;
}
// Families whose regular face is missing on this machine are not offered.
for (const fam of Object.keys(FONT_FILES)) if (!fontPath(FONT_FILES[fam][0])) delete FONT_FILES[fam];
if (!FONT_FILES.sans) throw new Error("Bundled fonts missing: expected fonts/NotoSans-*.ttf");
const SERIF_FAMILIES = new Set(["serif", "times", "georgia"]);
// Fallbacks for glyphs the chosen font lacks (symbols, CJK, emoji): [regular, bold]
const FALLBACK_FILES = [
  ["Inter-Regular.ttf", "Inter-Bold.ttf"], // arrows, math and other punctuation Noto Sans lacks
  ["NotoSansSymbols2-Regular.ttf", "NotoSansSymbols2-Regular.ttf"],
  ["malgun.ttf", "malgunbd.ttf"],
  ["Deng.ttf", "Dengb.ttf"],
  ["simhei.ttf", "simhei.ttf"],
  ["seguisym.ttf", "seguisym.ttf"],
  ["seguiemj.ttf", "seguiemj.ttf"],
];
// Zero-width joiners / variation selectors: dropped when no font can draw them.
const IGNORABLE = /[​-‍⁠︀-️]/;
const fontCache = new Map(); // file -> { bytes, fk } | null
function loadFont(file) {
  if (!fontCache.has(file)) {
    try {
      const bytes = fs.readFileSync(fontPath(file));
      fontCache.set(file, { bytes, fk: fontkit.create(bytes) });
    } catch {
      fontCache.set(file, null);
    }
  }
  return fontCache.get(file);
}
function fontFile(family, bold, italic) {
  const files = FONT_FILES[family] || FONT_FILES.sans;
  return files[(bold ? 1 : 0) + (italic ? 2 : 0)];
}

// In-memory document store: id -> { bytes, name, lastAccess }
const docs = new Map();
const MAX_TOTAL_BYTES = Number(process.env.MAX_TOTAL_BYTES) || 1024 * 1024 * 1024;
// A parsed MuPDF document is kept for read-only page renders (no re-parse per image), but only for the
// few most recently used uploads: each costs several times its file size in WebAssembly memory, which
// never shrinks, and on a 512 MB host keeping one per upload ran the server out of memory.
const MAX_PARSED = Number(process.env.MAX_PARSED_DOCS) || 3;
const parsedOrder = []; // doc entries with an open mdoc, least recently used first
function closeParsed(d) {
  try { d.mdoc?.destroy?.(); } catch { /* already gone */ }
  d.mdoc = null;
  d.fontInfo = null; // keyed by font pointers of the closed document
  const i = parsedOrder.indexOf(d);
  if (i >= 0) parsedOrder.splice(i, 1);
}
function parsed(d, mdoc = null) {
  if (mdoc && d.mdoc !== mdoc) { closeParsed(d); d.mdoc = mdoc; }
  d.mdoc ||= mupdf.Document.openDocument(d.bytes, "application/pdf");
  const i = parsedOrder.indexOf(d);
  if (i >= 0) parsedOrder.splice(i, 1);
  parsedOrder.push(d);
  while (parsedOrder.length > MAX_PARSED) closeParsed(parsedOrder[0]);
  return d.mdoc;
}
function dropDoc(id) {
  const d = docs.get(id);
  if (!d) return;
  docs.delete(id);
  closeParsed(d);
}
function storeDoc(id, doc) {
  docs.set(id, doc);
  let total = 0;
  for (const d of docs.values()) total += d.bytes.length;
  // Evict least recently used documents until under the memory cap.
  const byAge = [...docs.entries()].sort((a, b) => a[1].lastAccess - b[1].lastAccess);
  for (const [oldId, d] of byAge) {
    if (total <= MAX_TOTAL_BYTES || oldId === id) break;
    dropDoc(oldId);
    total -= d.bytes.length;
  }
}
setInterval(() => {
  const now = Date.now();
  for (const [id, d] of docs) if (now - d.lastAccess > DOC_TTL_MS) dropDoc(id);
}, 5 * 60 * 1000).unref();

function getDoc(req, res) {
  const d = docs.get(req.params.id);
  if (!d) res.status(404).json({ error: "Tài liệu không tồn tại hoặc đã hết hạn, hãy tải lên lại.", code: "EXPIRED" });
  else d.lastAccess = Date.now();
  return d;
}

// ---------- text extraction ----------

function classifyFont(font) {
  const name = font.getName();
  const lower = name.toLowerCase();
  // Name hints are more reliable than descriptor flags (often missing or wrong in generated PDFs).
  let family;
  const specific = [
    ["inter", /^inter/], ["arial", /arial|helvetica|heros|liberationsans|arimo/], ["times", /times|termes|liberationserif|tinos/],
    ["courier", /courier|cursor|liberationmono|cousine/],
    ["segoe", /segoe/], ["calibri", /calibri/], ["tahoma", /tahoma/], ["verdana", /verdana/], ["georgia", /georgia/],
  ]
    .find(([fam, re]) => FONT_FILES[fam] && re.test(lower));
  if (specific) family = specific[0];
  else if (/courier|mono|consol/.test(lower)) family = "mono";
  else if (/sans|arial|helvetica|verdana|calibri|segoe|roboto|tahoma|inter|open|gothic|heros|avo|malgun|yahei|hei|dotum|gulim|meiryo|deng/.test(lower)) family = "sans";
  else if (/times|serif|roman|georgia|garamond|cambria|book|minion|palatino|baskerville|caslon|century|mincho|song|batang|ming|cmr|termes|pagella|bonum|schola/.test(lower)) family = "serif";
  else family = font.isMono() ? "mono" : font.isSerif() ? "serif" : "sans";
  return {
    name: name.replace(/^[A-Z]{6}\+/, ""),
    family,
    bold: font.isBold() || /bold|black|heavy|semibold/.test(lower),
    italic: font.isItalic() || /italic|oblique/.test(lower),
  };
}

function colorToRgb(color) {
  if (!color || !color.length) return [0, 0, 0];
  if (color.length === 1) return [color[0], color[0], color[0]];
  if (color.length === 4) {
    const [c, m, y, k] = color;
    return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
  }
  return color.slice(0, 3);
}

// fontInfo: cache of classifyFont() by MuPDF font pointer, shared across the pages of one document
// (every character otherwise costs five WASM calls plus the name regexes).
const quadBox = (q) => [
  Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]),
  Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7]),
];

function extractSpans(page, pageIndex, fontInfo = new Map()) {
  const stext = page.toStructuredText("preserve-whitespace");
  const spans = [];
  let cur = null;
  let lastX1 = null;
  const classify = (font) => {
    let info = fontInfo.get(font.pointer);
    if (!info) fontInfo.set(font.pointer, (info = classifyFont(font)));
    return info;
  };

  const flush = () => {
    if (cur && cur.text.trim()) {
      cur.text = cur.text.replace(/\s+$/, "");
      cur.bbox = cur.bbox.map((v) => Math.round(v * 100) / 100);
      cur.id = `p${pageIndex}s${spans.length}`;
      spans.push(cur);
    }
    cur = null;
  };

  let lineDir = null; // set for lines that do not run left to right on the page
  stext.walk({
    beginLine(bbox, wmode, dir) {
      flush();
      lastX1 = null;
      const len = dir ? Math.hypot(dir[0], dir[1]) : 0;
      lineDir = len && (Math.abs(dir[1]) / len > 1e-3 || dir[0] < 0)
        ? [Math.round((dir[0] / len) * 1000) / 1000, Math.round((dir[1] / len) * 1000) / 1000] : null;
    },
    onChar(c, origin, font, size, quad, color) {
      const box = quadBox(quad);
      const info = classify(font);
      const rgbColor = colorToRgb(color).map((v) => Math.round(v * 1000) / 1000);
      const sameStyle =
        cur &&
        cur.fontName === info.name &&
        Math.abs(cur.size - size) < 0.1 &&
        cur.color.every((v, i) => Math.abs(v - rgbColor[i]) < 0.01);
      const bigGap = lastX1 !== null && box[0] - lastX1 > size * 1.5;
      if (c === " " && cur && !bigGap) {
        cur.text += c;
        lastX1 = box[2];
        return;
      }
      if (!sameStyle || bigGap) {
        flush();
        cur = {
          text: "",
          bbox: box.slice(),
          origin: [origin[0], origin[1]],
          size: Math.round(size * 100) / 100,
          fontName: info.name,
          family: info.family,
          bold: info.bold,
          italic: info.italic,
          color: rgbColor,
          ...(lineDir && { dir: lineDir }), // rotated/vertical text: alignment does not apply
        };
      }
      cur.text += c;
      cur.bbox[0] = Math.min(cur.bbox[0], box[0]);
      cur.bbox[1] = Math.min(cur.bbox[1], box[1]);
      cur.bbox[2] = Math.max(cur.bbox[2], box[2]);
      cur.bbox[3] = Math.max(cur.bbox[3], box[3]);
      lastX1 = box[2];
    },
    endLine() {
      flush();
    },
  });
  flush();
  stext.destroy?.();
  return spans;
}

// ---------- routes ----------

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // behind Render's proxy: req.ip is the real client
app.get("/healthz", (req, res) => res.send("ok"));

// Optional shared password for test deployments (HTTP Basic auth, any username).
const SITE_PASSWORD = process.env.SITE_PASSWORD || "";
if (SITE_PASSWORD) {
  app.use((req, res, next) => {
    const [scheme, encoded] = (req.headers.authorization || "").split(" ");
    const pass = scheme === "Basic" && encoded ? Buffer.from(encoded, "base64").toString().split(":").slice(1).join(":") : "";
    const ok = pass.length === SITE_PASSWORD.length && crypto.timingSafeEqual(Buffer.from(pass), Buffer.from(SITE_PASSWORD));
    if (ok) return next();
    res.set("WWW-Authenticate", 'Basic realm="PDF Studio", charset="UTF-8"').status(401).send("Cần mật khẩu để dùng thử PDF Studio.");
  });
}

app.use(express.json({ limit: "60mb" }));
app.use(express.static(path.join(__dirname, "public")));
app.use("/fonts", express.static(BUNDLED_FONT_DIR, { maxAge: "30d", immutable: true }));

const fontList = () => Object.keys(FONT_FILES).map((id) => ({ id, label: FONT_LABELS[id] }));
app.get("/api/fonts", (req, res) => res.json(fontList()));
app.get("/api/config", (req, res) => res.json({ fonts: fontList(), maxUploadMB: MAX_UPLOAD_MB }));

// Simple per-IP upload limit (fixed window) so one visitor cannot exhaust server memory.
const UPLOAD_LIMIT = Number(process.env.UPLOADS_PER_10MIN) || (process.env.NODE_ENV === "production" ? 60 : Infinity);
const uploadHits = new Map(); // ip -> { count, start }
function uploadRateLimit(req, res, next) {
  const now = Date.now();
  const h = uploadHits.get(req.ip);
  if (!h || now - h.start > 10 * 60 * 1000) uploadHits.set(req.ip, { count: 1, start: now });
  else if (++h.count > UPLOAD_LIMIT)
    return res.status(429).json({ error: "Bạn tải lên quá nhiều tệp, vui lòng thử lại sau ít phút." });
  next();
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, h] of uploadHits) if (now - h.start > 10 * 60 * 1000) uploadHits.delete(ip);
}, 10 * 60 * 1000).unref();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES } });

app.post("/api/upload", uploadRateLimit, (req, res) => {
  upload.single("file")(req, res, (err) => {
    if (err) {
      const msg = err.code === "LIMIT_FILE_SIZE" ? `File vượt quá ${MAX_UPLOAD_MB} MB.` : err.message;
      return res.status(400).json({ error: msg });
    }
    if (!req.file) return res.status(400).json({ error: "Chưa chọn file PDF." });
    const bytes = new Uint8Array(req.file.buffer);
    if (Buffer.from(bytes.subarray(0, 1024)).indexOf("%PDF") === -1)
      return res.status(400).json({ error: "File không phải PDF hợp lệ." });

    let doc;
    try {
      doc = mupdf.Document.openDocument(bytes, "application/pdf");
    } catch (e) {
      return res.status(400).json({ error: "Không đọc được file PDF: " + e.message });
    }
    try {
      if (doc.needsPassword())
        return res.status(400).json({ error: "PDF đang được bảo vệ bằng mật khẩu, chưa hỗ trợ." });
      // Only page sizes here, so the pages can be shown right away. The text of each page (the slow
      // part, and many MB of JSON for long documents) is fetched separately via /spans as needed.
      const pages = [];
      const n = doc.countPages();
      if (n === 0) return res.status(400).json({ error: "Không đọc được file PDF: file bị hỏng hoặc không có trang nào." });
      for (let i = 0; i < n; i++) {
        const page = doc.loadPage(i);
        const [x0, y0, x1, y1] = page.getBounds();
        pages.push({ width: x1 - x0, height: y1 - y0 });
        page.destroy?.();
      }
      const id = crypto.randomUUID();
      const name = Buffer.from(req.file.originalname, "latin1").toString("utf8");
      // The parsed document stays open for the page renders that follow right away.
      const entry = { bytes, name, lastAccess: Date.now(), mdoc: null };
      storeDoc(id, entry);
      parsed(entry, doc);
      doc = null;
      res.json({ id, name, pages });
    } catch (e) {
      res.status(500).json({ error: "Lỗi khi phân tích PDF: " + e.message });
    } finally {
      doc?.destroy?.();
    }
  });
});

// GET renders the original page; POST {edits} renders it with the glyphs of edited spans
// removed exactly as the export does, so the preview needs no white boxes over the page.
function renderPage(req, res) {
  const d = getDoc(req, res);
  if (!d) return;
  const n = Number(req.params.n);
  const scale = Math.min(Math.max(Number(req.query.scale) || 1.5, 0.25), 4);
  const edits = Array.isArray(req.body?.edits) ? req.body.edits.slice(0, 5000) : [];
  // Edits change the document, so they get a fresh copy; plain renders reuse the parsed one.
  let doc, own = false;
  let page, pix;
  try {
    if (edits.length) {
      doc = mupdf.Document.openDocument(d.bytes, "application/pdf");
      own = true;
    } else {
      doc = parsed(d);
    }
    if (!Number.isInteger(n) || n < 0 || n >= doc.countPages())
      return res.status(400).json({ error: "Số trang không hợp lệ." });
    const cleaned = edits.map((e) => cleanEdit({ ...e, page: n }, doc.countPages())).filter(Boolean);
    if (cleaned.length) drawItemsMupdf(doc, n, applySpanEdits(doc, cleaned).get(n) || []);
    page = doc.loadPage(n);
    pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    const png = encodePNG(pix);
    res.set("Content-Type", "image/png").set("Cache-Control", "private, max-age=3600");
    res.send(png);
  } catch (e) {
    res.status(500).json({ error: "Không render được trang: " + e.message });
  } finally {
    pix?.destroy?.();
    page?.destroy?.();
    if (own) doc?.destroy?.();
  }
}

// PNG encoder using Node's native zlib: 2–3× faster than MuPDF's WASM asPNG() for page previews.
const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function encodePNG(pix) {
  const w = pix.getWidth(), h = pix.getHeight(), stride = pix.getStride(), n = pix.getNumberOfComponents();
  if (n !== 3 && n !== 4) return Buffer.from(pix.asPNG());
  const px = pix.getPixels();
  const row = w * n;
  const raw = Buffer.allocUnsafe((row + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (row + 1), s = y * stride;
    raw[o] = 1; // "Sub" filter: long runs of identical pixels compress to almost nothing
    for (let i = 0; i < n; i++) raw[o + 1 + i] = px[s + i];
    for (let i = n; i < row; i++) raw[o + 1 + i] = (px[s + i] - px[s + i - n]) & 255;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = n === 4 ? 6 : 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 3 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
// Editable text of pages [from, to): { pages: [{ n, spans }] }, gzip-compressed when the client accepts it.
app.get("/api/doc/:id/spans", (req, res) => {
  const d = getDoc(req, res);
  if (!d) return;
  try {
    const mdoc = parsed(d);
    const count = mdoc.countPages();
    const from = toNum(req.query.from), to = Math.min(toNum(req.query.to), count, from + 50); // "" -> NaN, not 0
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= count || to <= from)
      return res.status(400).json({ error: "Khoảng trang không hợp lệ." });
    d.fontInfo ||= new Map(); // font classification shared by every page of the document
    const pages = [];
    for (let i = from; i < to; i++) {
      const page = mdoc.loadPage(i);
      try {
        pages.push({ n: i, spans: extractSpans(page, i, d.fontInfo) });
      } finally {
        page.destroy?.();
      }
    }
    const json = Buffer.from(JSON.stringify({ pages }));
    res.set("Content-Type", "application/json; charset=utf-8").set("Cache-Control", "private, max-age=3600").set("Vary", "Accept-Encoding");
    if (/\bgzip\b/.test(req.headers["accept-encoding"] || "") && json.length > 1024) {
      res.set("Content-Encoding", "gzip").send(zlib.gzipSync(json, { level: 4 }));
    } else res.send(json);
  } catch (e) {
    res.status(500).json({ error: "Không đọc được chữ trên trang: " + e.message });
  }
});
app.get("/api/doc/:id/page/:n", renderPage);
app.post("/api/doc/:id/page/:n", renderPage);

// Transform a point from MuPDF page space (top-left origin) into PDF user space.
function makeMapper(mpage, plPage) {
  const inv = mupdf.Matrix.invert(mpage.getTransform());
  const rot = ((plPage.getRotation().angle % 360) + 360) % 360;
  const pt = (x, y) => [inv[0] * x + inv[2] * y + inv[4], inv[1] * x + inv[3] * y + inv[5]];
  const rect = ([x0, y0, x1, y1]) => {
    const a = pt(x0, y0);
    const b = pt(x1, y1);
    return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), width: Math.abs(b[0] - a[0]), height: Math.abs(b[1] - a[1]) };
  };
  return { pt, rect, rot };
}

function hexOrArrayToRgbArray(c) {
  if (Array.isArray(c)) return [0, 1, 2].map((i) => clamp(toNum(c[i]), 0, 1, 0));
  const m = /^#?([0-9a-f]{6})$/i.exec(c || "");
  if (!m) return [0, 0, 0];
  const v = parseInt(m[1], 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}
const hexOrArrayToRgb = (c) => rgb(...hexOrArrayToRgbArray(c));

// ---------- payload validation: invalid entries are skipped ----------

const toNum = (v) => (typeof v === "number" || (typeof v === "string" && v.trim() !== "") ? Number(v) : NaN);
const finite = (...vals) => vals.every((v) => Number.isFinite(v));
const clamp = (v, lo, hi, dflt) => (Number.isFinite(v) ? Math.min(Math.max(v, lo), hi) : dflt);
const toPage = (v, pageCount) => {
  const p = toNum(v);
  return Number.isInteger(p) && p >= 0 && p < pageCount ? p : null;
};
const isHex = (c) => typeof c === "string" && /^#?[0-9a-f]{6}$/i.test(c);
const textStyle = (e) => ({
  size: clamp(toNum(e.size), 1, 500, 12),
  family: Object.hasOwn(FONT_FILES, e.family) ? e.family : "sans",
  bold: !!e.bold,
  italic: !!e.italic,
  underline: !!e.underline,
  align: ["left", "center", "right"].includes(e.align) ? e.align : "left",
  color: e.color,
});

// Extra page rotation an object was created under (0/90/180/270), so it stays upright.
const cleanRot = (v) => {
  const r = ((Math.round(toNum(v) || 0) % 360) + 360) % 360;
  return [90, 180, 270].includes(r) ? r : 0;
};

// Offset (dx, dy) in an object's upright frame -> page space, for a frame turned by -rot degrees.
function frameOffset(rot, dx, dy) {
  const t = (rot * Math.PI) / 180;
  return [dx * Math.cos(t) + dy * Math.sin(t), -dx * Math.sin(t) + dy * Math.cos(t)];
}

// Boxes (ascender to descender) and baselines of every character on a page.
function pageChars(page) {
  const chars = [];
  const stext = page.toStructuredText("preserve-whitespace");
  stext.walk({
    onChar(c, origin, font, size, quad) {
      if (c === " ") return;
      const xs = [quad[0], quad[2], quad[4], quad[6]];
      const ys = [quad[1], quad[3], quad[5], quad[7]];
      chars.push({ box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], base: origin[1] });
    },
  });
  stext.destroy?.();
  return chars;
}

// MuPDF removes every glyph whose box touches a redaction rect, and glyph boxes span the full
// line height, so they overlap neighbouring text: a line above/below with tight leading, or a
// dotted leader the value was typed onto. Redact only a horizontal band that the edited span's
// glyphs cross but no other glyph does.
function editBand(e, chars) {
  const [x0, y0, x1, y1] = e.bbox;
  const baseY = e.origin[1];
  // The band follows the original glyphs, not the (possibly resized) replacement text.
  const size = e.origSize ?? e.size;
  const fallback = [x0 + 0.3, baseY - 0.6 * size, x1 - 0.3, baseY - 0.2 * size];
  if (!chars) return fallback;
  const own = (c) =>
    Math.abs(c.base - baseY) < 0.5 && c.box[0] >= x0 - 0.5 && c.box[2] <= x1 + 0.5;
  // Vertical ranges blocked by other characters overlapping this span horizontally.
  const blocked = chars
    .filter((c) => !own(c) && c.box[0] < x1 - 0.3 && c.box[2] > x0 + 0.3 && c.box[1] < y1 && c.box[3] > y0)
    .map((c) => [c.box[1], c.box[3]])
    .sort((a, b) => a[0] - b[0]);
  // A glyph is removed when the rect touches its box, wherever its ink is, so any free
  // slice of the span's box works.
  const lo = y0, hi = y1;
  let best = null, cur = lo;
  for (const [b0, b1] of [...blocked, [Infinity, Infinity]]) {
    const end = Math.min(b0, hi);
    if (end - cur > (best ? best[1] - best[0] : 0)) best = [cur, end];
    cur = Math.max(cur, b1);
    if (cur >= hi) break;
  }
  if (!best || best[1] - best[0] < 0.4) return fallback;
  return [x0 + 0.3, best[0] + 0.1, x1 - 0.3, best[1] - 0.1];
}

function cleanEdit(e, pageCount) {
  if (!e || typeof e !== "object") return null;
  const page = toPage(e.page, pageCount);
  if (page === null || !Array.isArray(e.bbox) || !Array.isArray(e.origin)) return null;
  const bbox = e.bbox.slice(0, 4).map(toNum);
  const origin = e.origin.slice(0, 2).map(toNum);
  if (bbox.length < 4 || origin.length < 2 || !finite(...bbox, ...origin)) return null;
  const text = typeof e.text === "string" ? e.text : e.text == null ? "" : String(e.text);
  const style = textStyle(e);
  const origSize = e.origSize == null ? style.size : clamp(toNum(e.origSize), 1, 500, style.size);
  // keepFont: the span's own font is unchanged, so the replacement is drawn with the embedded font.
  const fontName = typeof e.fontName === "string" ? e.fontName.slice(0, 200) : null;
  return { page, bbox, origin, origSize, text, keepFont: e.keepFont !== false, fontName, ...style };
}

// ---------- span edits: shared by the page preview and the export ----------

// Runs of substitute fonts for text the original font cannot show; width is at size 1.
const layoutWidth = (file, text) => {
  const { fk } = loadFont(file);
  return fk.layout(text).glyphs.reduce((w, g) => w + g.advanceWidth, 0) / fk.unitsPerEm;
};
function fallbackRuns(text, e) {
  return fontRuns(text, e.family, e.bold, e.italic).map((r) => ({ ...r, width: layoutWidth(r.file, r.text) }));
}

// Split a line into runs, each drawn with a font that has its glyphs.
function fontRuns(line, family, bold, italic) {
  const primary = fontFile(family, bold, italic);
  // Some families (e.g. Georgia) lack Vietnamese; borrow from Noto of the same style first.
  const latin = fontFile(SERIF_FAMILIES.has(family) ? "serif" : "sans", bold, italic);
  const candidates = [primary, latin, ...FALLBACK_FILES.map((f) => f[bold ? 1 : 0])].filter((f) => loadFont(f));
  const runs = [];
  for (const ch of line) {
    const cp = ch.codePointAt(0);
    let file = primary;
    if (!/\s/.test(ch)) {
      file = candidates.find((f) => loadFont(f).fk.hasGlyphForCodePoint(cp));
      if (!file && IGNORABLE.test(ch)) continue;
      file ||= primary;
    }
    // keep spaces in the current run
    if (/\s/.test(ch) && runs.length) file = runs[runs.length - 1].file;
    if (runs.length && runs[runs.length - 1].file === file) runs[runs.length - 1].text += ch;
    else runs.push({ file, text: ch });
  }
  return runs;
}

// Applies the span edits of every page in place (MuPDF document); returns the draw items per page.
function applySpanEdits(doc, edits) {
  const byPage = new Map();
  for (const e of edits) {
    if (!byPage.has(e.page)) byPage.set(e.page, []);
    byPage.get(e.page).push({ ...e, color: hexOrArrayToRgbArray(e.color) });
  }
  const fontCache = new Map();
  const itemsByPage = new Map();
  for (const [p, list] of byPage) {
    let chars = null;
    const band = (e) => editBand(e, (chars ??= pageChars(doc.loadPage(p))));
    const { items } = applyTextEdits(doc, p, list, { fallback: fallbackRuns, band, fontCache });
    itemsByPage.set(p, items);
  }
  updateToUnicode(doc, fontCache);
  return itemsByPage;
}

const num5 = (v) => String(Math.round(v * 1e5) / 1e5);
// Content for one substitute-font run: hex is the encoded glyph string, font the resource name.
function runOps({ x, y, size, angle, color }, font, hex) {
  const t = (angle * Math.PI) / 180;
  const m = [Math.cos(t), Math.sin(t), -Math.sin(t), Math.cos(t), x, y];
  return `BT /${font} ${num5(size)} Tf 0 Tc 0 Tw 100 Tz 0 Ts 0 Tr ${color.map(num5).join(" ")} rg ${m.map(num5).join(" ")} Tm ${hex} Tj ET`;
}

// Preview only: draws the items with MuPDF (substitute fonts embedded whole; the export subsets them via pdf-lib).
function drawItemsMupdf(doc, pageIndex, items) {
  if (!items.length) return;
  const pdf = doc.asPDF();
  const pageObj = pdf.findPage(pageIndex);
  let res = pageObj.getInheritable("Resources");
  if (res.isNull()) { res = pdf.newDictionary(); pageObj.put("Resources", res); }
  let fonts = res.get("Font");
  if (fonts.isNull()) { fonts = pdf.newDictionary(); res.put("Font", fonts); }
  const names = new Map();
  let ops = "";
  for (const it of items) {
    if (it.raw) { ops += it.raw + "\n"; continue; }
    const { run } = it;
    if (!names.has(run.file)) {
      const nm = `PSP${names.size}`;
      fonts.put(nm, pdf.addFont(new mupdf.Font(run.file, loadFont(run.file).bytes)));
      names.set(run.file, nm);
    }
    const gids = loadFont(run.file).fk.layout(run.text).glyphs.map((g) => g.id.toString(16).padStart(4, "0")).join("");
    ops += runOps(it, names.get(run.file), `<${gids}>`) + "\n";
  }
  const cur = pageObj.get("Contents");
  const arr = pdf.newArray();
  arr.push(pdf.addStream(Buffer.from("q\n"), {}));
  if (cur.isArray()) for (let i = 0; i < cur.length; i++) arr.push(cur.get(i));
  else if (!cur.isNull()) arr.push(cur);
  arr.push(pdf.addStream(Buffer.from("\nQ\n" + ops), {}));
  pageObj.put("Contents", arr);
}

function cleanObject(o, pageCount) {
  if (!o || typeof o !== "object") return null;
  const page = toPage(o.page, pageCount);
  if (page === null) return null;
  const [x, y, w, h] = [o.x, o.y, o.w, o.h].map(toNum);
  const color = o.color;
  const strokeWidth = clamp(toNum(o.strokeWidth), 0.1, 50, o.type === "ink" ? 2 : 1.5);
  const opacity = clamp(toNum(o.opacity), 0.05, 1, o.type === "highlight" ? 0.4 : 1);
  switch (o.type) {
    case "text":
      if (!finite(x, y) || o.text == null) return null;
      return { type: "text", page, x, y, rot: cleanRot(o.rot), text: String(o.text), ...textStyle(o) };
    case "whiteout":
    case "highlight":
    case "rect":
    case "ellipse":
    case "image":
      if (!finite(x, y, w, h) || w <= 0 || h <= 0) return null;
      return { type: o.type, page, x, y, w, h, rot: cleanRot(o.rot), color, fill: isHex(o.fill) ? o.fill : null, src: o.src, strokeWidth, opacity };
    case "line":
    case "arrow": {
      const [x1, y1, x2, y2] = [o.x1, o.y1, o.x2, o.y2].map(toNum);
      if (!finite(x1, y1, x2, y2)) return null;
      return { type: o.type, page, x1, y1, x2, y2, color, strokeWidth, opacity };
    }
    case "ink": {
      if (!Array.isArray(o.points)) return null;
      const points = o.points
        .filter(Array.isArray)
        .map((s) => s.filter((p) => Array.isArray(p) && finite(toNum(p[0]), toNum(p[1]))).map((p) => [toNum(p[0]), toNum(p[1])]))
        .filter((s) => s.length >= 2);
      if (!points.length) return null;
      return { type: "ink", page, points, color, strokeWidth, opacity };
    }
    case "comment":
      if (!finite(x, y) || typeof o.text !== "string" || !o.text.trim()) return null;
      return { type: "comment", page, x, y, text: o.text.slice(0, 5000), author: typeof o.author === "string" ? o.author.slice(0, 100) : "" };
    default:
      return null;
  }
}

// Output page order: [{ src, rotate }]. Defaults to every page, unrotated.
function cleanOrder(order, pageCount) {
  if (!Array.isArray(order)) return Array.from({ length: pageCount }, (_, src) => ({ src, rotate: 0 }));
  const seen = new Set();
  const out = [];
  for (const e of order) {
    const src = toPage(e?.src, pageCount);
    if (src === null || seen.has(src)) continue;
    seen.add(src);
    const r = toNum(e.rotate);
    out.push({ src, rotate: [90, 180, 270].includes(((r % 360) + 360) % 360) ? ((r % 360) + 360) % 360 : 0 });
  }
  return out;
}

class BadRequest extends Error {}

// MuPDF's asUint8Array() is a view into WebAssembly memory, not a copy. pdf-lib parses and saves
// asynchronously, and requests served in between (page renders, text) reuse or grow that memory, so
// the view changed under it: exports failed at random with "not a dict (null)" / "non-page object in
// page tree", most often right after a re-upload, when many requests arrive together.
function copyOut(buf) {
  try {
    return buf.asUint8Array().slice();
  } finally {
    buf.destroy?.();
  }
}

app.post("/api/doc/:id/save", async (req, res) => {
  const d = getDoc(req, res);
  if (!d) return;
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  if (!Array.isArray(body.edits ?? []) || !Array.isArray(body.objects ?? []) || !Array.isArray(body.blanks ?? []))
    return res.status(400).json({ error: "Dữ liệu chỉnh sửa không hợp lệ." });
  let doc;
  try {
    doc = mupdf.Document.openDocument(d.bytes, "application/pdf");
    const pdfDoc = doc.asPDF();

    // 0) Append blank pages; they get indices after the original pages.
    const blanks = (body.blanks ?? []).slice(0, 500);
    for (const b of blanks) {
      const w = clamp(toNum(b?.w), 10, 5000, 595);
      const h = clamp(toNum(b?.h), 10, 5000, 842);
      pdfDoc.insertPage(-1, pdfDoc.addPage([0, 0, w, h], 0, {}, ""));
    }
    const pageCount = doc.countPages();
    const edits = (body.edits ?? []).map((e) => cleanEdit(e, pageCount)).filter(Boolean);
    const objects = (body.objects ?? []).map((o) => cleanObject(o, pageCount)).filter(Boolean);
    const order = cleanOrder(body.order, pageCount);
    if (!order.length) throw new BadRequest("Tài liệu phải còn ít nhất một trang.");

    // 1) Edited spans and whiteouts (MuPDF).
    const byPage = new Map();
    const rectsFor = (p) => {
      if (!byPage.has(p)) byPage.set(p, { whiteouts: [] });
      return byPage.get(p);
    };
    // Edited spans: original glyphs removed exactly (MuPDF); the replacements are drawn below with
    // pdf-lib, in the span's own font where it has the glyphs (its resource is already on the page).
    const itemsByPage = applySpanEdits(doc, edits);
    // Whiteout really removes what is under it (text and image pixels), not just covers it.
    for (const o of objects) {
      if (o.type !== "whiteout") continue;
      rectsFor(o.page).whiteouts.push([o.x, o.y, o.x + o.w, o.y + o.h]);
    }
    for (const [p, { whiteouts }] of byPage) {
      const page = doc.loadPage(p);
      for (const r of whiteouts) page.createAnnotation("Redact").setRect(r);
      page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_PIXELS, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
    }

    // Comments become standard PDF sticky notes.
    for (const o of objects) {
      if (o.type !== "comment") continue;
      const annot = doc.loadPage(o.page).createAnnotation("Text");
      annot.setRect([o.x, o.y, o.x + 20, o.y + 20]);
      annot.setContents(o.text);
      if (o.author) annot.setAuthor(o.author);
      annot.setIcon("Comment");
      annot.setColor([1, 0.76, 0.03]);
      annot.update();
    }

    // decrypt: owner-password-only files would otherwise keep /Encrypt and pdf-lib would
    // append plaintext objects to an encrypted file.
    const redacted = copyOut(doc.saveToBuffer("compress,decrypt"));

    // 2) Draw new content with pdf-lib.
    const pdf = await PDFDocument.load(redacted, { ignoreEncryption: true });
    pdf.registerFontkit(fontkit);
    const embedded = new Map();
    const embed = async (file) => {
      // fontkit's subsetter corrupts Noto Sans Symbols 2 outlines, so that font is embedded whole.
      const subset = !file.startsWith("NotoSansSymbols2");
      if (!embedded.has(file)) embedded.set(file, await pdf.embedFont(loadFont(file).bytes, { subset }));
      return embedded.get(file);
    };
    const plPages = pdf.getPages();
    const mappers = new Map();
    const mapperFor = (p) => {
      if (!mappers.has(p)) mappers.set(p, makeMapper(doc.loadPage(p), plPages[p]));
      return mappers.get(p);
    };
    const line = (p, a, b, thickness, color, opacity = 1) => {
      const m = mapperFor(p);
      const [ax, ay] = m.pt(a[0], a[1]);
      const [bx, by] = m.pt(b[0], b[1]);
      plPages[p].drawLine({ start: { x: ax, y: ay }, end: { x: bx, y: by }, thickness, color, opacity, lineCap: 1 });
    };

    // x, baselineY: start of the first line in page space. opts.rot turns the text frame so
    // text added on a page rotated in the editor stays upright after that rotation.
    const drawTextLines = async (p, text, x, baselineY, opts) => {
      const rot = opts.rot || 0;
      const at = (lx, ly) => {
        const [dx, dy] = frameOffset(rot, lx, ly);
        return [x + dx, baselineY + dy];
      };
      const m = mapperFor(p);
      const size = Math.max(1, Number(opts.size) || 12);
      const color = hexOrArrayToRgb(opts.color);
      const lines = [];
      for (const raw of String(text).normalize("NFC").split(/\r?\n/)) {
        const runs = [];
        let width = 0;
        for (const run of fontRuns(raw, opts.family, opts.bold, opts.italic)) {
          const font = await embed(run.file);
          const w = font.widthOfTextAtSize(run.text, size);
          runs.push({ ...run, font, w });
          width += w;
        }
        lines.push({ runs, width });
      }
      const boxWidth = Math.max(0, ...lines.map((l) => l.width));
      for (const [i, l] of lines.entries()) {
        if (!l.runs.length) continue;
        const shift = opts.align === "center" ? (boxWidth - l.width) / 2 : opts.align === "right" ? boxWidth - l.width : 0;
        const ly = i * size * 1.2;
        let lx = shift;
        for (const run of l.runs) {
          const [ux, uy] = m.pt(...at(lx, ly));
          plPages[p].drawText(run.text, { x: ux, y: uy, size, font: run.font, color, rotate: degrees(m.rot + rot) });
          lx += run.w;
        }
        if (opts.underline) {
          const uly = ly + size * 0.12;
          line(p, at(shift, uly), at(shift + l.width, uly), Math.max(0.5, size * 0.06), color);
        }
      }
    };

    for (const [p, items] of itemsByPage) {
      if (!items.length) continue;
      const leaf = plPages[p].node;
      leaf.normalize(); // wraps the existing content in q/Q
      let ops = "";
      for (const it of items) {
        if (it.raw) { ops += it.raw + "\n"; continue; }
        const font = await embed(it.run.file);
        const nm = leaf.newFontDictionary("PSL", font.ref).asString().slice(1);
        ops += runOps(it, nm, font.encodeText(it.run.text).toString()) + "\n";
      }
      leaf.addContentStream(pdf.context.register(pdf.context.flateStream("q\n" + ops + "Q\n")));
    }

    for (const o of objects) {
      const m = mapperFor(o.page);
      const page = plPages[o.page];
      const stroke = hexOrArrayToRgb(o.color);
      if (o.type === "text") {
        // o.x, o.y = top-left of the text box in page space (upright frame turned by o.rot)
        const [dx, dy] = frameOffset(o.rot, 0, o.size * 0.85);
        await drawTextLines(o.page, o.text, o.x + dx, o.y + dy, o);
      } else if (o.type === "whiteout") {
        page.drawRectangle({ ...m.rect([o.x, o.y, o.x + o.w, o.y + o.h]), color: rgb(1, 1, 1) });
      } else if (o.type === "highlight") {
        page.drawRectangle({ ...m.rect([o.x, o.y, o.x + o.w, o.y + o.h]), color: hexOrArrayToRgb(o.color || "#ffeb3b"), opacity: o.opacity });
      } else if (o.type === "rect") {
        page.drawRectangle({
          ...m.rect([o.x, o.y, o.x + o.w, o.y + o.h]),
          borderColor: stroke, borderWidth: o.strokeWidth, borderOpacity: o.opacity,
          ...(o.fill ? { color: hexOrArrayToRgb(o.fill), opacity: o.opacity } : {}),
        });
      } else if (o.type === "ellipse") {
        const [cx, cy] = m.pt(o.x + o.w / 2, o.y + o.h / 2);
        const sideways = m.rot === 90 || m.rot === 270;
        page.drawEllipse({
          x: cx, y: cy,
          xScale: (sideways ? o.h : o.w) / 2, yScale: (sideways ? o.w : o.h) / 2,
          borderColor: stroke, borderWidth: o.strokeWidth, borderOpacity: o.opacity,
          ...(o.fill ? { color: hexOrArrayToRgb(o.fill), opacity: o.opacity } : {}),
        });
      } else if (o.type === "line" || o.type === "arrow") {
        line(o.page, [o.x1, o.y1], [o.x2, o.y2], o.strokeWidth, stroke, o.opacity);
        if (o.type === "arrow") {
          const ang = Math.atan2(o.y2 - o.y1, o.x2 - o.x1);
          const len = Math.max(8, o.strokeWidth * 4);
          for (const da of [Math.PI * 0.85, -Math.PI * 0.85]) {
            line(o.page, [o.x2, o.y2], [o.x2 + len * Math.cos(ang + da), o.y2 + len * Math.sin(ang + da)], o.strokeWidth, stroke, o.opacity);
          }
        }
      } else if (o.type === "image") {
        const match = /^data:image\/(png|jpe?g);base64,(.+)$/.exec(o.src || "");
        if (!match) continue;
        // Copy into a fresh Uint8Array: small Buffers live at an offset inside Node's shared pool,
        // and pdf-lib's JPEG embedder ignores byteOffset.
        const data = new Uint8Array(Buffer.from(match[2], "base64"));
        let img;
        try {
          img = match[1] === "png" ? await pdf.embedPng(data) : await pdf.embedJpg(data);
        } catch {
          throw new BadRequest("Ảnh không hợp lệ hoặc bị hỏng.");
        }
        // bottom-left corner of the displayed box, mapped to user space
        const [dx, dy] = frameOffset(o.rot, 0, o.h);
        const [ux, uy] = m.pt(o.x + dx, o.y + dy);
        page.drawImage(img, { x: ux, y: uy, width: o.w, height: o.h, rotate: degrees(m.rot + o.rot), opacity: o.opacity });
      } else if (o.type === "ink") {
        for (const s of o.points) {
          for (let i = 1; i < s.length; i++) line(o.page, s[i - 1], s[i], o.strokeWidth, stroke, o.opacity);
        }
      }
    }

    // 3) Extra rotation, then page order/deletion.
    for (const { src, rotate } of order) {
      if (rotate) plPages[src].setRotation(degrees((plPages[src].getRotation().angle + rotate) % 360));
    }
    let out = await pdf.save();
    const sameOrder = order.length === plPages.length && order.every((e, i) => e.src === i);
    if (!sameOrder) {
      // MuPDF drops links/outlines into removed pages; garbage=compact then deletes every
      // object no longer referenced, so deleted pages' content is really gone from the file.
      const final = mupdf.Document.openDocument(out, "application/pdf").asPDF();
      try {
        const root = final.getTrailer().get("Root");
        const acroForm = root.get("AcroForm");
        final.rearrangePages(order.map((e) => e.src));
        // rearrangePages drops /AcroForm; restore it, keeping only fields whose widgets
        // sit on pages that survived (so deleted pages are not kept alive through /P).
        if (!acroForm.isNull()) {
          const kept = new Set();
          for (let i = 0; i < final.countPages(); i++) kept.add(final.findPage(i).asIndirect());
          const keepField = (f) => {
            const kids = f.get("Kids");
            if (kids.isArray()) {
              const live = final.newArray();
              for (let i = 0; i < kids.length; i++) if (keepField(kids.get(i))) live.push(kids.get(i));
              if (!live.length) return false;
              f.put("Kids", live);
              return true;
            }
            const p = f.get("P");
            return p.isNull() || kept.has(p.asIndirect());
          };
          const fields = acroForm.get("Fields");
          const live = final.newArray();
          if (fields.isArray()) for (let i = 0; i < fields.length; i++) if (keepField(fields.get(i))) live.push(fields.get(i));
          acroForm.put("Fields", live);
          root.put("AcroForm", acroForm);
        }
        out = copyOut(final.saveToBuffer("garbage=compact,compress"));
      } finally {
        final.destroy?.();
      }
    }

    const base = d.name.replace(/\.pdf$/i, "");
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(base + "-edited.pdf")}`);
    res.send(Buffer.from(out));
  } catch (e) {
    if (e instanceof BadRequest) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: "Lỗi khi lưu PDF: " + e.message });
  } finally {
    doc?.destroy?.();
  }
});

// JSON errors (e.g. malformed request bodies) instead of Express's HTML page with stack traces.
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({
    error: err.type === "entity.parse.failed" ? "Dữ liệu JSON không hợp lệ."
      : err.type === "entity.too.large" ? "Dữ liệu gửi lên quá lớn."
      : status >= 500 ? "Lỗi máy chủ." : "Yêu cầu không hợp lệ.",
  });
});

const server = app.listen(PORT, () => console.log(`PDF editor running at http://localhost:${PORT}`));
// Page renders run synchronously and can block the event loop for seconds on a heavy page. Node's
// default 5 s keep-alive timeout then closed idle sockets that the browser (or Render's proxy) had
// already sent the next request on: a POST /save is not retried, so exports failed with a reset
// connection. Keep idle connections longer than typical proxy idle timeouts (60 s).
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
