import { withSpans } from "./upload-tests.mjs";
// Preview of an edited span must remove only its glyphs: dotted leaders on the same line stay visible.
import { PDFDocument, StandardFonts } from "pdf-lib";
import * as mupdf from "mupdf";

const BASE = process.env.BASE || "http://localhost:3100";
const pdf = await PDFDocument.create();
const page = pdf.addPage([400, 200]);
const font = await pdf.embedFont(StandardFonts.Helvetica);
page.drawText("Owner:", { x: 20, y: 150, size: 12, font });
page.drawText("Nguyen", { x: 70, y: 150, size: 12, font });
page.drawText(".".repeat(60), { x: 60, y: 146, size: 12, font }); // leader under/after the name
const bytes = await pdf.save();

const fd = new FormData();
fd.append("file", new Blob([bytes], { type: "application/pdf" }), "dots.pdf");
const doc = await withSpans(await (await fetch(BASE + "/api/upload", { method: "POST", body: fd })).json(), BASE);
const span = doc.pages[0].spans.find((s) => s.text === "Nguyen");
if (!span) throw new Error("span not found: " + JSON.stringify(doc.pages[0].spans.map((s) => s.text)));

const toPixels = (pix) => ({ w: pix.getWidth(), n: pix.getNumberOfComponents(), data: pix.getPixels() });
const pixels = async (init) => {
  const buf = new Uint8Array(await (await fetch(`${BASE}/api/doc/${doc.id}/page/0?scale=1`, init)).arrayBuffer());
  return toPixels(new mupdf.Image(buf).toPixmap());
};
const dark = (p, x0, y0, x1, y1) => {
  let c = 0;
  for (let y = Math.floor(y0); y < y1; y++)
    for (let x = Math.floor(x0); x < x1; x++) if (p.data[(y * p.w + x) * p.n] < 128) c++;
  return c;
};
const orig = await pixels();
const prev = await pixels({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ edits: [{ bbox: span.bbox, origin: span.origin, size: span.size, origSize: span.size }] }),
});
const [x0, y0, x1, y1] = span.bbox;
const base = span.origin[1];
let failed = 0;
const check = (name, ok, info) => { console.log((ok ? "PASS " : "FAIL ") + name, info ?? ""); if (!ok) failed++; };
// Name glyph area above the dots (cap height region).
check("name glyphs removed", dark(prev, x0 + 1, y0 + 1, x1 - 1, base - 3) === 0, dark(orig, x0 + 1, y0 + 1, x1 - 1, base - 3));
// Dots row lies just above y=200-146 baseline.
const dotsY = 200 - 146;
// Rows below the "y" descender so only dot ink is counted.
const dotsOrig = dark(orig, 60, dotsY - 1, 380, dotsY + 1);
const dotsPrev = dark(prev, 60, dotsY - 1, 380, dotsY + 1);
check("dots kept", dotsOrig > 0 && dotsPrev === dotsOrig, `${dotsPrev}/${dotsOrig}`);
check("label kept", dark(prev, 18, y0, 60, base) === dark(orig, 18, y0, 60, base) && dark(orig, 18, y0, 60, base) > 0);

// Export: replace the name with a shorter one; the dots under the old name must survive.
const saved = await fetch(`${BASE}/api/doc/${doc.id}/save`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ edits: [{ page: 0, bbox: span.bbox, origin: span.origin, origSize: span.size, size: span.size, text: "Tran", family: "sans", color: "#000000" }] }),
});
const out = mupdf.Document.openDocument(new Uint8Array(await saved.arrayBuffer()), "application/pdf");
const exp = toPixels(out.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true));
check("export keeps dots", dark(exp, 60, dotsY - 1, 380, dotsY + 1) === dotsOrig, `${dark(exp, 60, dotsY - 1, 380, dotsY + 1)}/${dotsOrig}`);
const text = out.loadPage(0).toStructuredText().asText();
check("export replaced name", text.includes("Tran") && !text.includes("Nguyen"), JSON.stringify(text));
console.log(failed ? `${failed} failed` : "all passed");
process.exitCode = failed ? 1 : 0;
