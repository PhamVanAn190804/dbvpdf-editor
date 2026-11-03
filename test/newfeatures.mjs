// Checks blank pages, page order/rotation/deletion, new shapes, underline/align, comments.
import fs from "node:fs";
import * as mupdf from "mupdf";
const BASE = process.env.BASE || "http://localhost:3000";
const fd = new FormData();
fd.append("file", new Blob([fs.readFileSync(new URL("./sample.pdf", import.meta.url))], { type: "application/pdf" }), "sample.pdf");
const up = await (await fetch(BASE + "/api/upload", { method: "POST", body: fd })).json();
const fonts = await (await fetch(BASE + "/api/fonts")).json();
console.log("fonts", fonts.map((f) => f.id).join(","));
const body = {
  blanks: [{ w: 595, h: 842 }],
  // original pages: 0,1 ; blank: 2. New order: blank, page0 rotated 90; page1 deleted
  order: [{ src: 2, rotate: 0 }, { src: 0, rotate: 90 }],
  edits: [],
  objects: [
    { type: "text", page: 2, x: 50, y: 50, text: "Trang trắng mới\ncăn giữa", size: 20, family: "georgia", underline: true, align: "center", color: "#ff0000" },
    { type: "ellipse", page: 2, x: 100, y: 200, w: 200, h: 100, color: "#0000ff", fill: "#ccddff", strokeWidth: 2 },
    { type: "arrow", page: 2, x1: 100, y1: 400, x2: 300, y2: 450, color: "#00aa00", strokeWidth: 3 },
    { type: "line", page: 2, x1: 100, y1: 500, x2: 400, y2: 500, color: "#000000" },
    { type: "rect", page: 2, x: 320, y: 200, w: 100, h: 80, color: "#e11d48", fill: "#fde68a" },
    { type: "comment", page: 0, x: 400, y: 60, text: "Kiểm tra lại số hoá đơn", author: "AN" },
  ],
};
const res = await fetch(`${BASE}/api/doc/${up.id}/save`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
console.log("save", res.status);
if (!res.ok) { console.log(await res.text()); process.exit(1); }
const out = new Uint8Array(await res.arrayBuffer());
fs.writeFileSync(new URL("./out-new.pdf", import.meta.url), out);
const doc = mupdf.Document.openDocument(out, "application/pdf");
console.log("pages", doc.countPages());
for (let i = 0; i < doc.countPages(); i++) {
  const p = doc.loadPage(i);
  console.log(`p${i} bounds`, p.getBounds().map(Math.round).join(","), "annots", p.getAnnotations().map((a) => a.getType() + ":" + a.getContents()).join("|"));
  console.log(p.toStructuredText().asText().trim().replace(/\n+/g, " / "));
  fs.writeFileSync(`${process.env.TEMP}/new${i}.png`, p.toPixmap(mupdf.Matrix.scale(0.8, 0.8), mupdf.ColorSpace.DeviceRGB, false, true).asPNG());
}
