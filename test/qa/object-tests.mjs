// Object placement tests on rotated (0/90/180/270) and offset MediaBox/CropBox pages.
import zlib from "node:zlib";
import * as mupdf from "mupdf";
import { upload, save, open, words, raster, near, check, summary, span, mk, writeOut } from "./lib.mjs";

// 40x20 PNG: left half blue, right half red (orientation check)
function makePng(W = 40, H = 20) {
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 3 + 1)] = 0;
    for (let x = 0; x < W; x++) {
      const o = y * (W * 3 + 1) + 1 + x * 3;
      if (x < W / 2) { raw[o] = 0; raw[o + 1] = 0; raw[o + 2] = 255; } else { raw[o] = 255; raw[o + 1] = 0; raw[o + 2] = 0; }
    }
  }
  const crc = (b) => { let c = ~0; for (const v of b) { c ^= v; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; } return ~c >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const png = makePng();
const jpgSmall = Buffer.from(new mupdf.Image(png).toPixmap().asJPEG(95));
// pad with a COM segment so the decoded Buffer is >4KB and not pooled (works around the small-JPEG bug)
const com = Buffer.alloc(30000, 0x20); const comHdr = Buffer.from([0xff, 0xfe, (30002 >> 8) & 255, 30002 & 255]);
const jpg = Buffer.concat([jpgSmall.subarray(0, 2), comHdr, com, jpgSmall.subarray(2)]);
const pngURL = "data:image/png;base64," + png.toString("base64");
const jpgURL = "data:image/jpeg;base64," + jpg.toString("base64");

const BLUE = [0, 0, 255], RED = [255, 0, 0], WHITE = [255, 255, 255], GREY = [217, 217, 217];

async function runFile(file, label) {
  const up = await upload(file);
  const objects = [], edits = [];
  up.json.pages.forEach((pg, p) => {
    console.log(`  ${label} page ${p}: ${pg.width}x${pg.height} spans=${pg.spans.map((s) => s.text).join("|")}`);
    objects.push(
      { type: "whiteout", page: p, x: 20, y: 20, w: 60, h: 30 },
      { type: "highlight", page: p, x: 100, y: 20, w: 60, h: 30, color: "#00ff00" },
      { type: "rect", page: p, x: 180, y: 20, w: 60, h: 30, color: "#ff0000", strokeWidth: 3 },
      { type: "image", page: p, x: 20, y: 80, w: 80, h: 40, src: pngURL },
      { type: "image", page: p, x: 120, y: 80, w: 80, h: 40, src: jpgURL },
      { type: "ink", page: p, points: [[[20, 150], [200, 150]]], color: "#0000ff", strokeWidth: 4 },
      { type: "text", page: p, x: 20, y: 180, text: "Obj line one\nObj line two", size: 14, family: "sans", color: "#000000" },
    );
    if (pg.spans[0]) edits.push(mk({ ...pg.spans[0], page: p }, "Edited " + pg.spans[0].text));
  });
  const r = await save(up.json.id, { edits, objects });
  writeOut(`obj-${label}.pdf`, r.buf);
  check(`${label}: save 200`, r.status === 200, r.status + " " + (r.status !== 200 ? Buffer.from(r.buf).toString() : ""));
  if (r.status !== 200) return;
  const doc = open(r.buf);
  up.json.pages.forEach((pg, p) => {
    const R = raster(doc, p, `obj-${label}-p${p}.png`);
    const tag = `${label} p${p}`;
    check(`${tag} output page size matches`, Math.abs(R.W - pg.width) <= 1 && Math.abs(R.H - pg.height) <= 1, `${R.W}x${R.H} vs ${pg.width}x${pg.height}`);
    check(`${tag} whiteout at (20,20,60,30)`, near(R.avg(25, 25, 75, 45), WHITE, 10), JSON.stringify(R.avg(25, 25, 75, 45)));
    const hl = R.avg(105, 25, 155, 45);
    check(`${tag} highlight greenish at (100,20)`, hl && hl[1] > hl[0] + 40 && hl[1] > hl[2] + 40, JSON.stringify(hl));
    check(`${tag} rect border at left edge x=180`, near(R.avg(179, 30, 182, 40), RED, 60), JSON.stringify(R.avg(179, 30, 182, 40)));
    check(`${tag} rect interior untouched`, !near(R.avg(195, 30, 225, 40), RED, 60), JSON.stringify(R.avg(195, 30, 225, 40)));
    // image: left half blue, right half red in the displayed (page) orientation
    for (const [nm, x0] of [["png", 20], ["jpg", 120]]) {
      const L = R.avg(x0 + 5, 85, x0 + 35, 115), Rt = R.avg(x0 + 45, 85, x0 + 75, 115);
      check(`${tag} ${nm} image left half blue`, near(L, BLUE, 60), JSON.stringify(L));
      check(`${tag} ${nm} image right half red`, near(Rt, RED, 60), JSON.stringify(Rt));
    }
    check(`${tag} ink along y=150`, near(R.avg(40, 149, 180, 151), BLUE, 80), JSON.stringify(R.avg(40, 149, 180, 151)));
    const ws = words(doc, p);
    const obj1 = ws.find((w) => w.text === "Obj" && w.origin[1] < 200);
    const obj2 = ws.find((w) => w.text === "Obj" && w.origin[1] >= 200);
    check(`${tag} text obj line 1 near (20, ~192)`, obj1 && Math.abs(obj1.origin[0] - 20) < 1.5 && Math.abs(obj1.origin[1] - (180 + 14 * 0.85)) < 1.5, obj1 && `origin=${obj1.origin.map((v) => v.toFixed(1))}`);
    check(`${tag} text obj upright (wider than tall)`, obj1 && obj1.x1 - obj1.x0 > obj1.y1 - obj1.y0, obj1 && `${(obj1.x1 - obj1.x0).toFixed(1)}x${(obj1.y1 - obj1.y0).toFixed(1)}`);
    check(`${tag} text obj line 2 below line 1`, obj1 && obj2 && Math.abs(obj2.origin[1] - obj1.origin[1] - 14 * 1.2) < 1.5, obj2 && `origin2=${obj2.origin.map((v) => v.toFixed(1))}`);
    if (pg.spans[0]) {
      const s = pg.spans[0];
      const e = ws.find((w) => w.text === "Edited");
      check(`${tag} edited span at original origin`, e && Math.abs(e.origin[0] - s.origin[0]) < 1.5 && Math.abs(e.origin[1] - s.origin[1]) < 1.5, e ? `${e.origin.map((v) => v.toFixed(1))} vs ${s.origin.map((v) => v.toFixed(1))}` : "not found");
      check(`${tag} edited span upright`, e && e.x1 - e.x0 > e.y1 - e.y0, e && `${(e.x1 - e.x0).toFixed(1)}x${(e.y1 - e.y0).toFixed(1)}`);
      check(`${tag} original text removed`, !ws.some((w) => w.text === s.text.split(" ")[0]) || ws.filter((w) => w.text === s.text.split(" ")[0]).length === 1, "");
    }
  });
}

console.log("[rotated.pdf]");
await runFile("rotated.pdf", "rot");
console.log("\n[offset.pdf]");
await runFile("offset.pdf", "off");
summary();
