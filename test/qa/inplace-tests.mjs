import { withSpans } from "./upload-tests.mjs";
// In-place span edits, modelled on filled-in certificates: the value sits in a form XObject, in an
// embedded Type0 font, on a dotted leader whose glyph boxes fully contain the value's boxes.
//  - shorter/longer replacements keep every dot (no blank gap where the old text was);
//  - the replacement uses the span's own embedded font, size and colour, including characters the
//    document never used when the embedded font has them;
//  - the edited text can be extracted (copy/search) and the preview equals the export.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import * as mupdf from "mupdf";

const BASE = process.env.BASE || "http://localhost:3100";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let failed = 0, passed = 0;
const check = (name, ok, info) => {
  console.log((ok ? "  PASS " : "  FAIL ") + name + (ok || info === undefined ? "" : "  " + info));
  ok ? passed++ : failed++;
};

// --- fixture
const pdf = await PDFDocument.create();
pdf.registerFontkit(fontkit);
const full = await pdf.embedFont(fs.readFileSync(path.join(root, "fonts/NotoSerif-Bold.ttf")), { subset: false });
const sub = await pdf.embedFont(fs.readFileSync(path.join(root, "fonts/NotoSerif-Bold.ttf")), { subset: true });
const helv = await pdf.embedFont(StandardFonts.Helvetica);
// Values drawn on their own pages, then stamped as form XObjects (like flattened form fields).
const vpage = pdf.addPage([300, 20]);
vpage.drawText("Lê Đức Bình", { x: 2, y: 5, size: 11, font: full });
const vpage2 = pdf.addPage([300, 20]);
vpage2.drawText("KONA", { x: 2, y: 5, size: 12, font: sub, color: rgb(0.6, 0, 0) });
const page = pdf.addPage([400, 200]);
page.drawRectangle({ x: 0, y: 0, width: 400, height: 200, color: rgb(0.85, 0.95, 0.85) }); // tinted background
page.drawText("Chu xe: " + ".".repeat(70), { x: 20, y: 150, size: 11.4, font: helv });
page.drawText("Hieu xe: " + ".".repeat(70), { x: 20, y: 110, size: 11.4, font: helv });
const [f1, f2] = await pdf.embedPages([vpage, vpage2]);
page.drawPage(f1, { x: 63, y: 151.8 - 5 }); // baseline 1.8pt above the dots, as in the real file
page.drawPage(f2, { x: 63, y: 111.8 - 5 });
pdf.removePage(0);
pdf.removePage(0);
const bytes = await pdf.save();

const fd = new FormData();
fd.append("file", new Blob([bytes], { type: "application/pdf" }), "inplace.pdf");
const up = await withSpans(await (await fetch(BASE + "/api/upload", { method: "POST", body: fd })).json(), BASE);
const spans = up.pages[0].spans;
const find = (t) => spans.find((s) => s.text === t);
const hex = (c) => "#" + c.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
const mk = (s, text) => ({
  page: 0, bbox: s.bbox, origin: s.origin, origSize: s.size, size: s.size, family: s.family, bold: s.bold,
  italic: s.italic, color: hex(s.color), text, fontName: s.fontName, keepFont: true,
});
const name = find("Lê Đức Bình"), car = find("KONA");
check("value spans found", !!name && !!car, JSON.stringify(spans.map((s) => s.text)));
if (!name || !car) process.exit(1);

const pixels = (buf) => {
  const pm = mupdf.Document.openDocument(buf, "application/pdf").loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
  return { w: pm.getWidth(), n: pm.getNumberOfComponents(), st: pm.getStride(), d: new Uint8Array(pm.getPixels()) };
};
const imgPixels = (png) => {
  const pm = new mupdf.Image(png).toPixmap();
  return { w: pm.getWidth(), n: pm.getNumberOfComponents(), st: pm.getStride(), d: new Uint8Array(pm.getPixels()) };
};
const dark = (p, x0, y0, x1, y1) => {
  let c = 0;
  for (let y = Math.floor(y0); y < y1; y++) for (let x = Math.floor(x0); x < x1; x++) if (p.d[y * p.st + x * p.n] < 110) c++;
  return c;
};
const orig = pixels(bytes);
const edits = [mk(name, "An"), mk(car, "KONA ELECTRIC Ễ")];

console.log("[A] export");
const res = await fetch(`${BASE}/api/doc/${up.id}/save`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ edits }) });
const out = new Uint8Array(await res.arrayBuffer());
check("status 200", res.status === 200, res.status);
const doc = mupdf.Document.openDocument(out, "application/pdf");
const exp = pixels(out);
// Dot rows: just above each dots baseline (page height 200), across the whole leader.
for (const [label, base] of [["owner", 200 - 150], ["car", 200 - 110]]) {
  const o = dark(orig, 60, base - 1.5, 380, base + 0.5), e = dark(exp, 60, base - 1.5, 380, base + 0.5);
  check(`${label}: every dot kept`, e >= o && o > 0, `${e}/${o}`);
}
// Old glyphs gone where the shorter value no longer reaches: no ink above the dots there.
check("old owner text removed", dark(exp, 90, name.bbox[1] + 1, name.bbox[2], 200 - 150 - 2.5) === 0, dark(exp, 90, name.bbox[1] + 1, name.bbox[2], 200 - 150 - 2.5));
// Background stays tinted (no white box) where the old text was.
const at = (p, x, y) => [0, 1, 2].map((k) => p.d[Math.round(y) * p.st + Math.round(x) * p.n + k]);
const bg = at(exp, name.bbox[2] - 3, name.bbox[1] + 2);
check("background not painted white", bg[0] < 240 && bg[1] > 230, JSON.stringify(bg));

const chars = [];
doc.loadPage(0).toStructuredText().walk({ onChar(c, o, font, size, q, color) { chars.push({ c, o, font: font.getName(), size, color }); } });
const run = (y) => chars.filter((ch) => Math.abs(ch.o[1] - y) < 0.6);
const ownerRun = run(name.origin[1]), carRun = run(car.origin[1]);
check("owner replaced, same font", ownerRun.map((c) => c.c).join("") === "An" && ownerRun.every((c) => c.font === name.fontName), JSON.stringify(ownerRun.map((c) => [c.c, c.font])));
check("owner same size", ownerRun.every((c) => Math.abs(c.size - name.size) < 0.05));
check("owner same start", Math.abs(ownerRun[0].o[0] - name.origin[0]) < 0.3, ownerRun[0]?.o);
const carText = carRun.map((c) => c.c).join("");
check("car text extracted", carText === "KONA ELECTRIC Ễ", JSON.stringify(carText));
check("car colour kept", carRun.every((c) => Math.abs(c.color[0] - 0.6) < 0.02 && c.color[1] < 0.02), JSON.stringify(carRun[0]?.color));
// Subset font: glyphs it has (K O N A) stay in it; the rest falls back to a matching serif.
check("car keeps own font where it has glyphs", carRun.filter((c) => "KONA".includes(c.c)).every((c) => c.font === car.fontName));
const glyphGap = Math.max(...carRun.slice(1).map((c, i) => c.o[0] - carRun[i].o[0]));
check("no oversized gaps between letters", glyphGap < car.size, glyphGap);

console.log("[B] full font: characters the document never used still come from it");
const r2 = await fetch(`${BASE}/api/doc/${up.id}/save`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ edits: [mk(name, "Nguyễn Thị Ẩn")] }) });
const d2 = mupdf.Document.openDocument(new Uint8Array(await r2.arrayBuffer()), "application/pdf");
const c2 = [];
d2.loadPage(0).toStructuredText().walk({ onChar(c, o, font) { if (Math.abs(o[1] - name.origin[1]) < 0.6) c2.push({ c, font: font.getName() }); } });
check("text round-trips", c2.map((c) => c.c).join("") === "Nguyễn Thị Ẩn", JSON.stringify(c2.map((c) => c.c).join("")));
check("all glyphs in the original font", c2.every((c) => c.font === name.fontName), JSON.stringify([...new Set(c2.map((c) => c.font))]));

console.log("[C] preview matches export");
const pv = await fetch(`${BASE}/api/doc/${up.id}/page/0?scale=1`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ edits }) });
const prev = imgPixels(new Uint8Array(await pv.arrayBuffer()));
let diff = 0;
for (let y = 0; y < 200; y++) for (let x = 0; x < 400; x++) {
  const a = y * prev.st + x * prev.n, b = y * exp.st + x * exp.n;
  if (Math.abs(prev.d[a] - exp.d[b]) + Math.abs(prev.d[a + 1] - exp.d[b + 1]) + Math.abs(prev.d[a + 2] - exp.d[b + 2]) > 90) diff++;
}
check("preview pixels equal export", diff < 15, `${diff} px differ`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
