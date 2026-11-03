import { upload, save, open } from "./lib.mjs";
import { PDFDocument } from "pdf-lib";
const up = await upload("form.pdf");
const r = await save(up.json.id, { blanks: [{ w: 200, h: 200 }], order: [{ src: 1 }] }); // delete the form page
const pl = await PDFDocument.load(r.buf);
let fields; try { fields = pl.getForm().getFields().length; } catch (e) { fields = "ERR " + e.message; }
console.log("status", r.status, "pages", open(r.buf).countPages(), "fields after deleting form page:", fields);
