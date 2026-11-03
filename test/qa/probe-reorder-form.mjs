// reorder must keep form fields, comments and edits on the surviving pages
import { upload, save, open, pageText, span, mk, check, summary } from "./lib.mjs";
import { PDFDocument } from "pdf-lib";
const up = await upload("form.pdf");
const s = span(up, "Form label");
const r = await save(up.json.id, { blanks: [{ w: 200, h: 200 }], order: [{ src: 1 }, { src: 0, rotate: 180 }],
  edits: [mk(s, "Nhãn đã sửa")], objects: [{ type: "comment", page: 0, x: 50, y: 50, text: "c1" }] });
check("status 200", r.status === 200, r.status);
const doc = open(r.buf);
check("2 pages, form page second", doc.countPages() === 2 && pageText(doc, 1).includes("Nhãn đã sửa"));
const p = doc.loadPage(1);
check("widget survives reorder", (p.getWidgets?.() || []).length === 1, (p.getWidgets?.() || []).length);
check("comment survives reorder", p.getAnnotations().some((a) => a.getType() === "Text"));
const pl = await PDFDocument.load(r.buf);
check("AcroForm field still resolvable", pl.getForm().getFields().length === 1, pl.getForm().getFields().length);
check("form page rotated 180", pl.getPage(1).getRotation().angle === 180, pl.getPage(1).getRotation().angle);
summary();
