import fs from "node:fs";
import * as mupdf from "mupdf";
const src = fs.readFileSync(new URL("./fixtures/layout.pdf", import.meta.url));
const tryRect = (label, rect) => {
  const doc = mupdf.Document.openDocument(src, "application/pdf");
  const page = doc.loadPage(0);
  page.createAnnotation("Redact").setRect(rect);
  page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
  const t = page.toStructuredText().asText().split("\n").filter(l => /^Line/.test(l));
  console.log(label.padEnd(36), JSON.stringify(rect.map(v=>+v.toFixed(1))), "->", JSON.stringify(t));
};
// BRAVO span bbox 50,81.1,156.7,97.59 ; baseline y = 842-748 = 94, size 12
tryRect("server rect (bbox inset 0.3)", [50.3, 81.4, 156.4, 97.29]);
tryRect("band baseline-0.6s..baseline-0.2s", [50, 94 - 7.2, 156.7, 94 - 2.4]);
tryRect("band baseline-0.7s..baseline", [50, 94 - 8.4, 156.7, 94]);
tryRect("1pt tall line at x-height mid", [50, 90, 156.7, 91]);
