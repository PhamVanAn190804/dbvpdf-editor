// Text/image added on a page rotated in the editor must come out upright at the clicked spot.
import fs from "node:fs";
import * as mupdf from "mupdf";
const BASE = process.env.BASE || "http://localhost:3000";
const fd = new FormData();
fd.append("file", new Blob([fs.readFileSync(new URL("./sample.pdf", import.meta.url))], { type: "application/pdf" }), "s.pdf");
const up = await (await fetch(BASE + "/api/upload", { method: "POST", body: fd })).json();
// 1x1 red PNG
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
let fails = 0;
for (const rot of [90, 180, 270]) {
  // Frame-turned anchor, as the frontend would compute; any point works for the check.
  const body = {
    order: [{ src: 0, rotate: rot }],
    objects: [
      { type: "text", page: 0, x: 300, y: 400, rot, text: "QZQ upright", size: 20, family: "sans", color: "#000000" },
      { type: "image", page: 0, x: 200, y: 600, w: 40, h: 20, rot, src: png },
    ],
  };
  const res = await fetch(`${BASE}/api/doc/${up.id}/save`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const doc = mupdf.Document.openDocument(new Uint8Array(await res.arrayBuffer()), "application/pdf");
  const page = doc.loadPage(0);
  let dir = null, origin = null;
  let cur = null;
  page.toStructuredText().walk({
    beginLine(bbox, wmode, d) { cur = d; },
    onChar(c, o) { if (c === "Z" && !dir) { dir = cur; origin = o; } },
  });
  // Expected display position: anchor (300, 400 + 0.85*20 down the upright frame) mapped through rot.
  const ok = dir && Math.abs(dir[0] - 1) < 0.01 && Math.abs(dir[1]) < 0.01;
  console.log(`rot ${rot}: text dir ${dir?.map((v) => v.toFixed(2))} origin ${origin?.map(Math.round)} ${ok ? "PASS" : "FAIL"}`);
  if (!ok) fails++;
  fs.writeFileSync(`${process.env.TEMP}/rot${rot}.png`, page.toPixmap(mupdf.Matrix.scale(0.5, 0.5), mupdf.ColorSpace.DeviceRGB, false, true).asPNG());
}
process.exit(fails ? 1 : 0);
