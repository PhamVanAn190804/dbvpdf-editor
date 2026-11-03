// Pixel-diff vs. original: regions outside the whiteout/edit must be identical to the source render.
import fs from "node:fs";
import { upload, save, open, raster, check, summary, span, mk, writeOut } from "./lib.mjs";
const base = raster(open(fs.readFileSync(new URL("./fixtures/whiteout.pdf", import.meta.url))), 0);
const diff = (R, [x0, y0, x1, y1]) => { let n = 0, d = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const a = R.at(x, y), b = base.at(x, y); n++; if (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) > 24) d++; } return d / n; };
const whiteFrac = (R, [x0, y0, x1, y1]) => { let n = 0, w = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const a = R.at(x, y); n++; if (a[0] > 250 && a[1] > 250 && a[2] > 250) w++; } return w / n; };
const up = await upload("whiteout.pdf"); const id = up.json.id;
// image occupies (50,100)-(350,300); green box (50,460)-(350,520)
{
  console.log("[1] whiteout left-half of image (50,210,150x90)");
  const r = await save(id, { objects: [{ type: "whiteout", page: 0, x: 50, y: 210, w: 150, h: 90 }] });
  const R = raster(open(r.buf), 0, "wo-image.png");
  check("whiteout area fully white", whiteFrac(R, [52, 212, 198, 298]) > 0.99, whiteFrac(R, [52, 212, 198, 298]).toFixed(3));
  check("image right half identical to original", diff(R, [205, 105, 348, 298]) < 0.01, diff(R, [205, 105, 348, 298]).toFixed(3));
  check("image top-left (above whiteout) identical", diff(R, [52, 102, 198, 205]) < 0.01, diff(R, [52, 102, 198, 205]).toFixed(3));
}
{
  console.log("[3] edit caption over image");
  const s = span(up, "Caption");
  const r = await save(id, { edits: [mk(s, "New caption")] });
  const R = raster(open(r.buf), 0, "edit-over-image.png");
  const [x0, y0, x1, y1] = s.bbox.map(Math.round);
  check("image outside caption bbox identical", diff(R, [52, 102, 348, y0 - 2]) < 0.01 && diff(R, [52, y1 + 2, 348, 298]) < 0.01, `${diff(R, [52, 102, 348, y0 - 2]).toFixed(3)} / ${diff(R, [52, y1 + 2, 348, 298]).toFixed(3)}`);
  check("no white hole inside caption band", whiteFrac(R, [x0, y0, x1, y1]) < 0.05, whiteFrac(R, [x0, y0, x1, y1]).toFixed(3));
  check("image right of caption identical", diff(R, [x1 + 3, y0, 348, y1]) < 0.01, diff(R, [x1 + 3, y0, 348, y1]).toFixed(3));
}
{
  console.log("[4] whiteout over part of green box (55..155)");
  const s = span(up, "Green text");
  const r = await save(id, { objects: [{ type: "whiteout", page: 0, x: 55, y: s.bbox[1] - 2, w: 100, h: s.bbox[3] - s.bbox[1] + 4 }] });
  const R = raster(open(r.buf), 0, "wo-vector.png");
  check("green box outside whiteout identical", diff(R, [160, 462, 348, 518]) < 0.01, diff(R, [160, 462, 348, 518]).toFixed(3));
}
{
  console.log("[2c] 2pt whiteout strip through the middle of 'Hello World again'");
  const s = span(up, "Hello World");
  const r = await save(id, { objects: [{ type: "whiteout", page: 0, x: s.bbox[0], y: (s.bbox[1] + s.bbox[3]) / 2, w: 300, h: 2 }] });
  writeOut("wo-strip.pdf", r.buf);
  const R = raster(open(r.buf), 0, "wo-strip.png");
  // glyph ink left visible above/below the strip
  const ink = R.inkCount(s.bbox[0], s.bbox[1], s.bbox[2], s.bbox[3], ([a, b, c]) => a + b + c < 300);
  console.log(`   visible ink px left on the line: ${ink}`);
}
summary();
