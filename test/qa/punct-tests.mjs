// Edge glyphs that may sit outside the thin redaction band.
import { PDFDocument, StandardFonts } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import fs from "node:fs";
import { upload, save, open, pageText, raster, check, summary, mk, writeOut } from "./lib.mjs";
const pdf = await PDFDocument.create(); pdf.registerFontkit(fontkit);
const helv = await pdf.embedFont(StandardFonts.Helvetica);
const arial = await pdf.embedFont(fs.readFileSync("C:/Windows/Fonts/arial.ttf"), { subset: true });
const p = pdf.addPage([595, 842]);
const lines = ["...........", "__________", "-----", "''\"\"''", ",,,,,,", "Ký tên: ________", "^^^ ~~~ ***", "Ấ Ẫ Ỡ Ộ ẹ ỵ"];
lines.forEach((t, i) => p.drawText(t, { x: 50, y: 780 - i * 40, size: 20, font: /[^\x00-\x7f]/.test(t) ? arial : helv }));
fs.writeFileSync(new URL("./fixtures/punct.pdf", import.meta.url), await pdf.save());
const up = await upload("punct.pdf");
const spans = up.json.pages[0].spans;
const edits = spans.map((s) => mk({ ...s, page: 0 }, ""));
const r = await save(up.json.id, { edits });
writeOut("punct-deleted.pdf", r.buf);
const doc = open(r.buf);
const left = pageText(doc, 0).trim();
check("all edge-glyph lines fully removed (text layer)", left === "", JSON.stringify(left));
const R = raster(doc, 0, "punct-deleted.png");
lines.forEach((t, i) => {
  const s = spans[i];
  const ink = R.inkCount(s.bbox[0] - 2, s.bbox[1] - 4, s.bbox[2] + 2, s.bbox[3] + 4, ([r, g, b]) => r + g + b < 600);
  check(`line ${JSON.stringify(t)} no leftover pixels`, ink === 0, `dark px=${ink}`);
});
summary();
