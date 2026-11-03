import fs from "node:fs";
import * as mupdf from "mupdf";
import { PDFDocument } from "pdf-lib";
const src = fs.readFileSync(new URL("./fixtures/enc-owner-only.pdf", import.meta.url));
for (const opts of ["compress", "compress,decrypt"]) {
  const doc = mupdf.Document.openDocument(src, "application/pdf");
  const buf = doc.saveToBuffer(opts).asUint8Array();
  const hasEncrypt = Buffer.from(buf).includes("/Encrypt");
  const pdf = await PDFDocument.load(buf, { ignoreEncryption: true });
  const out = await pdf.save();
  let ok;
  try { const d = mupdf.Document.openDocument(out, "application/pdf"); ok = d.loadPage(0).toStructuredText().asText().includes("BRAVO"); } catch (e) { ok = "ERR " + e.message; }
  console.log(opts.padEnd(18), "mupdf-out has /Encrypt:", hasEncrypt, " final readable:", ok);
}
