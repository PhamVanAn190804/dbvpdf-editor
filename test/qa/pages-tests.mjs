// Batch 4 API: page order/delete/rotate, blanks, new object types, text align/underline, comments.
import fs from "node:fs";
import zlib from "node:zlib";
import { PDFDocument, StandardFonts, rgb, PDFName, PDFRawStream, PDFDict } from "pdf-lib";
import { upload, save, open, pageText, words, raster, near, check, summary, span, mk, writeOut } from "./lib.mjs";

// 3 pages with distinct markers + a SECRET on page 2, grey background so whites are visible
{
  const pdf = await PDFDocument.create();
  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  for (const [i, t] of ["PAGE-ONE", "PAGE-TWO SECRETVALUE", "PAGE-THREE"].entries()) {
    const p = pdf.addPage([400, 600]);
    p.drawRectangle({ x: 0, y: 0, width: 400, height: 600, color: rgb(0.85, 0.85, 0.85) });
    p.drawText(t, { x: 40, y: 550, size: 20, font: helv });
  }
  fs.writeFileSync(new URL("./fixtures/three.pdf", import.meta.url), await pdf.save());
}
const up = await upload("three.pdf");
const id = up.json.id;
const firstWord = (doc, i) => pageText(doc, i).trim().split(/\s+/)[0];

// A) reorder + delete + rotate
{
  console.log("[A] order [2, 0(rot90)], page 1 deleted");
  const r = await save(id, { order: [{ src: 2 }, { src: 0, rotate: 90 }] });
  writeOut("pg-order.pdf", r.buf);
  check("status 200", r.status === 200, r.status + Buffer.from(r.buf).toString().slice(0, 200));
  const doc = open(r.buf);
  check("2 pages", doc.countPages() === 2, doc.countPages());
  check("order PAGE-THREE, PAGE-ONE", firstWord(doc, 0) === "PAGE-THREE" && firstWord(doc, 1) === "PAGE-ONE", `${firstWord(doc, 0)}, ${firstWord(doc, 1)}`);
  const b = doc.loadPage(1).getBounds();
  check("rotated page is landscape 600x400", Math.round(b[2] - b[0]) === 600 && Math.round(b[3] - b[1]) === 400, b.join(","));
  // deleted page must not survive in the file (privacy)
  const raw = Buffer.from(r.buf);
  const pl = await PDFDocument.load(r.buf);
  let leafs = 0, secret = false;
  for (const [, obj] of pl.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.get(PDFName.of("Type")) === PDFName.of("Page")) leafs++;
    if (obj instanceof PDFRawStream) {
      let data = obj.contents;
      try { data = zlib.inflateSync(data); } catch {}
      const str = Buffer.from(data).toString("latin1"); if (str.includes("SECRETVALUE") || str.toUpperCase().includes(Buffer.from("SECRETVALUE").toString("hex").toUpperCase())) secret = true;
    }
  }
  check("deleted page object not left in file", leafs === 2, `Page objects in file: ${leafs}`);
  check("deleted page content not left in file", !secret && !raw.includes("SECRETVALUE"), "content stream with SECRETVALUE still present");
}

// B) blank page appended + inserted in the middle, object on blank page
{
  console.log("[B] blank page inserted after page 0, with text + rect on it");
  const r = await save(id, {
    blanks: [{ w: 300, h: 300 }],
    order: [{ src: 0 }, { src: 3 }, { src: 1 }, { src: 2 }],
    objects: [
      { type: "text", page: 3, x: 20, y: 20, text: "On blank", size: 14, color: "#000000" },
      { type: "rect", page: 3, x: 100, y: 100, w: 100, h: 50, color: "#ff0000", fill: "#00ff00", strokeWidth: 2 },
    ],
  });
  writeOut("pg-blank.pdf", r.buf);
  const doc = open(r.buf);
  check("4 pages", doc.countPages() === 4, doc.countPages());
  const b = doc.loadPage(1).getBounds();
  check("blank page is 300x300 at position 2", Math.round(b[2]) === 300 && Math.round(b[3]) === 300, b.join(","));
  check("text on blank page", pageText(doc, 1).includes("On blank"), JSON.stringify(pageText(doc, 1)));
  const R = raster(doc, 1, "pg-blank.png");
  check("rect fill green at (150,125)", near(R.at(150, 125), [0, 255, 0], 30), JSON.stringify(R.at(150, 125)));
  check("rect stroke red at left edge", near(R.at(100, 125), [255, 0, 0], 60), JSON.stringify(R.at(100, 125)));
  check("pages 3/4 are original 2/3", firstWord(doc, 2) === "PAGE-TWO" && firstWord(doc, 3) === "PAGE-THREE");
}

// C) edits/objects on a page that is also rotated by `order` land correctly
{
  console.log("[C] whiteout at (20,20) on page 0 + order rotate 90 -> lands at rotated spot");
  const r = await save(id, {
    objects: [{ type: "rect", page: 0, x: 20, y: 20, w: 60, h: 30, color: "#0000ff", fill: "#0000ff", strokeWidth: 1 }],
    order: [{ src: 0, rotate: 90 }],
  });
  const doc = open(r.buf);
  const R = raster(doc, 0, "pg-rot-obj.png");
  // unrotated page 400x600: rect (20..80, 20..50). Rotate 90 cw -> new (x', y') = (H - y, x) => x' 550..580, y' 20..80
  check("blue rect at rotated position", near(R.avg(555, 25, 575, 75), [0, 0, 255], 40), JSON.stringify(R.avg(555, 25, 575, 75)));
}

// D) shapes: ellipse, line, arrow, opacity; text align/underline; comment
{
  console.log("[D] new objects");
  const r = await save(id, {
    order: [{ src: 0 }],
    objects: [
      { type: "ellipse", page: 0, x: 50, y: 100, w: 100, h: 60, color: "#ff0000", fill: "#ffff00", strokeWidth: 2 },
      { type: "line", page: 0, x1: 50, y1: 200, x2: 350, y2: 200, color: "#0000ff", strokeWidth: 4 },
      { type: "arrow", page: 0, x1: 50, y1: 250, x2: 350, y2: 250, color: "#000000", strokeWidth: 3 },
      { type: "rect", page: 0, x: 200, y: 100, w: 100, h: 60, color: "#000000", fill: "#000000", strokeWidth: 1, opacity: 0.5 },
      { type: "text", page: 0, x: 50, y: 300, w: 300, text: "Centered\nA much longer second line", size: 20, align: "center", underline: true, color: "#000000" },
      { type: "text", page: 0, x: 50, y: 360, w: 300, text: "Right\nA much longer second line", size: 20, align: "right", color: "#000000" },
      { type: "comment", page: 0, x: 300, y: 400, text: "Ghi chú: kiểm tra lại", author: "QA" },
    ],
  });
  writeOut("pg-objects.pdf", r.buf);
  check("status 200", r.status === 200, r.status + Buffer.from(r.buf).toString().slice(0, 200));
  const doc = open(r.buf);
  const R = raster(doc, 0, "pg-objects.png");
  check("ellipse fill yellow at centre", near(R.at(100, 130), [255, 255, 0], 30), JSON.stringify(R.at(100, 130)));
  check("ellipse corner not filled (it is an ellipse)", near(R.at(53, 103), [217, 217, 217], 15), JSON.stringify(R.at(53, 103)));
  check("line blue along y=200", near(R.avg(100, 199, 300, 201), [0, 0, 255], 40), JSON.stringify(R.avg(100, 199, 300, 201)));
  const arrowHead = R.inkCount(330, 238, 352, 262, ([a, b, c]) => a + b + c < 150);
  const arrowTail = R.inkCount(48, 238, 70, 262, ([a, b, c]) => a + b + c < 150);
  check("arrow has a head at the x2 end only", arrowHead > arrowTail * 2, `head px=${arrowHead} tail px=${arrowTail}`);
  check("50% black over grey ~ 108", near(R.at(250, 130), [108, 108, 108], 15), JSON.stringify(R.at(250, 130)));
  const ws = words(doc, 0);
  const c = ws.find((w) => w.text === "Centered"), rt = ws.find((w) => w.text === "Right");
  const longs = ws.filter((w) => w.text === "A"); const l1 = ws.filter((w) => w.text === "line");
  const box1 = [longs[0].x0, l1[0].x1], box2 = [longs[1].x0, l1[1].x1];
  check("centered line centred over the longer line", c && Math.abs((c.x0 + c.x1) / 2 - (box1[0] + box1[1]) / 2) < 3, c && `mid=${((c.x0 + c.x1) / 2).toFixed(1)} vs ${((box1[0] + box1[1]) / 2).toFixed(1)}`);
  check("right line ends where the longer line ends", rt && Math.abs(rt.x1 - box2[1]) < 3, rt && `x1=${rt.x1.toFixed(1)} vs ${box2[1].toFixed(1)}`);
  const ul = c && R.inkCount(c.x0, c.origin[1] + 1, c.x1, c.origin[1] + 5, ([a, b, cc]) => a + b + cc < 150);
  check("underline under centred text", ul > (c ? (c.x1 - c.x0) * 0.8 : 1), `ul px=${ul}`);
  const annots = doc.loadPage(0).getAnnotations();
  const note = annots.find((a) => a.getType() === "Text");
  check("comment exported as Text annotation", !!note, annots.map((a) => a.getType()).join(","));
  if (note) {
    check("comment contents", note.getContents() === "Ghi chú: kiểm tra lại", JSON.stringify(note.getContents()));
    check("comment author", note.getAuthor() === "QA", note.getAuthor());
    const rr = note.getRect();
    check("comment at (300,400)", Math.abs(rr[0] - 300) < 2 && Math.abs(rr[1] - 400) < 2, rr.join(","));
  }
}

// E) comment on a page rotated by order, and on a /Rotate 90 source page
{
  console.log("[E] comment on rotated pages");
  const rot = await upload("rotated.pdf");
  const r = await save(rot.json.id, { objects: [{ type: "comment", page: 1, x: 100, y: 50, text: "note p1" }] });
  const doc = open(r.buf);
  const note = doc.loadPage(1).getAnnotations().find((a) => a.getType() === "Text");
  const rr = note?.getRect();
  check("comment on /Rotate 90 page at page-space (100,50)", rr && Math.abs(rr[0] - 100) < 3 && Math.abs(rr[1] - 50) < 3, rr?.join(","));
}

// F) invalid order handling
{
  console.log("[F] order edge cases");
  let r = await save(id, { order: [] });
  check("empty order -> 400", r.status === 400, r.status);
  r = await save(id, { order: [{ src: 0 }, { src: 0 }, { src: 99 }] });
  check("duplicates/out-of-range ignored -> 1 page", r.status === 200 && open(r.buf).countPages() === 1, r.status);
  r = await save(id, { order: [{ src: 1, rotate: 45 }] });
  check("rotate 45 -> treated as 0", r.status === 200 && open(r.buf).loadPage(0).getBounds()[2] === 400, r.status);
  r = await save(id, { blanks: Array.from({ length: 501 }, () => ({ w: 100, h: 100 })) });
  check("501 blanks capped", r.status === 200 && open(r.buf).countPages() <= 503, r.status);
}
summary();
