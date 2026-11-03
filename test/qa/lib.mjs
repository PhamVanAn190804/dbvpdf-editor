import fs from "node:fs";
import * as mupdf from "mupdf";
import { upload } from "./upload-tests.mjs";
export const BASE = process.env.BASE || "http://localhost:3000";
export const OUTDIR = new URL("./out/", import.meta.url);
fs.mkdirSync(OUTDIR, { recursive: true });
export { upload };

export async function save(id, body, raw = false) {
  const res = await fetch(`${BASE}/api/doc/${id}/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw ? body : JSON.stringify(body),
  });
  const buf = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, ct: res.headers.get("content-type"), buf };
}

export function open(buf) {
  return mupdf.Document.openDocument(buf, "application/pdf");
}

export function pageText(doc, i) {
  return doc.loadPage(i).toStructuredText().asText();
}

// words with their bbox in page space
export function words(doc, i) {
  const out = [];
  let cur = null;
  doc.loadPage(i).toStructuredText().walk({
    onChar(c, origin, font, size, quad, color) {
      const xs = [quad[0], quad[2], quad[4], quad[6]], ys = [quad[1], quad[3], quad[5], quad[7]];
      if (c === " ") { cur = null; return; }
      if (!cur) { cur = { text: "", x0: 1e9, y0: 1e9, x1: -1e9, y1: -1e9, origin, size, font: font.getName(), color }; out.push(cur); }
      cur.text += c;
      cur.x0 = Math.min(cur.x0, ...xs); cur.y0 = Math.min(cur.y0, ...ys);
      cur.x1 = Math.max(cur.x1, ...xs); cur.y1 = Math.max(cur.y1, ...ys);
    },
    endLine() { cur = null; },
  });
  return out;
}

// Render page at scale 1 (1px == 1pt in page space) and return a sampler.
export function raster(doc, i, name) {
  const page = doc.loadPage(i);
  const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
  if (name) fs.writeFileSync(new URL(name, OUTDIR), pix.asPNG());
  const W = pix.getWidth(), H = pix.getHeight(), stride = pix.getStride(), n = pix.getNumberOfComponents();
  const px = new Uint8Array(pix.getPixels()); // copy: WASM heap view may be reused
  const at = (x, y) => {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= W || y >= H) return null;
    const o = y * stride + x * n;
    return [px[o], px[o + 1], px[o + 2]];
  };
  // average colour of a box
  const avg = (x0, y0, x1, y1) => {
    let r = 0, g = 0, b = 0, c = 0;
    for (let y = Math.ceil(y0); y < y1; y++) for (let x = Math.ceil(x0); x < x1; x++) {
      const p = at(x, y); if (!p) continue; r += p[0]; g += p[1]; b += p[2]; c++;
    }
    return c ? [r / c, g / c, b / c].map(Math.round) : null;
  };
  // count "ink" pixels (dark-ish compared to bg) in a box
  const inkCount = (x0, y0, x1, y1, pred) => {
    let c = 0;
    for (let y = Math.ceil(y0); y < y1; y++) for (let x = Math.ceil(x0); x < x1; x++) {
      const p = at(x, y); if (p && pred(p)) c++;
    }
    return c;
  };
  return { W, H, at, avg, inkCount };
}

export const near = (a, b, tol = 30) => a && b && a.every((v, i) => Math.abs(v - b[i]) <= tol);

let failures = 0, passes = 0;
export function check(name, ok, detail = "") {
  if (ok) { passes++; console.log(`  PASS ${name}`); }
  else { failures++; console.log(`  FAIL ${name} ${detail}`); }
}
export function summary() { console.log(`\n${passes} passed, ${failures} failed`); }

export function span(up, needle) {
  for (const [i, p] of up.json.pages.entries()) for (const s of p.spans) if (s.text.includes(needle)) return { ...s, page: i };
  throw new Error("span not found: " + needle);
}
export const mk = (s, text, extra = {}) => ({
  page: s.page, bbox: s.bbox, origin: s.origin, text, size: s.size, family: s.family, bold: s.bold, italic: s.italic,
  color: "#" + s.color.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join(""), ...extra,
});
export function writeOut(name, buf) { fs.writeFileSync(new URL(name, OUTDIR), buf); }
