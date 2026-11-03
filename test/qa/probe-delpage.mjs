import fs from "node:fs";
import zlib from "node:zlib";
import * as mupdf from "mupdf";
import { PDFDocument, PDFRawStream } from "pdf-lib";
const buf = fs.readFileSync(new URL("./out/pg-order.pdf", import.meta.url));
const hex = Buffer.from("SECRETVALUE").toString("hex").toUpperCase();
const pl = await PDFDocument.load(buf);
let hits = 0;
for (const [ref, obj] of pl.context.enumerateIndirectObjects()) {
  if (!(obj instanceof PDFRawStream)) continue;
  let d; try { d = zlib.inflateSync(obj.contents); } catch { d = Buffer.from(obj.contents); }
  const s = Buffer.from(d).toString("latin1");
  if (s.toUpperCase().includes(hex) || s.includes("SECRETVALUE")) { hits++; console.log("found in", ref.toString()); }
}
console.log("SECRETVALUE content streams in output:", hits, "| visible pages:", pl.getPageCount(), "| file size", buf.length);
// recover it the way an attacker would: mupdf, open each Page object directly
const doc = mupdf.Document.openDocument(buf, "application/pdf").asPDF();
console.log("xref length", doc.countObjects());
