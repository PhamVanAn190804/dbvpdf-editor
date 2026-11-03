import { upload, save, span, mk } from "./lib.mjs";
import * as mupdf from "mupdf";
const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 4], false); px.clear(200);
const png = Buffer.from(px.asPNG());
const jpg = Buffer.from(px.asJPEG(90));
const up = await upload("layout.pdf");
for (const [n, src] of [["png", "data:image/png;base64," + png.toString("base64")], ["jpg", "data:image/jpeg;base64," + jpg.toString("base64")]]) {
  const r = await save(up.json.id, { objects: [{ type: "image", page: 0, x: 10, y: 10, w: 40, h: 20, src }] });
  console.log(n, r.status, r.status !== 200 ? Buffer.from(r.buf).toString() : "");
}
const rot = await upload("rotated.pdf");
for (let p = 0; p < 4; p++) {
  const s = { ...rot.json.pages[p].spans[0], page: p };
  const r = await save(rot.json.id, { edits: [mk(s, "Edited")] });
  console.log("rot edit p" + p, r.status, r.status !== 200 ? Buffer.from(r.buf).toString() : "");
}
const off = await upload("offset.pdf");
for (let p = 0; p < 2; p++) {
  const s = { ...off.json.pages[p].spans[0], page: p };
  const r = await save(off.json.id, { edits: [mk(s, "Edited")] });
  console.log("off edit p" + p, r.status, r.status !== 200 ? Buffer.from(r.buf).toString() : "");
}
