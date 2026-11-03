// End-to-end check against a running server: upload, edit spans, add objects, save, re-extract.
import fs from "node:fs";
import * as mupdf from "mupdf";
const BASE = process.env.BASE || "http://localhost:3000";
const file = process.argv[2] || new URL("./sample.pdf", import.meta.url);
const fd = new FormData();
fd.append("file", new Blob([fs.readFileSync(file)], { type: "application/pdf" }), "sample.pdf");
const up = await (await fetch(BASE + "/api/upload", { method: "POST", body: fd })).json();
if (up.error) throw new Error(up.error);
for (const [i, p] of up.pages.entries()) {
  console.log(`page ${i} ${p.width}x${p.height}`);
  for (const s of p.spans) console.log(" ", s.id, JSON.stringify(s.text), s.fontName, s.family, s.bold, s.size, s.color, s.bbox.join(","));
}
const png = await fetch(`${BASE}/api/doc/${up.id}/page/0?scale=1`);
console.log("png", png.status, png.headers.get("content-type"));
const find = (t) => up.pages.flatMap((p, i) => p.spans.map((s) => ({ ...s, page: i }))).find((s) => s.text.includes(t));
const mk = (s, text, extra = {}) => ({ page: s.page, bbox: s.bbox, origin: s.origin, text, size: s.size, family: s.family, bold: s.bold, italic: s.italic, color: "#000000", ...extra });
const edits = [
  mk(find("John Smith"), "Customer: Trần Thị Bình"),
  mk(find("Nguyễn Văn An"), "Khách hàng: Lê Hoàng Phúc", { bold: true }),
  mk(find("Left column"), "LEFT EDITED"),
  mk(find("Rotated"), "Trang xoay đã sửa"),
];
const objects = [
  { type: "text", page: 0, x: 50, y: 500, text: "Ghi chú: dòng 1\ndòng 2", size: 12, family: "serif", color: "#0000ff" },
  { type: "whiteout", page: 0, x: 340, y: 255, w: 100, h: 20 },
  { type: "highlight", page: 0, x: 45, y: 120, w: 200, h: 20 },
  { type: "ink", page: 0, points: [[[100, 400], [150, 420], [200, 400]]], color: "#ff0000", strokeWidth: 2 },
];
const res = await fetch(`${BASE}/api/doc/${up.id}/save`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ edits, objects }) });
console.log("save", res.status, res.headers.get("content-disposition"));
const out = new Uint8Array(await res.arrayBuffer());
fs.writeFileSync(new URL("./out.pdf", import.meta.url), out);
const doc = mupdf.Document.openDocument(out, "application/pdf");
for (let i = 0; i < doc.countPages(); i++) console.log(`--- out page ${i}\n` + doc.loadPage(i).toStructuredText().asText());
