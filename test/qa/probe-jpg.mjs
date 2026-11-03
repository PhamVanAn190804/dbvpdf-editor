import { upload, save } from "./lib.mjs";
import * as mupdf from "mupdf";
import fs from "node:fs";
const up = await upload("layout.pdf");
const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 4], false); px.clear(200);
const small = Buffer.from(px.asJPEG(90));
const pad = (n) => Buffer.concat([small.subarray(0, 2), Buffer.from([0xff, 0xfe, ((n + 2) >> 8) & 255, (n + 2) & 255]), Buffer.alloc(n, 0x20), small.subarray(2)]);
// a real-ish photo: 600x400 noise
const big = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 600, 400], false);
const p = big.getPixels(); for (let i = 0; i < p.length; i++) p[i] = (i * 2654435761) >>> 24;
const photo = Buffer.from(big.asJPEG(85));
for (const [label, buf] of [["4x4 518B", small], ["pad 6KB", pad(6000)], ["pad 30KB", pad(30000)], ["pad 60KB", pad(60000)], [`photo ${photo.length}B`, photo]]) {
  const r = await save(up.json.id, { objects: [{ type: "image", page: 0, x: 10, y: 10, w: 40, h: 20, src: "data:image/jpeg;base64," + buf.toString("base64") }] });
  console.log(label.padEnd(16), r.status, r.status !== 200 ? Buffer.from(r.buf).toString() : "");
}
fs.writeFileSync(new URL("./fixtures/photo.jpg", import.meta.url), photo);
