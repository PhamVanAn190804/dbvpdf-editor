"use strict";

// Bundled families are served from /fonts (see @font-face in style.css) so the preview matches the PDF.
const FONT_CSS = {
  inter: "'PS Inter', sans-serif",
  sans: "'PS Noto Sans', sans-serif",
  serif: "'PS Noto Serif', serif",
  mono: "'PS Noto Sans Mono', monospace",
  arial: "Arial, Helvetica, sans-serif",
  segoe: "'Segoe UI', sans-serif",
  calibri: "Calibri, Carlito, sans-serif",
  tahoma: "Tahoma, sans-serif",
  verdana: "Verdana, sans-serif",
  times: "'Times New Roman', Times, serif",
  georgia: "Georgia, serif",
  courier: "'Courier New', Courier, monospace",
};
// Mirror the server's glyph fallback chain (Noto Serif/Sans → Inter → Symbols 2) in the preview.
for (const [id, stack] of Object.entries(FONT_CSS)) {
  const latin = ["serif", "times", "georgia"].includes(id) ? "'PS Noto Serif'" : "'PS Noto Sans'";
  const generic = stack.slice(stack.lastIndexOf(",") + 1).trim();
  FONT_CSS[id] = `${stack.slice(0, stack.lastIndexOf(","))}, ${latin}, 'PS Inter', 'PS Symbols 2', ${generic}`;
}
let maxUploadMB = 50;
const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
const OBJ_LABEL = {
  text: "Văn bản", image: "Hình ảnh", whiteout: "Phủ trắng", highlight: "Tô sáng", rect: "Hình chữ nhật",
  ellipse: "Hình elip", line: "Đường thẳng", arrow: "Mũi tên", ink: "Nét vẽ", comment: "Bình luận",
};
const SHAPE_LABEL = {
  rect: "Hình chữ nhật", ellipse: "Hình elip", line: "Đường thẳng", arrow: "Mũi tên",
  ink: "Vẽ tự do", highlight: "Tô sáng", whiteout: "Phủ trắng",
};

const state = {
  doc: null, // { id, name, pages: [{ width, height, spans }] } — original pages
  file: null,
  fonts: Object.keys(FONT_CSS).map((id) => ({ id, label: id })),
  zoom: 1,
  zoomMode: "1",
  tool: "select",
  shape: "rect",
  edits: {}, // spanId -> { page, bbox, origin, text, size, family, bold, italic, underline, color }
  objects: [], // { id, type, page (source page index), ... }
  blanks: [], // added blank pages [{ w, h }]; source index = original count + i
  order: [], // display order [{ src, rotate }]
  selected: null, // { kind: "span" | "obj", id }
  undo: [],
  redo: [],
  current: 0, // index into order
  status: "none", // none | clean | dirty | draft | exported
  statusAt: null,
  textDefaults: { family: "inter", size: 14, bold: false, italic: false, underline: false, align: "left", color: "#1f2937" },
  shapeDefaults: { color: "#e11d48", fill: null, strokeWidth: 1.5, opacity: 1 },
  author: lsGet("pdfstudio.author") || "Bạn",
};
let objSeq = 0;
const newId = () => "o" + Date.now().toString(36) + (++objSeq);

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const pagesEl = $("#pages");
const scroller = $("#scroller");

// ---------- small helpers ----------

function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } }
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const rgbToHex = (c) => "#" + c.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
const icon = (id, cls = "ic") => `<svg class="${cls}"><use href="#i-${id}"/></svg>`;
const fmtTime = (t) => new Date(t).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
const fmtSize = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1).replace(".", ",") + " MB" : Math.max(1, Math.round(b / 1024)) + " KB");
const initials = (name) => (name || "?").trim().split(/\s+/).map((w) => w[0]).slice(-2).join("").toUpperCase();

// fetch() rejects with a TypeError ("Failed to fetch") when the connection drops or the server is
// restarting: show that in Vietnamese instead of the browser's English message.
// (Chrome "Failed to fetch", Firefox "NetworkError when attempting…", Safari "Load failed"; other
// TypeErrors are bugs and keep their own message.)
const isNetworkError = (e) => e instanceof TypeError && /fetch|network|load failed/i.test(e.message);
const errText = (e) => (isNetworkError(e) ? "Mất kết nối tới máy chủ, vui lòng thử lại." : e?.message || String(e));
function toast(msg, isErr = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("err", isErr);
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), isErr ? 5000 : 2600);
}
// Shown only if the work takes a moment, so quick actions never flash an overlay over the page.
function busy(on, text = "Đang xử lý…") {
  clearTimeout(busy._t);
  $("#busy-text").textContent = text;
  if (!on) $("#busy").hidden = true;
  else busy._t = setTimeout(() => ($("#busy").hidden = false), 200);
}

// ---------- page text, loaded after the upload ----------

// The upload only returns page sizes; each page's editable text arrives in chunks: the pages on screen
// first, the rest in the background (find & replace waits for all of it).
const SPAN_CHUNK = 10;
const spanChunks = new Map(); // doc object -> Map(chunk index -> promise)
function loadSpanChunk(doc, k) {
  if (!spanChunks.has(doc)) spanChunks.set(doc, new Map());
  const chunks = spanChunks.get(doc);
  if (!chunks.has(k)) {
    const from = k * SPAN_CHUNK, to = Math.min(doc.pages.length, from + SPAN_CHUNK);
    const get = () => fetch(`/api/doc/${doc.id}/spans?from=${from}&to=${to}`);
    const p = (async () => {
      const id = doc.id;
      let res = await get();
      if (res.status === 404 && state.doc === doc) { await reupload(id); res = await get(); }
      if (!res.ok) throw new Error("Không tải được chữ trên trang.");
      for (const { n, spans } of (await res.json()).pages) doc.pages[n].spans = spans;
    })();
    chunks.set(k, p);
    p.catch(() => chunks.delete(k)); // allow a retry later
  }
  return chunks.get(k);
}
const pageSpansReady = (src) => src >= origCount() || !!state.doc.pages[src].spans;
const ensurePageSpans = (src) => (pageSpansReady(src) ? Promise.resolve() : loadSpanChunk(state.doc, Math.floor(src / SPAN_CHUNK)));
// Every page's text, one chunk at a time so page renders are never stuck behind a long batch.
function loadAllSpans(doc = state.doc) {
  doc._allSpans ||= (async () => {
    for (let k = 0; k * SPAN_CHUNK < doc.pages.length; k++) {
      if (state.doc !== doc) return; // another file was opened
      await loadSpanChunk(doc, k);
    }
  })();
  doc._allSpans.catch(() => { doc._allSpans = null; });
  return doc._allSpans;
}

const origCount = () => state.doc.pages.length;
function pageInfo(src) {
  if (src < origCount()) {
    const p = state.doc.pages[src];
    return p.spans ? p : { ...p, spans: [] }; // text not loaded yet
  }
  const b = state.blanks[src - origCount()];
  return { width: b.w, height: b.h, spans: [], blank: true };
}
const spanPage = (id) => Number(id.slice(1, id.indexOf("s")));
const findSpan = (id) => state.doc.pages[spanPage(id)]?.spans?.find((s) => s.id === id);
const findObj = (id) => state.objects.find((o) => o.id === id);
const orderIndexOf = (src) => state.order.findIndex((e) => e.src === src);

// ---------- undo / redo / status ----------

// Image data URLs (often hundreds of KB each) are stored once and referenced by key in undo
// snapshots; otherwise every undo step copied every image in the document.
const imgKeys = new Map(), imgData = new Map();
function internImg(url) {
  let key = imgKeys.get(url);
  if (!key) {
    key = "@img" + imgKeys.size;
    imgKeys.set(url, key);
    imgData.set(key, url);
  }
  return key;
}
const snapState = () => ({
  edits: state.edits, objects: state.objects, blanks: state.blanks, order: state.order,
  textDefaults: state.textDefaults, shapeDefaults: state.shapeDefaults,
});
function snapshot() {
  return JSON.stringify(snapState(), (k, v) => (k === "src" && typeof v === "string" && v.startsWith("data:") ? internImg(v) : v));
}
// Self-contained snapshot (images inlined) for drafts stored across sessions.
const fullSnapshot = () => JSON.stringify(snapState());
function restore(snap) {
  Object.assign(state, JSON.parse(snap, (k, v) => (k === "src" && typeof v === "string" && imgData.has(v) ? imgData.get(v) : v)));
  state.selected = null;
}
let lastUndoKey = null, lastUndoTime = 0;
// key: consecutive changes with the same key within 1.5 s merge into one undo step (sliders, typing).
function pushUndo(key) {
  const now = Date.now();
  if (key && key === lastUndoKey && now - lastUndoTime < 1500) { lastUndoTime = now; markDirty(); return; }
  lastUndoKey = key; lastUndoTime = now;
  state.undo.push(snapshot());
  if (state.undo.length > 150) state.undo.shift();
  state.redo = [];
  markDirty();
}
function undo() {
  if (!state.undo.length) return toast("Không còn thao tác để hoàn tác");
  state.redo.push(snapshot());
  restore(state.undo.pop());
  lastUndoKey = null;
  markDirty();
  renderAll();
}
function redo() {
  if (!state.redo.length) return;
  state.undo.push(snapshot());
  restore(state.redo.pop());
  lastUndoKey = null;
  markDirty();
  renderAll();
}
function markDirty() {
  state.status = "dirty";
  updateStatus();
  schedulePagePreviews();
}
function updateStatus() {
  const el = $("#status-dirty");
  const text = {
    none: "Chưa mở tệp",
    clean: "Chưa có thay đổi",
    dirty: "Có thay đổi chưa lưu",
    draft: `Đã lưu bản nháp lúc ${state.statusAt ? fmtTime(state.statusAt) : ""}`,
    exported: `Đã xuất PDF lúc ${state.statusAt ? fmtTime(state.statusAt) : ""}`,
  }[state.status];
  el.className = "dirty " + (state.status === "dirty" ? "unsaved" : state.status === "draft" || state.status === "exported" ? "saved" : "");
  $("span", el).textContent = text;
  $("#btn-undo").disabled = !state.undo.length;
  $("#btn-redo").disabled = !state.redo.length;
  if (state.doc) {
    $("#status-pages").textContent = `${state.current + 1} / ${state.order.length} trang`;
    $("#status-size").textContent = `PDF · ${fmtSize(state.file.size)}`;
  } else {
    $("#status-pages").textContent = $("#status-size").textContent = "";
  }
}

// ---------- page images ----------

// Pages with edited spans are rendered by the server exactly as on export: original glyphs removed
// one by one (dotted leaders and other overlapping text stay) and the new text drawn in the span's own
// font. The HTML overlay only shows text while it is being typed or until that image arrives.
// The span being typed into is rendered removed, so the overlay text never doubles the original.
const previewCache = new Map(); // "doc|src|scale|edits" -> object URL
let editingSpanId = null;
const previewEdit = (e) => ({
  bbox: e.bbox, origin: e.origin, origSize: e.origSize ?? e.size, size: e.size, text: e.text, family: e.family,
  bold: e.bold, italic: e.italic, underline: e.underline, color: e.color, fontName: e.fontName, keepFont: e.keepFont,
  align: e.align || "left",
});
function pageEdits(src) {
  const edits = [], rendered = new Map();
  const entries = Object.entries(state.edits).filter(([, e]) => e.page === src);
  const editing = editingSpanId !== null && spanPage(editingSpanId) === src ? findSpan(editingSpanId) : null;
  if (editing && !state.edits[editing.id]) entries.push([editing.id, { ...spanEditBase(editing), ...spanView(editing), keepFont: true }]);
  for (const [id, e] of entries) {
    const pe = previewEdit(e);
    if (id === editingSpanId) pe.text = "";
    edits.push(pe);
    // key: what the image shows for this span; removed: the image has no glyphs there.
    rendered.set(id, { key: id === editingSpanId ? "editing" : JSON.stringify(pe), removed: !pe.text });
  }
  return { edits, rendered };
}
// Page images and thumbnails that failed (server down, restarting, connection lost) are requested again
// once the server answers: checked with growing pauses (3 s up to 30 s) while any image is broken, and
// right away when the browser comes back online. Each image gets a limited number of such retries.
let recoverTimer = null, recoverDelay = 3000;
function retryBrokenImages() {
  if (!state.doc) return;
  for (const im of document.querySelectorAll("#pages img, #thumbs img")) {
    const broken = im.dataset.failed || (im.complete && im.getAttribute("src") && !im.naturalWidth);
    if (!broken || !im._reload) continue;
    const n = Number(im.dataset.recoveries || 0);
    if (n >= 5) continue;
    im.dataset.recoveries = n + 1;
    im._reload();
  }
}
function scheduleRecovery() {
  if (recoverTimer) return;
  recoverTimer = setTimeout(async () => {
    recoverTimer = null;
    const up = await fetch("/healthz", { cache: "no-store" }).then((r) => r.ok, () => false);
    if (up) {
      recoverDelay = 3000;
      retryBrokenImages();
    } else {
      recoverDelay = Math.min(recoverDelay * 2, 30000);
      scheduleRecovery();
    }
  }, recoverDelay);
}
window.addEventListener("online", retryBrokenImages);

async function loadPageImage(img) {
  const src = Number(img.dataset.src);
  const { edits, rendered } = pageEdits(src);
  const key = img.dataset.scale + "|" + JSON.stringify(edits);
  if (img.dataset.key === key) return syncMasks(img);
  img.dataset.key = key;
  syncMasks(img); // mask stale glyphs right away; the new image follows
  const docId = state.doc.id;
  const url = `/api/doc/${docId}/page/${src}?scale=${img.dataset.scale}`;
  const show = (u) => {
    const done = () => {
      img._rendered = rendered;
      delete img.dataset.retried;
      delete img.dataset.failed;
      delete img.dataset.recoveries;
      syncMasks(img);
    };
    if (img.complete && img.naturalWidth && img.src === new URL(u, location.href).href) return done();
    img.onload = done;
    img.src = u;
  };
  if (!edits.length) return show(url);
  const cacheKey = [state.doc.id, src, img.dataset.scale, key].join("|");
  if (previewCache.has(cacheKey)) return show(previewCache.get(cacheKey));
  try {
    let res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ edits }) });
    if (res.status === 404) {
      await reupload(docId);
      res = await fetch(`/api/doc/${state.doc.id}/page/${src}?scale=${img.dataset.scale}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ edits }) });
    }
    if (!res.ok) throw new Error();
    const objUrl = URL.createObjectURL(await res.blob());
    previewCache.set(cacheKey, objUrl);
    if (previewCache.size > 40) {
      const [oldKey, oldUrl] = previewCache.entries().next().value;
      previewCache.delete(oldKey);
      // An image still on screen keeps its URL alive (re-rendered pages reuse that element).
      if (!pagesEl.querySelector(`img[src="${oldUrl}"]`)) URL.revokeObjectURL(oldUrl);
    }
    if (img.dataset.key === key) show(objUrl); // skip if a newer request superseded this one
  } catch {
    if (img.dataset.key === key) {
      delete img.dataset.key; // so the same preview is requested again later
      img.dataset.failed = "1";
      scheduleRecovery();
      toast("Không cập nhật được hình xem trước của trang.", true);
    }
  }
}
// The overlay shows a span's current text whenever the page image does not show it (while typing, or
// until the re-rendered image arrives). If the image still has other glyphs there (original text, or an
// older edit), the overlay also masks them so the two never overlap.
function syncMasks(img) {
  const layer = img.parentElement?.querySelector(".layer");
  if (!layer) return;
  for (const el of layer.querySelectorAll(".span")) syncSpanInk(el, img);
}
function syncSpanInk(el, img = el.closest(".page-inner")?.querySelector("img")) {
  const id = el.dataset.id;
  const shown = img?._rendered?.get(id); // undefined: the image shows the original glyphs
  const e = state.edits[id];
  const want = e ? JSON.stringify(previewEdit(e)) : undefined;
  const live = el.isContentEditable || shown?.key !== want;
  el.classList.toggle("live", live);
  el.classList.toggle("mask", live && !shown?.removed);
}
let previewTimer = null;
function schedulePagePreviews(delay = 60) {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => pagesEl.querySelectorAll(".page-inner > img").forEach((img) => loadPageImage(img)), delay);
}

// ---------- span edits ----------

function spanView(span) {
  const e = state.edits[span.id];
  return e
    ? { text: e.text, size: e.size, family: e.family, bold: e.bold, italic: e.italic, underline: e.underline, color: e.color, align: e.align || "left" }
    : { text: span.text, size: span.size, family: span.family, bold: span.bold, italic: span.italic, underline: false, color: rgbToHex(span.color), align: "left" };
}
// keepFont: family and style untouched, so the server draws the new text with the span's embedded font.
const spanEditBase = (span) => ({ page: spanPage(span.id), bbox: span.bbox, origin: span.origin, origSize: span.size, fontName: span.fontName });
function setEdit(span, patch) {
  const next = { ...spanView(span), ...patch };
  const unchanged =
    next.text === span.text && next.size === span.size && next.family === span.family && next.bold === span.bold &&
    next.italic === span.italic && !next.underline && next.color === rgbToHex(span.color) && next.align === "left";
  const keepFont = next.family === span.family && next.bold === span.bold && next.italic === span.italic;
  if (unchanged) delete state.edits[span.id];
  else state.edits[span.id] = { ...spanEditBase(span), ...next, keepFont };
}

// ---------- upload / documents ----------

async function postFile(file) {
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch("/api/upload", { method: "POST", body: fd });
  const data = await res.json().catch(() => ({ error: "Phản hồi không hợp lệ từ máy chủ." }));
  if (!res.ok) throw new Error(data.error || "Tải lên thất bại.");
  return data;
}

// Several opens can overlap (e.g. two files dropped in quick succession): the latest one wins, and an
// earlier upload that finishes later is discarded. Returns true when this file was opened.
let openSeq = 0;
async function openFile(file, restoreSnap = null) {
  $("#upload-error").hidden = true;
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return showUploadError("Vui lòng chọn tệp PDF.");
  if (file.size > maxUploadMB * 1024 * 1024) return showUploadError(`Tệp vượt quá ${maxUploadMB} MB.`);
  const seq = ++openSeq;
  busy(true, "Đang tải lên và phân tích PDF…");
  try {
    const data = await postFile(file);
    if (seq !== openSeq) return false;
    Object.assign(state, {
      doc: data, file, edits: {}, objects: [], blanks: [], selected: null, undo: [], redo: [], current: 0,
      order: data.pages.map((_, src) => ({ src, rotate: 0 })), status: "clean", statusAt: null,
    });
    if (restoreSnap) {
      restore(restoreSnap);
      state.status = "draft";
    }
    $("#app").classList.remove("no-doc");
    $("#dropzone").hidden = true;
    pagesEl.hidden = false;
    $("#filename").hidden = false;
    $("#filename-text").textContent = data.name;
    $("#btn-draft").disabled = $("#btn-export").disabled = $("#btn-add-page").disabled = $("#page-input").disabled = false;
    document.title = `${data.name} – PDF Studio`;
    $("#find-result").textContent = "";
    setTool("select");
    if (state.zoomMode === "fit") state.zoom = fitZoom();
    renderAll();
    scroller.scrollTop = 0;
    // The pages are on screen already; their text keeps loading in the background.
    loadAllSpans(data).then(() => {
      if (state.doc !== data) return;
      const spans = data.pages.reduce((n, p) => n + p.spans.length, 0);
      if (!spans) toast("Không tìm thấy chữ có thể sửa (có thể là PDF scan). Bạn vẫn có thể thêm chữ, ảnh, chữ ký…");
    }).catch(() => {});
    return true;
  } catch (e) {
    if (seq !== openSeq) return false;
    showUploadError(errText(e));
    toast(errText(e), true);
    return false;
  } finally {
    if (seq === openSeq) busy(false);
  }
}
function showUploadError(msg) {
  const el = $("#upload-error");
  el.textContent = msg;
  el.hidden = false;
}

// The server forgets documents after a period of inactivity; re-send the original file.
// Span ids are deterministic, so existing edits stay valid.
const docIdOf = (url) => /\/api\/doc\/([^/]+)\//.exec(url || "")?.[1] ?? state.doc.id;
// staleId: the id the failed request used; if the document was already re-sent since, nothing to do.
let reuploading = null;
function reupload(staleId = state.doc.id) {
  if (staleId !== state.doc.id) return reuploading || Promise.resolve();
  reuploading ||= postFile(state.file)
    .then((data) => { state.doc.id = data.id; })
    .finally(() => (reuploading = null));
  return reuploading;
}

$("#file-input").addEventListener("change", (e) => {
  openFile(e.target.files[0]);
  e.target.value = "";
});
$("#btn-open").addEventListener("click", () => {
  if (state.status === "dirty" && !confirm("Bỏ các thay đổi chưa lưu và mở tệp khác?")) return;
  $("#file-input").click();
});
// Drop a file anywhere in the window, also while a document is open: a PDF opens it (replacing the
// current one), a PNG/JPG is inserted as an image on the current page.
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
let dragDepth = 0;
const endDrag = () => { dragDepth = 0; document.body.classList.remove("dragging"); };
window.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  document.body.classList.add("dragging");
});
window.addEventListener("dragleave", (e) => { if (hasFiles(e) && --dragDepth <= 0) endDrag(); });
window.addEventListener("dragover", (e) => {
  e.preventDefault();
  if (hasFiles(e)) e.dataTransfer.dropEffect = "copy";
});
window.addEventListener("drop", (e) => {
  e.preventDefault();
  endDrag();
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) return;
  const pdf = files.find((f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name));
  const image = files.find(imageKind);
  if (pdf) {
    if (state.status === "dirty" && !confirm(`Bỏ các thay đổi chưa lưu và mở "${pdf.name}"?`)) return;
    return openFile(pdf);
  }
  if (image && state.doc) return readImage(image, (src, img) => placeImage(src, img.naturalWidth, img.naturalHeight));
  toast(state.doc ? "Chỉ hỗ trợ kéo thả tệp PDF hoặc ảnh PNG/JPG." : "Vui lòng chọn tệp PDF.", true);
});

// ---------- rendering ----------

function renderAll() {
  if (!state.doc) return;
  state.current = Math.min(state.current, state.order.length - 1);
  renderPages();
  renderThumbs();
  renderPanel();
  renderComments();
  updateStatus();
}

// Text overlays are built only for pages near the viewport: a long document has thousands of spans,
// and building them all made every re-render (undo, redo, zoom, page ops) take hundreds of ms.
const spanIO = new IntersectionObserver((entries) => {
  for (const en of entries) if (en.isIntersecting) fillSpans(en.target);
}, { root: scroller, rootMargin: "1500px 0px" });
function fillSpans(layer) {
  spanIO.unobserve(layer);
  if (layer.dataset.filled) return;
  const src = Number(layer.dataset.src);
  if (!pageSpansReady(src)) {
    if (layer.dataset.loading) return;
    layer.dataset.loading = "1";
    // A re-render may replace this layer meanwhile; the new one is filled on its own.
    ensurePageSpans(src)
      .then(() => layer.isConnected && fillSpans(layer))
      .catch((e) => layer.isConnected && toast(errText(e), true))
      .finally(() => delete layer.dataset.loading);
    return;
  }
  layer.dataset.filled = "1";
  const frag = document.createDocumentFragment();
  pageInfo(src).spans.forEach((s) => frag.appendChild(renderSpan(s)));
  layer.prepend(frag); // below the added objects
  const img = layer.parentElement?.querySelector("img");
  if (img) syncMasks(img);
  if (state.selected?.kind === "span" && spanPage(state.selected.id) === src) markSelected();
}

function renderPages() {
  const keep = scroller.scrollHeight > scroller.clientHeight ? scroller.scrollTop / scroller.scrollHeight : 0;
  // Keep the current page images: the browser shows them (scaled) until the new render arrives.
  const oldImgs = new Map();
  if (pagesEl.dataset.doc === state.doc.id) {
    for (const im of pagesEl.querySelectorAll(".page-inner > img")) oldImgs.set(im.dataset.src, im);
  }
  pagesEl.dataset.doc = state.doc.id;
  spanIO.disconnect();
  pagesEl.innerHTML = "";
  const z = state.zoom;
  const renderScale = Math.min(4, z * (window.devicePixelRatio || 1));
  state.order.forEach(({ src, rotate }, idx) => {
    const info = pageInfo(src);
    const sideways = rotate % 180 !== 0;
    const wrap = document.createElement("div");
    wrap.className = "page-wrap";
    wrap.dataset.idx = idx;
    wrap.style.width = (sideways ? info.height : info.width) * z + "px";
    wrap.style.height = (sideways ? info.width : info.height) * z + "px";

    const inner = document.createElement("div");
    inner.className = "page-inner";
    inner.dataset.rot = rotate;
    inner.dataset.src = src;
    inner.style.width = info.width * z + "px";
    inner.style.height = info.height * z + "px";
    inner.style.transform = `translate(-50%, -50%) rotate(${rotate}deg)`;

    if (!info.blank) {
      const img = oldImgs.get(String(src)) || document.createElement("img");
      oldImgs.delete(String(src));
      img.loading = "lazy";
      img.alt = `Trang ${idx + 1}`;
      img.dataset.src = src;
      img.dataset.scale = renderScale.toFixed(2);
      img._reload = () => {
        delete img.dataset.key;
        delete img.dataset.retried;
        delete img.dataset.failed;
        loadPageImage(img);
      };
      img.onerror = () => {
        delete img.dataset.key;
        if (img.dataset.retried) {
          // Given up for now: re-requested once the server answers again (see scheduleRecovery).
          img.dataset.failed = "1";
          scheduleRecovery();
          return toast(`Không tải được hình trang ${idx + 1}.`, true);
        }
        img.dataset.retried = "1";
        reupload(docIdOf(img.src)).then(() => loadPageImage(img)).catch((e) => {
          img.dataset.failed = "1";
          scheduleRecovery();
          toast(errText(e), true);
        });
      };
      inner.appendChild(img);
    }
    const layer = document.createElement("div");
    layer.className = "layer tool-" + state.tool;
    layer.dataset.src = src;
    if (!info.blank) spanIO.observe(layer);
    state.objects.filter((o) => o.page === src).forEach((o) => layer.appendChild(renderObj(o)));
    bindLayer(layer, src);
    inner.appendChild(layer);
    const img = inner.querySelector("img");
    if (img) loadPageImage(img);
    wrap.appendChild(inner);
    pagesEl.appendChild(wrap);
  });
  scroller.scrollTop = keep * scroller.scrollHeight;
  // Pages on screen get their text right away (the observer would add it a frame later).
  const view = scroller.getBoundingClientRect();
  for (const layer of pagesEl.querySelectorAll(".layer")) {
    const r = layer.getBoundingClientRect();
    if (r.bottom > view.top - 200 && r.top < view.bottom + 200) fillSpans(layer);
  }
  if (state.selected) markSelected();
}

function renderThumbs() {
  const box = $("#thumbs");
  // Thumbnails show the original pages, so they only change with the page list itself.
  const sig = JSON.stringify([state.doc.id, state.order, state.blanks]);
  if (box.dataset.sig === sig) {
    $$(".thumb", box).forEach((t, i) => t.classList.toggle("current", i === state.current));
    return;
  }
  box.dataset.sig = sig;
  box.innerHTML = "";
  const BW = 160, BH = 186;
  state.order.forEach(({ src, rotate }, idx) => {
    const info = pageInfo(src);
    const sideways = rotate % 180 !== 0;
    const dw = sideways ? info.height : info.width, dh = sideways ? info.width : info.height;
    const s = Math.min(BW / dw, BH / dh);
    const t = document.createElement("div");
    t.className = "thumb" + (idx === state.current ? " current" : "");
    t.innerHTML = `
      <div class="thumb-img"><div class="tp" style="width:${dw * s}px;height:${dh * s}px">
        ${info.blank ? "" : `<img loading="lazy" alt="" src="/api/doc/${state.doc.id}/page/${src}?scale=${(s * 2).toFixed(3)}"
          style="position:absolute;left:50%;top:50%;width:${info.width * s}px;height:${info.height * s}px;transform:translate(-50%,-50%) rotate(${rotate}deg)">`}
      </div></div>
      <div class="thumb-foot"><span>Trang ${idx + 1}${info.blank ? " · trắng" : ""}</span>
        <button class="icon-btn sm" title="Tuỳ chọn trang">${icon("more")}</button></div>`;
    // The server forgets documents after an hour: lazy thumbnails loaded later would 404.
    const timg = t.querySelector("img");
    if (timg) {
      timg._reload = () => {
        delete timg.dataset.retried;
        delete timg.dataset.failed;
        timg.src = `/api/doc/${state.doc.id}/page/${src}?scale=${(s * 2).toFixed(3)}`;
      };
      timg.onload = () => { delete timg.dataset.retried; delete timg.dataset.recoveries; };
      timg.onerror = () => {
        const giveUp = () => { timg.dataset.failed = "1"; scheduleRecovery(); };
        if (timg.dataset.retried) return giveUp();
        timg.dataset.retried = "1";
        reupload(docIdOf(timg.src)).then(() => timg._reload(), giveUp);
      };
    }
    t.addEventListener("click", (e) => {
      if (e.target.closest(".icon-btn")) return openPageMenu(e.target.closest(".icon-btn"), idx);
      goToPage(idx);
    });
    box.appendChild(t);
  });
  $("#page-total").textContent = state.order.length;
  $("#page-input").max = state.order.length;
}

function renderSpan(s) {
  const z = state.zoom;
  const v = spanView(s);
  const el = document.createElement("div");
  el.className = "span";
  el.dataset.id = s.id;
  const h = (s.bbox[3] - s.bbox[1]) * z;
  Object.assign(el.style, {
    left: s.bbox[0] * z + "px", top: s.bbox[1] * z + "px",
    minWidth: (s.bbox[2] - s.bbox[0]) * z + "px", height: h + "px", lineHeight: h + "px",
  });
  if (state.edits[s.id]) el.classList.add("edited");
  applyTextStyle(el, v);
  el.textContent = v.text;

  el.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    if (el.isContentEditable) return e.stopPropagation();
    if (state.tool === "text") {
      e.preventDefault(); e.stopPropagation();
      startEditSpan(el, s);
    } else if (state.tool === "select") {
      e.preventDefault(); e.stopPropagation();
      select({ kind: "span", id: s.id });
    }
  });
  el.addEventListener("dblclick", () => state.tool === "select" && startEditSpan(el, s));
  el.addEventListener("paste", (e) => pastePlain(e, false));
  el.addEventListener("input", () => {
    setEdit(s, { text: el.innerText.normalize("NFC").replace(/\n+$/, "").replace(/\n/g, " ") });
    el.classList.add("edited");
  });
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); el.blur(); }
  });
  el.addEventListener("blur", (e) => {
    el.contentEditable = "false";
    if (editingSpanId === s.id) { editingSpanId = null; schedulePagePreviews(0); }
    el.classList.toggle("edited", !!state.edits[s.id]);
    applyTextStyle(el, spanView(s));
    if (JSON.stringify(state.edits[s.id] || null) !== el._before) {
      // The whole edit (typing plus any formatting applied meanwhile) is one undo step.
      state.undo.length = Math.min(state.undo.length, el._undoLen ?? state.undo.length);
      state.undo.push(el._snap);
      state.redo = [];
      lastUndoKey = null;
      markDirty();
    }
    if (state.selected?.id === s.id) markSelected();
    // Focus moved into the panel (e.g. the font select): re-rendering now would swap the control mid-click.
    if (!e.relatedTarget?.closest?.("#tab-props")) renderPanel();
  });
  return el;
}

function startEditSpan(el, s) {
  editingSpanId = s.id;
  schedulePagePreviews(0); // page image without this span's glyphs, under the text being typed
  el._snap = snapshot();
  el._before = JSON.stringify(state.edits[s.id] || null);
  el._undoLen = state.undo.length;
  select({ kind: "span", id: s.id });
  el.classList.add("edited");
  applyTextStyle(el, spanView(s));
  el.contentEditable = "true";
  syncSpanInk(el);
  el.focus();
  const r = document.createRange();
  r.selectNodeContents(el);
  r.collapse(false);
  getSelection().removeAllRanges();
  getSelection().addRange(r);
  markSelected();
  renderPanel();
}

function applyTextStyle(el, v) {
  el.style.fontFamily = FONT_CSS[v.family] || FONT_CSS.sans;
  el.style.fontSize = v.size * state.zoom + "px";
  el.style.fontWeight = v.bold ? "700" : "400";
  el.style.fontStyle = v.italic ? "italic" : "normal";
  el.style.textDecoration = v.underline ? "underline" : "none";
  if (v.align) el.style.textAlign = v.align;
  el.style.color = v.color;
  if (el.classList.contains("span")) {
    // Anchor the overlay like the export: longer right-aligned text grows to the left, centred both ways.
    const s = findSpan(el.dataset.id);
    if (s && !s.dir) {
      const z = state.zoom, a = v.align || "left";
      const x = a === "right" ? s.bbox[2] : a === "center" ? (s.bbox[0] + s.bbox[2]) / 2 : s.bbox[0];
      el.style.left = x * z + "px";
      el.style.transform = a === "right" ? "translateX(-100%)" : a === "center" ? "translateX(-50%)" : "";
    }
    syncSpanInk(el);
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}
function arrowHead(o) {
  const ang = Math.atan2(o.y2 - o.y1, o.x2 - o.x1);
  const len = Math.max(8, o.strokeWidth * 4);
  return [Math.PI * 0.85, -Math.PI * 0.85].map((da) => [o.x2 + len * Math.cos(ang + da), o.y2 + len * Math.sin(ang + da)]);
}
function strokePath(o, z) {
  if (o.type === "ink") return o.points.map((s) => s.map(([x, y], i) => `${i ? "L" : "M"}${(x * z).toFixed(1)} ${(y * z).toFixed(1)}`).join(" ")).join(" ");
  let d = `M${o.x1 * z} ${o.y1 * z} L${o.x2 * z} ${o.y2 * z}`;
  if (o.type === "arrow") for (const [hx, hy] of arrowHead(o)) d += ` M${o.x2 * z} ${o.y2 * z} L${hx * z} ${hy * z}`;
  return d;
}

function renderObj(o) {
  const z = state.zoom;
  const el = document.createElement("div");
  el.className = "obj " + o.type;
  el.dataset.id = o.id;

  if (o.type === "ink" || o.type === "line" || o.type === "arrow") {
    el.classList.add("svgobj");
    const svg = svgEl("svg", {});
    const d = strokePath(o, z);
    svg.append(
      svgEl("path", { class: "vis", d, fill: "none", stroke: o.color, "stroke-width": o.strokeWidth * z, "stroke-opacity": o.opacity, "stroke-linecap": "round", "stroke-linejoin": "round" }),
      svgEl("path", { class: "hit", d, fill: "none", stroke: "transparent", "stroke-width": Math.max(o.strokeWidth * z, 10) })
    );
    if (o.type !== "ink") {
      for (const end of [1, 2]) {
        const c = svgEl("circle", { class: "end", cx: o["x" + end] * z, cy: o["y" + end] * z, r: 5 });
        onPress(c, (e) => startEndDrag(e, o, end));
        svg.appendChild(c);
      }
    }
    onPress($(".hit", svg), (e) => startDrag(e, o));
    el.appendChild(svg);
    return el;
  }

  Object.assign(el.style, { left: o.x * z + "px", top: o.y * z + "px" });
  // Created on a page rotated in the editor: counter-rotate so it reads upright.
  if (o.rot) Object.assign(el.style, { transformOrigin: "0 0", transform: `rotate(${-o.rot}deg)` });

  if (o.type === "comment") {
    el.innerHTML = icon("comment");
    el.title = o.text || "Bình luận";
    onPress(el, (e) => startDrag(e, o));
    return el;
  }

  if (o.type === "text") {
    applyTextStyle(el, o);
    el.textContent = o.text;
    el.contentEditable = "true";
    el.spellcheck = false;
    const handle = document.createElement("span");
    handle.className = "handle";
    handle.contentEditable = "false";
    handle.title = "Kéo để di chuyển";
    el.appendChild(handle);
    onPress(handle, (e) => startDrag(e, o));
    el.addEventListener("mousedown", (e) => {
      e.stopPropagation();
      if (state.selected?.id !== o.id) select({ kind: "obj", id: o.id });
    });
    // A new box arrives with _snap already set (the state before it existed), so creating and
    // typing into it is a single undo step, and an abandoned empty box leaves no step behind.
    el.addEventListener("focus", () => {
      if (el._snap) return;
      el._snap = snapshot();
      el._before = o.text;
      el._undoLen = state.undo.length;
    });
    el.addEventListener("paste", (e) => pastePlain(e, true));
    el.addEventListener("input", () => { o.text = textOf(el).normalize("NFC"); });
    el.addEventListener("blur", () => {
      const snap = el._snap;
      el._snap = null;
      const empty = !o.text.trim();
      const commit = snap && (empty ? !!el._before?.trim() : o.text !== el._before);
      if (empty || commit) state.undo.length = Math.min(state.undo.length, el._undoLen ?? state.undo.length);
      if (commit) {
        state.undo.push(snap);
        state.redo = [];
        lastUndoKey = null;
        markDirty();
      }
      if (empty) removeObj(o.id, false);
    });
    return el;
  }

  el.style.width = o.w * z + "px";
  el.style.height = o.h * z + "px";
  el.style.opacity = o.opacity ?? 1;
  if (o.type === "image") {
    const img = document.createElement("img");
    img.src = o.src;
    img.alt = "";
    el.appendChild(img);
  } else if (o.type === "highlight") {
    el.style.background = o.color;
    el.style.opacity = o.opacity ?? 0.4;
  } else if (o.type === "rect" || o.type === "ellipse") {
    el.style.border = `${Math.max(1, o.strokeWidth * z)}px solid ${o.color}`;
    el.style.background = o.fill || "transparent";
  }
  const rz = document.createElement("div");
  rz.className = "resize";
  el.appendChild(rz);
  onPress(rz, (e) => startResize(e, o));
  onPress(el, (e) => startDrag(e, o));
  return el;
}

// Pasting into text on the page inserts plain text only. Otherwise the browser pastes the source's
// HTML (Word, Excel, Zalo, web pages): its fonts and colours, sometimes an image instead of the
// text, and hidden characters. Vietnamese copied as decomposed accents (NFD) is recomposed, so each
// letter is drawn as one glyph in the document's font.
function cleanPasted(text, multiline) {
  let t = text
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[   ]/g, " ") // non-breaking spaces
    .replace(/[​-‍⁠﻿­]/g, "") // zero-width characters, soft hyphen
    .replace(/\t/g, " ");
  if (!multiline) t = t.replace(/\s*\n\s*/g, " ").trim();
  return t;
}
function pastePlain(e, multiline) {
  e.preventDefault();
  const raw = e.clipboardData?.getData("text/plain") || "";
  const text = cleanPasted(raw, multiline);
  // Nothing to insert: say why only when the clipboard had no text at all (e.g. an image).
  if (!text) return raw ? undefined : toast("Chỉ dán được chữ (không dán hình ảnh vào đoạn chữ).", true);
  // insertText keeps the browser's own undo (Ctrl+Z while typing) and fires "input" like typing does.
  if (!document.execCommand("insertText", false, text)) {
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const r = sel.getRangeAt(0);
    r.deleteContents();
    r.insertNode(document.createTextNode(text));
    r.collapse(false);
    e.target.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

function textOf(el) {
  let t = "";
  el.childNodes.forEach((n) => {
    if (n.classList?.contains("handle")) return;
    t += n.nodeType === 3 ? n.textContent : n.nodeName === "BR" ? "\n" : (n.nodeName === "DIV" ? "\n" : "") + n.textContent;
  });
  return t.replace(/^\n/, "").replace(/\n+$/, "");
}

function rerenderObj(o) {
  const old = $(`.obj[data-id="${o.id}"]`);
  if (!old) return;
  const fresh = renderObj(o);
  old.replaceWith(fresh);
  if (state.selected?.id === o.id) markSelected();
}

// ---------- selection ----------

function select(sel) {
  state.selected = sel;
  markSelected();
  renderPanel();
  if (sel?.kind === "obj" && findObj(sel.id)?.type === "comment") renderComments();
  else $$(".c-item.on").forEach((n) => n.classList.remove("on"));
}
function markSelected() {
  $$(".selected").forEach((n) => { n.classList.remove("selected"); delete n.dataset.badge; });
  const sel = state.selected;
  if (!sel) return;
  const el = $(`[data-id="${sel.id}"]`);
  if (!el) return;
  el.classList.add("selected");
  if (sel.kind === "span") el.dataset.badge = (el.isContentEditable ? "Đang sửa · " : "Đang chọn · ") + "Văn bản";
  else {
    const o = findObj(sel.id);
    if (o && !["ink", "line", "arrow", "comment"].includes(o.type)) el.dataset.badge = "Đang chọn · " + OBJ_LABEL[o.type];
  }
}
function selectedTarget() {
  const s = state.selected;
  if (!s) return null;
  if (s.kind === "span") {
    const span = findSpan(s.id);
    return span ? { kind: "span", span, v: spanView(span) } : null;
  }
  const o = findObj(s.id);
  return o ? { kind: "obj", o, v: o } : null;
}
function deleteSelected() {
  const t = selectedTarget();
  if (!t) return;
  pushUndo();
  if (t.kind === "span") {
    setEdit(t.span, { text: "" });
    state.selected = null;
    renderPages();
    renderPanel();
  } else removeObj(t.o.id, false);
}
function removeObj(id, withUndo = true) {
  if (withUndo) pushUndo();
  const o = findObj(id);
  state.objects = state.objects.filter((x) => x.id !== id);
  $(`.obj[data-id="${id}"]`)?.remove();
  if (state.selected?.id === id) state.selected = null;
  renderPanel();
  if (o?.type === "comment") renderComments();
}

// ---------- properties panel ----------

const colorRow = (key, value, label = value) => `
  <label class="color-row" style="--c:${value || "transparent"}">
    <span class="dot"></span><span class="hex">${esc(label)}</span>
    <input type="color" data-prop="${key}" value="${value || "#ffffff"}">
  </label>`;
const tipBox = (title, text) => `
  <div class="tip"><div class="tip-box">${icon("info")}<div><b>${title}</b>${text}</div></div></div>`;

function renderPanel() {
  const body = $("#tab-props");
  if (!state.doc) {
    body.innerHTML = `<div class="empty">${icon("file")}<div>Mở một tệp PDF để bắt đầu chỉnh sửa.</div></div>`;
    return;
  }
  const t = selectedTarget();
  const editing = t?.kind === "span" && $(`.span[data-id="${t.span.id}"]`)?.isContentEditable;
  let html = "";

  if (!t) {
    const nEdits = Object.keys(state.edits).length;
    const nObjs = state.objects.length;
    html = `
      <div class="p-head"><div><h4>Tài liệu</h4><p>${esc(state.doc.name)}</p></div></div>
      <div class="p-group"><span class="p-label">Thông tin</span>
        <div>${state.order.length} trang · ${fmtSize(state.file.size)}</div>
        <div class="muted">${nEdits} đoạn chữ đã sửa · ${nObjs} đối tượng đã thêm</div>
      </div>
      ${state.tool === "text" ? textControls(state.textDefaults, false, "Định dạng cho hộp văn bản mới") : ""}
      ${tipBox("Mẹo nhanh", state.tool === "text"
        ? "Bấm vào chữ có sẵn để sửa, hoặc bấm vào chỗ trống để thêm hộp văn bản."
        : "Nhấp đúp vào bất kỳ đoạn văn nào để chỉnh sửa trực tiếp trên trang.")}`;
  } else if (t.kind === "span" || t.o.type === "text") {
    const isSpan = t.kind === "span";
    html = `
      <div class="p-head"><div><h4>Văn bản</h4><p>${editing ? "Đang chỉnh sửa nội dung" : isSpan ? "Văn bản gốc trong PDF" : "Hộp văn bản mới"}</p></div>
        <button class="icon-btn danger" data-act="delete" title="Xoá (Delete)">${icon("trash")}</button></div>
      ${textControls(t.v, isSpan, null, !(isSpan && t.span.dir))}
      ${isSpan && state.edits[t.span.id] ? `<button class="btn outline" data-act="reset" style="width:100%">Khôi phục văn bản gốc</button>` : ""}
      ${isSpan && !editing ? `<button class="btn primary" data-act="edit" style="width:100%;margin-top:8px">Sửa nội dung</button>` : ""}
      ${tipBox("Mẹo nhanh", isSpan ? "Nhấp đúp vào bất kỳ đoạn văn nào để chỉnh sửa trực tiếp trên trang. Enter để xong." : "Kéo chấm xanh ở góc để di chuyển hộp văn bản. Shift+Enter để xuống dòng.")}`;
  } else {
    const o = t.o;
    const head = `<div class="p-head"><div><h4>${OBJ_LABEL[o.type]}</h4><p>Trang ${orderIndexOf(o.page) + 1}</p></div>
      <button class="icon-btn danger" data-act="delete" title="Xoá (Delete)">${icon("trash")}</button></div>`;
    const opacity = `<div class="p-group"><span class="p-label">Độ mờ · ${Math.round((o.opacity ?? 1) * 100)}%</span>
      <input type="range" min="10" max="100" step="5" data-prop="opacity" value="${Math.round((o.opacity ?? 1) * 100)}"></div>`;
    const stroke = `<div class="p-group"><span class="p-label">Độ dày nét · ${o.strokeWidth} pt</span>
      <input type="range" min="0.5" max="12" step="0.5" data-prop="strokeWidth" value="${o.strokeWidth}"></div>`;
    if (o.type === "rect" || o.type === "ellipse") {
      html = head + `
        <div class="p-group"><span class="p-label">Màu viền</span>${colorRow("color", o.color)}</div>
        <div class="p-group"><span class="p-label">Màu nền</span>
          <div class="row">${colorRow("fill", o.fill, o.fill || "Không có")}</div>
          <label class="check" style="margin-top:8px"><input type="checkbox" data-prop="nofill" ${o.fill ? "" : "checked"}> Không có màu nền</label></div>
        ${stroke}${opacity}`;
    } else if (o.type === "line" || o.type === "arrow" || o.type === "ink") {
      html = head + `<div class="p-group"><span class="p-label">Màu</span>${colorRow("color", o.color)}</div>${stroke}${opacity}`;
    } else if (o.type === "highlight") {
      html = head + `<div class="p-group"><span class="p-label">Màu tô</span>${colorRow("color", o.color)}</div>${opacity}`;
    } else if (o.type === "whiteout") {
      html = head + `<div class="note-warn">Khi xuất PDF, chữ và phần ảnh nằm dưới vùng này sẽ bị <b>xoá hẳn</b> khỏi tệp (không thể sao chép hay tìm kiếm lại).</div>`;
    } else if (o.type === "image") {
      html = head + `
        <div class="p-group"><span class="p-label">Kích thước (pt)</span>
          <div class="two"><input type="number" min="5" step="1" data-prop="w" value="${Math.round(o.w)}" title="Rộng">
          <input type="number" min="5" step="1" data-prop="h" value="${Math.round(o.h)}" title="Cao"></div>
          <label class="check" style="margin-top:8px"><input type="checkbox" data-prop="keepRatio" ${o.keepRatio !== false ? "checked" : ""}> Giữ tỉ lệ</label></div>
        ${opacity}${tipBox("Mẹo nhanh", "Kéo để di chuyển, kéo ô vuông ở góc dưới để đổi kích thước. Giữ Shift để thay đổi tự do.")}`;
    } else if (o.type === "comment") {
      html = head + `
        <div class="p-group"><span class="p-label">Nội dung bình luận</span>
          <textarea data-prop="text" placeholder="Nhập bình luận…">${esc(o.text)}</textarea></div>
        <div class="p-group"><span class="p-label">Người viết</span><input type="text" data-prop="author" value="${esc(o.author || "")}"></div>
        ${tipBox("Mẹo nhanh", "Bình luận được xuất thành ghi chú (sticky note) chuẩn PDF, mở được bằng Acrobat, Foxit, trình duyệt…")}`;
    }
  }
  body.innerHTML = html;
  bindPanel(body, t);
}

// alignable: false for existing text that does not run left to right (rotated/vertical): alignment is ignored there.
function textControls(v, isSpan, title = null, alignable = true) {
  const fonts = state.fonts.map((f) => `<option value="${f.id}" ${f.id === v.family ? "selected" : ""}>${esc(f.label)}</option>`).join("");
  const alignIcon = { left: "align-left", center: "align-center", right: "align-right" }[v.align || "left"];
  return `
    ${title ? `<div class="p-group"><span class="p-label"><b>${title}</b></span></div>` : ""}
    <div class="p-group"><span class="p-label">Font chữ</span><select data-prop="family">${fonts}</select></div>
    <div class="p-group"><span class="p-label">Cỡ chữ</span>
      <div class="stepper"><button class="sq" data-act="size-" title="Giảm">${icon("minus")}</button>
      <input type="number" min="1" max="500" step="0.5" data-prop="size" value="${Math.round(v.size * 10) / 10}">
      <button class="sq" data-act="size+" title="Tăng">${icon("plus")}</button></div></div>
    <div class="p-group"><span class="p-label">Định dạng</span>
      <div class="row">
        <button class="sq ${v.bold ? "on" : ""}" data-toggle="bold" title="Đậm (Ctrl+B)"><b>B</b></button>
        <button class="sq ${v.italic ? "on" : ""}" data-toggle="italic" title="Nghiêng (Ctrl+I)"><i style="font-family:serif">I</i></button>
        <button class="sq ${v.underline ? "on" : ""}" data-toggle="underline" title="Gạch chân (Ctrl+U)"><u>U</u></button>
        <button class="sq" data-act="align" title="${!alignable ? "Không căn lề được chữ xoay hoặc chữ dọc" : isSpan ? "Căn lề: trái (giữ điểm đầu), giữa, phải (giữ mép phải, vd. số tiền trước chữ “đồng”)" : "Căn lề"}" ${alignable ? "" : "disabled"}>${icon(alignIcon)}</button>
      </div></div>
    <div class="p-group"><span class="p-label">Màu văn bản</span>${colorRow("color", v.color)}</div>`;
}

function bindPanel(body, t) {
  // Keep focus inside the span being edited when clicking buttons.
  $$("button", body).forEach((b) => b.addEventListener("mousedown", (e) => e.preventDefault()));
  $$("[data-toggle]", body).forEach((b) =>
    b.addEventListener("click", () => applyProp({ [b.dataset.toggle]: !b.classList.contains("on") }, { panel: true }))
  );
  $$("[data-act]", body).forEach((b) =>
    b.addEventListener("click", () => {
      const act = b.dataset.act;
      const cur = t ? t.v : state.textDefaults;
      if (act === "delete") deleteSelected();
      else if (act === "reset") {
        pushUndo();
        delete state.edits[t.span.id];
        renderPages();
        renderPanel();
      } else if (act === "edit") {
        const el = $(`.span[data-id="${t.span.id}"]`);
        if (el) startEditSpan(el, t.span);
      } else if (act === "size-" || act === "size+") {
        const size = Math.max(1, Math.min(500, Math.round((cur.size + (act === "size+" ? 1 : -1)) * 2) / 2));
        applyProp({ size }, { panel: true, key: "size" });
      } else if (act === "align") {
        const next = { left: "center", center: "right", right: "left" }[cur.align || "left"];
        applyProp({ align: next }, { panel: true });
      }
    })
  );
  $$("[data-prop]", body).forEach((inp) => {
    const prop = inp.dataset.prop;
    const live = inp.type === "range" || inp.type === "color" || inp.tagName === "TEXTAREA" || (inp.type === "text");
    inp.addEventListener(live ? "input" : "change", () => {
      let v = inp.value;
      if (prop === "nofill") return applyProp({ fill: inp.checked ? null : t.o.fill || "#fde68a" }, { panel: true });
      if (prop === "keepRatio") return applyProp({ keepRatio: inp.checked }, { panel: true });
      if (prop === "opacity") v = Number(v) / 100;
      else if (prop === "strokeWidth" || prop === "size") v = Number(v);
      else if (prop === "w" || prop === "h") {
        v = Math.max(5, Number(v) || 5);
        const o = t.o;
        const patch = { [prop]: v };
        if (o.keepRatio !== false) {
          const ratio = o.w / o.h;
          if (prop === "w") patch.h = v / ratio;
          else patch.w = v * ratio;
        }
        return applyProp(patch, { panel: true });
      }
      if ((prop === "size" && !(v >= 1 && v <= 500))) return;
      if (prop === "author") lsSet("pdfstudio.author", (state.author = v));
      applyProp({ [prop]: v }, { key: prop, panel: false });
      // Update inline labels without re-rendering (keeps the slider/textarea focused).
      if (inp.type === "range") {
        const label = inp.previousElementSibling;
        if (label) label.textContent = label.textContent.replace(/·.*$/, "· " + (prop === "opacity" ? Math.round(v * 100) + "%" : v + " pt"));
      }
      if (inp.type === "color") {
        const row = inp.closest(".color-row");
        row.style.setProperty("--c", v);
        $(".hex", row).textContent = v;
        if (prop === "fill") { const cb = $('[data-prop="nofill"]', body); if (cb) cb.checked = false; }
      }
      if (prop === "text") renderComments();
    });
  });
}

// opts.panel: re-render the panel afterwards; opts.key: merge undo steps.
function applyProp(patch, opts = {}) {
  const t = selectedTarget();
  if (!t) {
    Object.assign(state.textDefaults, patch);
    if (opts.panel) renderPanel();
    return;
  }
  pushUndo(opts.key ? `${state.selected.id}:${opts.key}` : null);
  if (t.kind === "span") {
    setEdit(t.span, patch);
    const el = $(`.span[data-id="${t.span.id}"]`);
    if (el) {
      el.classList.toggle("edited", !!state.edits[t.span.id] || el.isContentEditable);
      applyTextStyle(el, spanView(t.span));
    }
  } else {
    Object.assign(t.o, patch);
    if (t.o.type === "text") {
      const { family, size, bold, italic, underline, align, color } = t.o;
      Object.assign(state.textDefaults, { family, size, bold, italic, underline, align, color });
      const el = $(`.obj[data-id="${t.o.id}"]`);
      if (el) applyTextStyle(el, t.o);
    } else if (["rect", "ellipse", "line", "arrow", "ink"].includes(t.o.type)) {
      for (const k of ["color", "fill", "strokeWidth", "opacity"]) if (k in patch) state.shapeDefaults[k] = patch[k];
      rerenderObj(t.o);
    } else if (t.o.type !== "comment") rerenderObj(t.o);
  }
  if (opts.panel) renderPanel();
}

// ---------- comments tab ----------

function renderComments() {
  // Comments on deleted pages sort last and are shown dimmed; they are not exported.
  const rank = (o) => (orderIndexOf(o.page) < 0 ? Infinity : orderIndexOf(o.page));
  const list = state.objects
    .filter((o) => o.type === "comment")
    .sort((a, b) => rank(a) - rank(b) || a.y - b.y);
  const live = list.filter((o) => orderIndexOf(o.page) >= 0).length;
  const cnt = $("#comment-count");
  cnt.hidden = !live;
  cnt.textContent = live;
  const body = $("#tab-comments");
  if (!state.doc || !list.length) {
    body.innerHTML = `<div class="empty">${icon("comment")}<div>Chưa có bình luận.<br>Chọn công cụ <b>Chú thích</b> rồi bấm lên trang để thêm.</div></div>`;
    return;
  }
  body.innerHTML = list.map((o) => {
    const idx = orderIndexOf(o.page);
    return `<div class="c-item ${state.selected?.id === o.id ? "on" : ""} ${idx < 0 ? "gone" : ""}" data-cid="${o.id}">
      <div class="c-top"><span class="c-av">${esc(initials(o.author))}</span>
        <div class="c-meta"><b>${esc(o.author || "Ẩn danh")}</b><span>${idx >= 0 ? "Trang " + (idx + 1) : "Trang đã xoá"} · ${fmtTime(o.created)}</span></div>
        <button class="icon-btn sm danger" data-del title="Xoá bình luận">${icon("trash")}</button></div>
      <div class="c-text ${o.text ? "" : "empty-text"}">${esc(o.text || "Chưa có nội dung")}</div></div>`;
  }).join("");
  $$(".c-item", body).forEach((item) =>
    item.addEventListener("click", (e) => {
      const id = item.dataset.cid;
      if (e.target.closest("[data-del]")) return removeObj(id);
      const o = findObj(id);
      const idx = orderIndexOf(o.page);
      if (idx < 0) return toast("Bình luận này nằm trên trang đã xoá. Hoàn tác (Ctrl+Z) để khôi phục trang.");
      goToPage(idx);
      select({ kind: "obj", id });
      $(`.obj[data-id="${id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    })
  );
}

$$(".tab").forEach((tab) =>
  tab.addEventListener("click", () => {
    $$(".tab").forEach((t) => t.classList.toggle("active", t === tab));
    $("#tab-props").hidden = tab.dataset.tab !== "props";
    $("#tab-comments").hidden = tab.dataset.tab !== "comments";
  })
);
function showTab(name) { $(`.tab[data-tab="${name}"]`).click(); }

// ---------- tools ----------

function setTool(tool) {
  state.tool = tool;
  $$("#toolbar [data-tool]").forEach((b) => b.classList.toggle("active", b.dataset.tool === tool));
  $$(".layer").forEach((l) => (l.className = "layer tool-" + tool));
  $("#shape-label").textContent = tool === "shape" ? SHAPE_LABEL[state.shape] : "Hình dạng";
  if (!state.selected) renderPanel();
}

$$("#toolbar [data-tool]").forEach((b) =>
  b.addEventListener("click", (e) => {
    const tool = b.dataset.tool;
    if (tool === "image") return $("#image-input").click();
    if (tool === "sign") return openSignDialog();
    if (tool === "shape") {
      e.stopPropagation();
      const menu = $("#shape-menu");
      menu.hidden = !menu.hidden;
      $$("#shape-menu [data-shape]").forEach((m) => m.classList.toggle("on", state.tool === "shape" && m.dataset.shape === state.shape));
      return;
    }
    setTool(tool);
  })
);
$$("#shape-menu [data-shape]").forEach((m) =>
  m.addEventListener("click", () => {
    state.shape = m.dataset.shape;
    $("#shape-menu").hidden = true;
    setTool("shape");
  })
);
document.addEventListener("click", (e) => {
  if (!e.target.closest("#shape-dd")) $("#shape-menu").hidden = true;
  if (!e.target.closest("#page-menu") && !e.target.closest(".thumb .icon-btn")) $("#page-menu").hidden = true;
});

// Offset (dx, dy) in an object's upright frame -> page space (frame turned by -rot degrees).
// Mirrors frameOffset() in server.js.
function frameOffset(rot, dx, dy) {
  const t = ((rot || 0) * Math.PI) / 180;
  return [dx * Math.cos(t) + dy * Math.sin(t), -dx * Math.sin(t) + dy * Math.cos(t)];
}
const extraRot = (src) => state.order.find((e) => e.src === src)?.rotate || 0;

// Page-space point of a mouse event, undoing the page's display rotation.
function pagePoint(layer, e) {
  const inner = layer.parentElement;
  const rot = (Number(inner.dataset.rot) * Math.PI) / 180;
  const r = inner.parentElement.getBoundingClientRect();
  const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
  const ux = dx * Math.cos(rot) + dy * Math.sin(rot);
  const uy = -dx * Math.sin(rot) + dy * Math.cos(rot);
  const info = pageInfo(Number(inner.dataset.src));
  return [ux / state.zoom + info.width / 2, uy / state.zoom + info.height / 2];
}

// Press handler for mouse, touch and pen. Mouse keeps "mousedown" (its default actions, such as focus,
// behave as before); touch and pen use pointer events, since touch never sends mousedown on a drag.
// Handlers that start a drag call preventDefault, which also stops the duplicate mouse event a tap sends.
// While a drag is in progress, presses by other fingers or pens (pinch, palm) are ignored. Mouse presses
// are never blocked, so a release the page missed can't leave the mouse stuck.
let dragActive = false;
function onPress(el, fn) {
  el.addEventListener("mousedown", fn);
  el.addEventListener("pointerdown", (e) => { if (e.pointerType !== "mouse" && !dragActive) fn(e); });
}
// Follows the drag started by press event e0 until that pointer is released (or the browser cancels
// it). Events from any other pointer, such as a second finger, are ignored.
function track(e0, move, up) {
  const mine = e0.pointerId !== undefined ? (ev) => ev.pointerId === e0.pointerId : (ev) => ev.pointerType === "mouse";
  const onMove = (ev) => { if (mine(ev)) move(ev); };
  const end = (ev) => {
    if (!mine(ev)) return;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    dragActive = false;
    up(ev);
  };
  dragActive = true;
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
}
// Records one undo step for a finished drag, if it changed anything.
function commitDrag(snap) {
  state.undo.push(snap);
  if (state.undo.length > 150) state.undo.shift();
  state.redo = [];
  lastUndoKey = null;
  markDirty();
}

function addObject(o, layer, withUndo = true) {
  if (withUndo) pushUndo();
  state.objects.push(o);
  const el = renderObj(o);
  (layer || $(`.layer[data-src="${o.page}"]`))?.appendChild(el);
  select({ kind: "obj", id: o.id });
  return el;
}

function bindLayer(layer, src) {
  onPress(layer, (e) => {
    if (e.button !== 0 || e.target !== layer) return;
    const [x, y] = pagePoint(layer, e);
    const tool = state.tool;
    state.current = orderIndexOf(src);
    if (tool === "select") {
      document.activeElement?.blur?.();
      select(null);
      return;
    }
    e.preventDefault();
    if (tool === "text") {
      document.activeElement?.blur?.();
      const d = state.textDefaults;
      const rot = extraRot(src);
      const [dx, dy] = frameOffset(rot, 0, -d.size * 0.6);
      const snap = snapshot(), undoLen = state.undo.length;
      const el = addObject({ id: newId(), type: "text", page: src, x: x + dx, y: y + dy, rot, text: "", ...d }, layer, false);
      Object.assign(el, { _snap: snap, _before: "", _undoLen: undoLen });
      el.focus();
      return;
    }
    if (tool === "comment") {
      addObject({ id: newId(), type: "comment", page: src, x, y, text: "", author: state.author, created: Date.now() }, layer);
      renderComments();
      showTab("props");
      if (isNarrow()) toggleDrawer("right", true);
      setTimeout(() => $('#tab-props textarea')?.focus(), 0);
      return;
    }
    if (tool === "shape") {
      if (state.shape === "ink") return startInk(e, layer, src);
      if (state.shape === "line" || state.shape === "arrow") return startLine(e, layer, src, x, y);
      return startBox(e, layer, src, x, y);
    }
  });
}

function startBox(e, layer, src, x0, y0) {
  const kind = state.shape;
  const draft = document.createElement("div");
  draft.className = "draft" + (kind === "ellipse" ? " ellipse" : "");
  layer.appendChild(draft);
  let box = null;
  const move = (ev) => {
    const [x, y] = pagePoint(layer, ev);
    box = { x: Math.min(x0, x), y: Math.min(y0, y), w: Math.abs(x - x0), h: Math.abs(y - y0) };
    if (ev.shiftKey && kind !== "highlight" && kind !== "whiteout") box.w = box.h = Math.max(box.w, box.h);
    const z = state.zoom;
    Object.assign(draft.style, { left: box.x * z + "px", top: box.y * z + "px", width: box.w * z + "px", height: box.h * z + "px" });
  };
  const up = () => {
    draft.remove();
    if (!box || box.w < 3 || box.h < 3) return;
    const o = { id: newId(), type: kind, page: src, ...box };
    if (kind === "highlight") Object.assign(o, { color: "#ffeb3b", opacity: 0.4 });
    if (kind === "rect" || kind === "ellipse") Object.assign(o, { ...state.shapeDefaults });
    addObject(o, layer);
  };
  track(e, move, up);
}

function startLine(e, layer, src, x0, y0) {
  const o = { id: newId(), type: state.shape, page: src, x1: x0, y1: y0, x2: x0, y2: y0, ...state.shapeDefaults };
  delete o.fill;
  let el = null;
  const move = (ev) => {
    [o.x2, o.y2] = pagePoint(layer, ev);
    if (ev.shiftKey) {
      // snap to 45°
      const ang = Math.round(Math.atan2(o.y2 - y0, o.x2 - x0) / (Math.PI / 4)) * (Math.PI / 4);
      const len = Math.hypot(o.x2 - x0, o.y2 - y0);
      o.x2 = x0 + len * Math.cos(ang);
      o.y2 = y0 + len * Math.sin(ang);
    }
    const fresh = renderObj(o);
    el ? el.replaceWith(fresh) : layer.appendChild(fresh);
    el = fresh;
  };
  const up = () => {
    el?.remove();
    if (Math.hypot(o.x2 - o.x1, o.y2 - o.y1) < 3) return;
    addObject(o, layer);
  };
  track(e, move, up);
}

function startInk(e, layer, src) {
  const o = { id: newId(), type: "ink", page: src, points: [[pagePoint(layer, e)]], ...state.shapeDefaults, color: state.shapeDefaults.color, strokeWidth: Math.max(2, state.shapeDefaults.strokeWidth) };
  delete o.fill;
  let el = null;
  const move = (ev) => {
    o.points[0].push(pagePoint(layer, ev));
    const fresh = renderObj(o);
    el ? el.replaceWith(fresh) : layer.appendChild(fresh);
    el = fresh;
  };
  const up = () => {
    el?.remove();
    if (o.points[0].length < 2) return;
    addObject(o, layer);
  };
  track(e, move, up);
}

function startDrag(e, o) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  document.activeElement?.blur?.();
  const layer = e.target.closest(".layer");
  if (state.selected?.id !== o.id) select({ kind: "obj", id: o.id });
  const [sx, sy] = pagePoint(layer, e);
  const orig = JSON.parse(JSON.stringify(o));
  const snap = snapshot();
  let moved = false;
  const move = (ev) => {
    const [x, y] = pagePoint(layer, ev);
    const dx = x - sx, dy = y - sy;
    if (!moved && Math.hypot(dx, dy) * state.zoom < 2) return;
    moved = true;
    if (o.type === "ink") o.points = orig.points.map((s) => s.map(([px, py]) => [px + dx, py + dy]));
    else if (o.type === "line" || o.type === "arrow") Object.assign(o, { x1: orig.x1 + dx, y1: orig.y1 + dy, x2: orig.x2 + dx, y2: orig.y2 + dy });
    else { o.x = orig.x + dx; o.y = orig.y + dy; }
    const el = $(`.obj[data-id="${o.id}"]`);
    if (el.classList.contains("svgobj")) rerenderObj(o);
    else Object.assign(el.style, { left: o.x * state.zoom + "px", top: o.y * state.zoom + "px" });
  };
  const up = () => {
    if (moved) {
      state.undo.push(snap);
      state.redo = [];
      lastUndoKey = null;
      markDirty();
    } else if (o.type === "comment") {
      showTab("props");
    }
  };
  track(e, move, up);
}

function startEndDrag(e, o, end) {
  e.preventDefault();
  e.stopPropagation();
  const layer = e.target.closest(".layer");
  const snap = snapshot();
  let moved = false;
  const move = (ev) => {
    moved = true;
    [o["x" + end], o["y" + end]] = pagePoint(layer, ev);
    rerenderObj(o);
  };
  const up = () => { if (moved) commitDrag(snap); };
  track(e, move, up);
}

function startResize(e, o) {
  e.preventDefault();
  e.stopPropagation();
  const layer = e.target.closest(".layer");
  const snap = snapshot();
  let moved = false;
  const ratio = o.w / o.h;
  const move = (ev) => {
    moved = true;
    const [x, y] = pagePoint(layer, ev);
    // Measure in the object's own (possibly counter-rotated) frame.
    const [lx, ly] = frameOffset(-(o.rot || 0), x - o.x, y - o.y);
    o.w = Math.max(5, lx);
    o.h = o.type === "image" && o.keepRatio !== false && !ev.shiftKey ? o.w / ratio : Math.max(5, ly);
    const el = $(`.obj[data-id="${o.id}"]`);
    Object.assign(el.style, { width: o.w * state.zoom + "px", height: o.h * state.zoom + "px" });
  };
  const up = () => {
    if (moved) commitDrag(snap);
    renderPanel();
  };
  track(e, move, up);
}

// Place an image centred on the current page. Signatures pass { height } so long names stay legible.
function placeImage(src, natW, natH, { maxW = 200, height = null } = {}) {
  const entry = state.order[state.current];
  const info = pageInfo(entry.src);
  const fit = Math.min((info.width * 0.6) / natW, (info.height * 0.6) / natH);
  const scale = height ? Math.min(height / natH, fit) : Math.min(1, maxW / natW, fit);
  const w = natW * scale, h = natH * scale;
  const rot = entry.rotate;
  // Top-left of an upright w×h box centred on the page.
  const [dx, dy] = frameOffset(rot, -w / 2, -h / 2);
  addObject({ id: newId(), type: "image", page: entry.src, x: info.width / 2 + dx, y: info.height / 2 + dy, w, h, rot, src, opacity: 1, keepRatio: true });
  setTool("select");
  $(`.obj[data-id="${state.selected.id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
}

// "png" | "jpeg" | null, from the MIME type or, when the browser gives none (some Windows apps), the name.
function imageKind(file) {
  const m = /^image\/(png|jpeg)$/.exec(file.type) || (!file.type && /\.(png|jpe?g)$/i.exec(file.name));
  return m ? (m[1].toLowerCase() === "png" ? "png" : "jpeg") : null;
}
function readImage(file, cb) {
  const kind = imageKind(file);
  if (!kind) return toast("Chỉ hỗ trợ ảnh PNG hoặc JPG.", true);
  if (file.size > 10 * 1024 * 1024) return toast("Ảnh vượt quá 10 MB.", true);
  const reader = new FileReader();
  reader.onload = () => {
    // A file without a MIME type reads as data:application/octet-stream, which the export rejects.
    const src = reader.result.replace(/^data:[^;,]*/, "data:image/" + kind);
    const img = new Image();
    img.onload = () => cb(src, img);
    img.onerror = () => toast("Không đọc được ảnh.", true);
    img.src = src;
  };
  reader.readAsDataURL(file);
}
$("#image-input").addEventListener("change", (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (file) readImage(file, (src, img) => placeImage(src, img.naturalWidth, img.naturalHeight));
});

// ---------- pages: navigation, zoom, operations ----------

function goToPage(idx) {
  idx = Math.max(0, Math.min(state.order.length - 1, idx));
  state.current = idx;
  pagesEl.children[idx]?.scrollIntoView({ block: "start", behavior: "smooth" });
  updateCurrentUI();
}
function updateCurrentUI() {
  $("#page-input").value = state.current + 1;
  $$(".thumb").forEach((t, i) => t.classList.toggle("current", i === state.current));
  $$(".thumb")[state.current]?.scrollIntoView({ block: "nearest" });
  updateStatus();
}
scroller.addEventListener("scroll", () => {
  if (!state.doc) return;
  const top = scroller.getBoundingClientRect().top + scroller.clientHeight / 3;
  const wraps = [...pagesEl.children];
  let idx = wraps.findIndex((w) => w.getBoundingClientRect().bottom > top);
  if (idx < 0) idx = wraps.length - 1;
  if (idx !== state.current) {
    state.current = idx;
    updateCurrentUI();
  }
}, { passive: true });
$("#page-input").addEventListener("change", (e) => goToPage(Number(e.target.value) - 1));

function fitZoom() {
  const widest = Math.max(...state.order.map(({ src, rotate }) => {
    const i = pageInfo(src);
    return rotate % 180 ? i.height : i.width;
  }));
  return Math.max(0.25, Math.min(4, (scroller.clientWidth - 56) / widest));
}
function setZoom(mode) {
  state.zoomMode = String(mode);
  state.zoom = mode === "fit" ? fitZoom() : Number(mode);
  const sel = $("#zoom-select");
  let opt = [...sel.options].find((o) => o.value === state.zoomMode);
  if (!opt) {
    sel.querySelector("[data-custom]")?.remove();
    opt = new Option(Math.round(state.zoom * 100) + "%", state.zoomMode);
    opt.dataset.custom = "1";
    sel.add(opt, 0);
  }
  sel.value = state.zoomMode;
  if (!state.doc) return;
  const idx = state.current;
  renderPages();
  pagesEl.children[idx]?.scrollIntoView({ block: "start" });
}
$("#zoom-select").addEventListener("change", (e) => setZoom(e.target.value));
$("#zoom-in").addEventListener("click", () => setZoom(ZOOM_STEPS.find((z) => z > state.zoom + 0.001) ?? state.zoom));
$("#zoom-out").addEventListener("click", () => setZoom([...ZOOM_STEPS].reverse().find((z) => z < state.zoom - 0.001) ?? state.zoom));
let resizeT;
window.addEventListener("resize", () => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => state.doc && state.zoomMode === "fit" && setZoom("fit"), 150);
});
$("#btn-fullscreen").addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => toast("Trình duyệt không cho phép toàn màn hình.", true));
});

function pageOp(act, idx) {
  const order = state.order;
  if (act === "delete" && order.length <= 1) return toast("Tài liệu phải còn ít nhất một trang.", true);
  if ((act === "up" && idx === 0) || (act === "down" && idx === order.length - 1)) return;
  pushUndo();
  if (act === "rotate-cw" || act === "rotate-ccw") {
    order[idx] = { ...order[idx], rotate: (order[idx].rotate + (act === "rotate-cw" ? 90 : 270)) % 360 };
  } else if (act === "up" || act === "down") {
    const j = act === "up" ? idx - 1 : idx + 1;
    [order[idx], order[j]] = [order[j], order[idx]];
    state.current = j;
  } else if (act === "delete") {
    order.splice(idx, 1);
    state.selected = null;
    toast(`Đã xoá trang ${idx + 1}. Nhấn Ctrl+Z để hoàn tác.`);
  } else if (act === "blank-after") {
    const { src, rotate } = order[idx];
    const info = pageInfo(src);
    const sideways = rotate % 180 !== 0;
    state.blanks.push({ w: sideways ? info.height : info.width, h: sideways ? info.width : info.height });
    order.splice(idx + 1, 0, { src: origCount() + state.blanks.length - 1, rotate: 0 });
    state.current = idx + 1;
  }
  renderAll();
  if (act === "blank-after" || act === "up" || act === "down") goToPage(state.current);
}
function openPageMenu(btn, idx) {
  const menu = $("#page-menu");
  const r = btn.getBoundingClientRect();
  Object.assign(menu.style, { left: r.right + 6 + "px", top: Math.min(r.top, window.innerHeight - 260) + "px", position: "fixed" });
  menu.hidden = false;
  menu.dataset.idx = idx;
}
$$("#page-menu [data-act]").forEach((b) =>
  b.addEventListener("click", () => {
    $("#page-menu").hidden = true;
    pageOp(b.dataset.act, Number($("#page-menu").dataset.idx));
  })
);
$("#btn-add-page").addEventListener("click", () => pageOp("blank-after", state.current));
$("#btn-rotate").addEventListener("click", () => state.doc && pageOp("rotate-cw", state.current));

// ---------- narrow screens: side panels as drawers ----------

const isNarrow = () => window.matchMedia("(max-width: 820px)").matches;
function toggleDrawer(side, force) {
  const app = $("#app");
  const cls = side === "left" ? "show-left" : "show-right";
  const on = force ?? !app.classList.contains(cls);
  app.classList.remove("show-left", "show-right");
  app.classList.toggle(cls, on);
}
$("#toggle-left").addEventListener("click", () => toggleDrawer("left"));
$("#toggle-right").addEventListener("click", () => toggleDrawer("right"));
$("#scrim").addEventListener("click", () => toggleDrawer("left", false));
$("#thumbs").addEventListener("click", (e) => {
  if (isNarrow() && e.target.closest(".thumb") && !e.target.closest(".icon-btn")) toggleDrawer("left", false);
});

// ---------- find & replace ----------

function openModal(id) {
  $(id).hidden = false;
}
$$(".modal").forEach((m) => {
  m.addEventListener("mousedown", (e) => { if (e.target === m) m.hidden = true; });
  $$("[data-close]", m).forEach((b) => b.addEventListener("click", () => (m.hidden = true)));
});
$("#btn-find").addEventListener("click", () => {
  openModal("#find-dialog");
  $("#find-result").textContent = "";
  $("#find-text").focus();
});
function findRegex() {
  const needle = $("#find-text").value;
  if (!needle) return null;
  return new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $("#find-case").checked ? "g" : "gi");
}
function forEachMatch(re, fn) {
  let count = 0;
  for (const { src } of state.order) {
    for (const span of pageInfo(src).spans) {
      const v = spanView(span);
      const m = v.text.match(re);
      if (m) { count += m.length; fn?.({ span, text: v.text }); }
    }
  }
  for (const o of state.objects) {
    if (o.type !== "text" || orderIndexOf(o.page) < 0) continue;
    const m = o.text.match(re);
    if (m) { count += m.length; fn?.({ obj: o, text: o.text }); }
  }
  return count;
}
// Find & replace covers every page, so it waits for the text still loading in the background.
async function allSpansLoaded() {
  const doc = state.doc;
  if (doc.pages.every((p) => p.spans)) return true;
  $("#find-result").textContent = "Đang đọc chữ trên các trang…";
  try {
    await loadAllSpans(doc);
  } catch (e) {
    if (state.doc === doc) $("#find-result").textContent = e.message;
    return false;
  }
  if (state.doc === doc) return true;
  // Another file was opened meanwhile: this search no longer applies.
  $("#find-result").textContent = "";
  return false;
}
$("#find-count").addEventListener("click", async () => {
  const re = findRegex();
  if (!re) return ($("#find-result").textContent = "Nhập nội dung cần tìm.");
  if (!(await allSpansLoaded())) return;
  const n = forEachMatch(re);
  $("#find-result").textContent = n ? `Tìm thấy ${n} kết quả.` : "Không tìm thấy.";
});
$("#find-apply").addEventListener("click", async () => {
  const re = findRegex();
  if (!re) return ($("#find-result").textContent = "Nhập nội dung cần tìm.");
  if (!(await allSpansLoaded())) return;
  const repl = $("#replace-text").value;
  if (!forEachMatch(re)) return ($("#find-result").textContent = "Không tìm thấy.");
  pushUndo();
  const n = forEachMatch(re, ({ span, obj, text }) => {
    const next = text.replace(re, () => repl);
    if (span) setEdit(span, { text: next });
    else obj.text = next;
  });
  $("#find-result").textContent = `Đã thay ${n} chỗ.`;
  renderPages();
  renderPanel();
});

// ---------- signature ----------

const SIGN_FONTS = ["'Segoe Script'", "'Brush Script MT'", "'Lucida Handwriting'", "'Ink Free'", "Gabriola", "'Segoe Print'"];
const sig = { mode: "draw", ink: "#111827", font: SIGN_FONTS[0], strokes: [], uploaded: null };
const sigCanvas = $("#sign-canvas");

function openSignDialog() {
  if (!state.doc) return;
  openModal("#sign-dialog");
  sig.strokes = [];
  drawSigCanvas();
  renderSavedSigs();
  renderSignFonts();
}
$$("#sign-tabs button").forEach((b) =>
  b.addEventListener("click", () => {
    sig.mode = b.dataset.sign;
    $$("#sign-tabs button").forEach((x) => x.classList.toggle("active", x === b));
    $$(".sign-pane").forEach((p) => (p.hidden = p.dataset.pane !== sig.mode));
    if (sig.mode === "type") $("#sign-name").focus();
  })
);
function drawSigCanvas() {
  const ctx = sigCanvas.getContext("2d");
  ctx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
  ctx.lineCap = ctx.lineJoin = "round";
  for (const s of sig.strokes) {
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 4.5;
    ctx.beginPath();
    s.pts.forEach(([x, y], i) => {
      if (!i) ctx.moveTo(x, y);
      else {
        const [px, py] = s.pts[i - 1];
        ctx.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2);
      }
    });
    ctx.stroke();
  }
}
sigCanvas.addEventListener("pointerdown", (e) => {
  sigCanvas.setPointerCapture(e.pointerId);
  const pt = (ev) => {
    const r = sigCanvas.getBoundingClientRect();
    return [((ev.clientX - r.left) / r.width) * sigCanvas.width, ((ev.clientY - r.top) / r.height) * sigCanvas.height];
  };
  const stroke = { color: sig.ink, pts: [pt(e)] };
  sig.strokes.push(stroke);
  const move = (ev) => { stroke.pts.push(pt(ev)); drawSigCanvas(); };
  const up = () => {
    sigCanvas.removeEventListener("pointermove", move);
    sigCanvas.removeEventListener("pointerup", up);
  };
  sigCanvas.addEventListener("pointermove", move);
  sigCanvas.addEventListener("pointerup", up);
});
$("#sign-clear").addEventListener("click", () => { sig.strokes = []; drawSigCanvas(); });
$$("[data-ink]").forEach((b) =>
  b.addEventListener("click", () => {
    sig.ink = b.dataset.ink;
    $$("[data-ink]").forEach((x) => x.classList.toggle("on", x === b));
    renderSignFonts();
  })
);
function renderSignFonts() {
  const name = $("#sign-name").value || "Chữ ký";
  // Shrink the preview for long names instead of cutting them off.
  const px = Math.max(13, Math.min(28, 420 / Math.max(1, name.length)));
  $("#sign-fonts").innerHTML = SIGN_FONTS.map((f) =>
    `<button class="${f === sig.font ? "on" : ""}" data-font="${esc(f)}" style="font-family:${esc(f)};color:${sig.ink};font-size:${px}px">${esc(name)}</button>`).join("");
  $$("#sign-fonts button").forEach((b) => b.addEventListener("click", () => { sig.font = b.dataset.font; renderSignFonts(); }));
}
$("#sign-name").addEventListener("input", renderSignFonts);
$("#sign-file").addEventListener("change", (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  readImage(file, (src, img) => {
    // Make a near-white background transparent.
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, c.width, c.height);
    for (let i = 0; i < data.data.length; i += 4) {
      const [r, g, b] = data.data.subarray(i, i + 3);
      if (r > 230 && g > 230 && b > 230) data.data[i + 3] = 0;
    }
    ctx.putImageData(data, 0, 0);
    sig.uploaded = c;
    const prev = $("#sign-upload-preview");
    prev.src = c.toDataURL("image/png");
    prev.hidden = false;
  });
});

// Crop a canvas to its non-transparent pixels.
function trimCanvas(c) {
  const ctx = c.getContext("2d");
  const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  const pad = 6;
  const out = document.createElement("canvas");
  out.width = x1 - x0 + 1 + pad * 2;
  out.height = y1 - y0 + 1 + pad * 2;
  out.getContext("2d").drawImage(c, x0 - pad, y0 - pad, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}
function buildSignature() {
  let c;
  if (sig.mode === "draw") {
    if (!sig.strokes.length) return null;
    c = sigCanvas;
  } else if (sig.mode === "type") {
    const name = $("#sign-name").value.trim();
    if (!name) return null;
    c = document.createElement("canvas");
    c.width = 1400;
    c.height = 300;
    const ctx = c.getContext("2d");
    ctx.font = `110px ${sig.font}`;
    ctx.fillStyle = sig.ink;
    ctx.textBaseline = "middle";
    ctx.fillText(name, 20, 150, 1360);
  } else {
    c = sig.uploaded;
    if (!c) return null;
  }
  return trimCanvas(c);
}
function savedSigs() {
  try { return JSON.parse(lsGet("pdfstudio.signatures") || "[]"); } catch { return []; }
}
function renderSavedSigs() {
  const list = savedSigs();
  const box = $("#saved-sigs");
  box.innerHTML = list.map((src, i) => `<div class="saved-sig" data-i="${i}" title="Chèn chữ ký đã lưu"><img src="${src}" alt=""><button class="del" data-del title="Xoá">×</button></div>`).join("");
  $$(".saved-sig", box).forEach((el) =>
    el.addEventListener("click", (e) => {
      const i = Number(el.dataset.i);
      if (e.target.closest("[data-del]")) {
        const l = savedSigs();
        l.splice(i, 1);
        lsSet("pdfstudio.signatures", JSON.stringify(l));
        return renderSavedSigs();
      }
      const img = new Image();
      img.onload = () => { $("#sign-dialog").hidden = true; placeImage(list[i], img.naturalWidth, img.naturalHeight, { height: 40 }); };
      img.src = list[i];
    })
  );
}
$("#sign-use").addEventListener("click", () => {
  const c = buildSignature();
  if (!c) return toast(sig.mode === "draw" ? "Hãy vẽ chữ ký trước." : sig.mode === "type" ? "Hãy nhập tên." : "Hãy chọn ảnh chữ ký.", true);
  const src = c.toDataURL("image/png");
  if ($("#sign-remember").checked) {
    const list = [src, ...savedSigs().filter((s) => s !== src)].slice(0, 4);
    lsSet("pdfstudio.signatures", JSON.stringify(list));
  }
  $("#sign-dialog").hidden = true;
  placeImage(src, c.width, c.height, { height: 40 });
});

// ---------- drafts (IndexedDB) ----------

const idb = {
  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open("pdf-studio", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("drafts");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async run(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("drafts", mode);
      const req = fn(tx.objectStore("drafts"));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
    });
  },
  get: (k) => idb.run("readonly", (s) => s.get(k)),
  put: (k, v) => idb.run("readwrite", (s) => s.put(v, k)),
  del: (k) => idb.run("readwrite", (s) => s.delete(k)),
};

$("#btn-draft").addEventListener("click", async () => {
  if (!state.doc) return;
  document.activeElement?.blur?.();
  try {
    await idb.put("current", { file: state.file, name: state.doc.name, snap: fullSnapshot(), savedAt: Date.now() });
    state.status = "draft";
    state.statusAt = Date.now();
    updateStatus();
    toast("Đã lưu bản nháp trên trình duyệt này");
  } catch {
    toast("Không lưu được bản nháp (trình duyệt chặn bộ nhớ cục bộ).", true);
  }
});
async function showDraftCard() {
  try {
    const d = await idb.get("current");
    if (!d) return;
    $("#draft-card").hidden = false;
    $("#draft-info").textContent = `${d.name} · lưu lúc ${fmtTime(d.savedAt)} ${new Date(d.savedAt).toLocaleDateString("vi-VN")}`;
    $("#draft-resume").onclick = async () => {
      if (!(await openFile(new File([d.file], d.name, { type: "application/pdf" }), d.snap))) return;
      state.statusAt = d.savedAt;
      updateStatus();
    };
    $("#draft-discard").onclick = async () => {
      await idb.del("current").catch(() => {});
      $("#draft-card").hidden = true;
    };
  } catch { /* IndexedDB unavailable */ }
}

// ---------- export ----------

$("#btn-export").addEventListener("click", async () => {
  if (!state.doc) return;
  document.activeElement?.blur?.();
  const payload = {
    edits: Object.values(state.edits),
    objects: state.objects.filter((o) => (o.type !== "text" && o.type !== "comment") || o.text.trim()),
    blanks: state.blanks,
    order: state.order,
  };
  busy(true, "Đang tạo tệp PDF…");
  try {
    const post = () => fetch(`/api/doc/${state.doc.id}/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    // A dropped connection (network blip, server restart) is retried once; HTTP errors are not.
    const save = () => post().catch((e) => {
      if (!isNetworkError(e)) throw e;
      return new Promise((r) => setTimeout(r, 800)).then(post);
    });
    const docId = state.doc.id;
    let res = await save();
    if (res.status === 404) {
      await reupload(docId);
      res = await save();
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || "Không xuất được tệp.");
    }
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = state.doc.name.replace(/\.pdf$/i, "") + "-edited.pdf";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    state.status = "exported";
    state.statusAt = Date.now();
    updateStatus();
    toast("Đã xuất tệp PDF");
  } catch (e) {
    toast(errText(e), true);
  } finally {
    busy(false);
  }
});

// ---------- keyboard ----------

document.addEventListener("keydown", (e) => {
  const a = document.activeElement;
  const typing = a?.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(a?.tagName);
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (e.key === "Escape") {
    const open = $$(".modal").find((m) => !m.hidden);
    if (open) return (open.hidden = true);
    if (!typing) {
      if (state.selected) select(null);
      else setTool("select");
    }
    return;
  }
  if (!state.doc) return;
  if (mod && k === "f") { e.preventDefault(); return $("#btn-find").click(); }
  if (mod && (k === "b" || k === "i" || k === "u") && state.selected && (state.selected.kind === "span" || findObj(state.selected.id)?.type === "text")) {
    e.preventDefault();
    const prop = { b: "bold", i: "italic", u: "underline" }[k];
    const t = selectedTarget();
    return applyProp({ [prop]: !t.v[prop] }, { panel: true });
  }
  if (typing) return;
  if (mod && k === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
  else if (mod && (k === "y" || (k === "z" && e.shiftKey))) { e.preventDefault(); redo(); }
  else if ((e.key === "Delete" || e.key === "Backspace") && state.selected) { e.preventDefault(); deleteSelected(); }
  else if (!mod && k === "v") setTool("select");
  else if (!mod && k === "t") setTool("text");
  else if (e.key === "PageDown") goToPage(state.current + 1);
  else if (e.key === "PageUp") goToPage(state.current - 1);
});
$("#btn-undo").addEventListener("click", undo);
$("#btn-redo").addEventListener("click", redo);
window.addEventListener("beforeunload", (e) => {
  if (state.doc && state.status === "dirty") e.preventDefault();
});

// ---------- init ----------

$("#app").classList.add("no-doc");
fetch("/api/config").then((r) => r.json()).then((cfg) => {
  if (Array.isArray(cfg.fonts) && cfg.fonts.length) state.fonts = cfg.fonts;
  if (cfg.maxUploadMB) {
    maxUploadMB = cfg.maxUploadMB;
    $("#max-size").textContent = maxUploadMB;
  }
}).catch(() => {});
renderPanel();
renderComments();
updateStatus();
showDraftCard();
