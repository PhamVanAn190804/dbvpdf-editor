import { upload, save } from "./lib.mjs";
import { PDFDocument } from "pdf-lib";
import * as mupdf from "mupdf";
const up = await upload("form.pdf");
for (const [label, body] of [["no order", {}], ["identity order", { order: [{ src: 0 }] }], ["rotate only", { order: [{ src: 0, rotate: 90 }] }], ["blank + reorder", { blanks: [{ w: 200, h: 200 }], order: [{ src: 1 }, { src: 0 }] }], ["blank appended (identity)", { blanks: [{ w: 200, h: 200 }] }]]) {
  const r = await save(up.json.id, body);
  const pl = await PDFDocument.load(r.buf);
  const af = pl.catalog.lookup(pl.catalog.context.obj("AcroForm") && (await import("pdf-lib")).PDFName.of("AcroForm"));
  const m = mupdf.Document.openDocument(r.buf, "application/pdf").asPDF();
  const acro = m.getTrailer().get("Root").get("AcroForm");
  console.log(label.padEnd(26), "pdf-lib fields:", pl.getForm().getFields().length, "| mupdf AcroForm.Fields:", acro.isNull() ? "NO AcroForm" : acro.get("Fields").length);
}
