// Alignment of edited spans: "right" keeps the original right edge (an amount right before "đồng"),
// "center" keeps the centre, "left" (default) keeps the start.
import { upload, save, open } from "./lib.mjs";

let pass = 0, fail = 0;
const check = (name, ok, info = "") => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  " + info}`);
};

const up = await upload("layout.pdf");
const span = up.json.pages[0].spans.find((s) => s.text === "100");
if (!span) throw new Error("span '100' not found");
const hex = (c) => "#" + c.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
const edit = (text, align) => ({
  page: 0, bbox: span.bbox, origin: span.origin, origSize: span.size, fontName: span.fontName, text, size: span.size,
  family: span.family, bold: span.bold, italic: span.italic, color: hex(span.color), keepFont: true, align,
});

// Horizontal extent of the replacement text in the export.
async function extent(text, align) {
  const r = await save(up.json.id, { edits: [edit(text, align)] });
  const page = open(r.buf).loadPage(0);
  let x0 = Infinity, x1 = -Infinity;
  page.toStructuredText().walk({
    onChar(c, origin, font, size, quad) {
      if (!/[0-9]/.test(c) || Math.abs(origin[1] - span.origin[1]) > 0.5) return;
      x0 = Math.min(x0, quad[0], quad[6]);
      x1 = Math.max(x1, quad[2], quad[4]);
    },
  });
  return { status: r.status, x0, x1 };
}

const [L, R0] = [span.bbox[0], span.bbox[2]];
const C = (L + R0) / 2;
const left = await extent("100000", "left");
check("left: starts at the original start", left.status === 200 && Math.abs(left.x0 - L) < 1, `x0=${left.x0} want ${L}`);
const right = await extent("100000", "right");
check("right: ends at the original right edge", Math.abs(right.x1 - R0) < 1, `x1=${right.x1} want ${R0}`);
check("right: longer text grows to the left", right.x0 < L - 5, `x0=${right.x0} start ${L}`);
const rightShort = await extent("1", "right");
check("right: shorter text still ends at the right edge", Math.abs(rightShort.x1 - R0) < 1, `x1=${rightShort.x1} want ${R0}`);
const center = await extent("100000", "center");
check("center: keeps the original centre", Math.abs((center.x0 + center.x1) / 2 - C) < 1, `mid=${(center.x0 + center.x1) / 2} want ${C}`);

// Rotated text: every original glyph is removed (not only the first), and the span says it is not
// horizontal so the UI can disable alignment.
{
  const { PDFDocument, StandardFonts, degrees } = await import("pdf-lib");
  const { withSpans } = await import("./upload-tests.mjs");
  const pdf = await PDFDocument.create();
  const f = await pdf.embedFont(StandardFonts.Helvetica);
  const p = pdf.addPage([600, 400]);
  p.drawText("Rotated 600", { x: 400, y: 100, size: 14, font: f, rotate: degrees(90) });
  p.drawText("Tilted 600", { x: 200, y: 100, size: 14, font: f, rotate: degrees(30) });
  p.drawText("Plain 600", { x: 50, y: 300, size: 14, font: f });
  const p2 = pdf.addPage([600, 400]);
  p2.setRotation(degrees(90));
  p2.drawText("Landscape 600", { x: 50, y: 300, size: 14, font: f });
  const fd = new FormData();
  fd.append("file", new Blob([await pdf.save()]), "rot.pdf");
  const BASE = process.env.BASE || "http://localhost:3000";
  const doc = await withSpans(await (await fetch(BASE + "/api/upload", { method: "POST", body: fd })).json(), BASE);
  const all = doc.pages.flatMap((pg, n) => pg.spans.map((s) => ({ ...s, page: n })));
  const by = (t) => all.find((s) => s.text === t);
  check("rotated spans carry a direction", !!by("Rotated 600")?.dir && !!by("Tilted 600")?.dir && !!by("Landscape 600")?.dir);
  check("horizontal span has no direction", by("Plain 600") && !by("Plain 600").dir);
  const edits = all.map((s) => ({
    page: s.page, bbox: s.bbox, origin: s.origin, origSize: s.size, fontName: s.fontName, text: "XY", size: s.size,
    family: s.family, color: "#000000", keepFont: true, align: "right",
  }));
  const r = await save(doc.id, { edits });
  const out = open(r.buf);
  const text = [0, 1].map((i) => out.loadPage(i).toStructuredText().asText()).join("|");
  check("rotated edits remove every original glyph", r.status === 200 && !/otated|ilted|lain|andscape|600/.test(text), JSON.stringify(text));
  check("rotated edits draw the new text", (text.match(/XY/g) || []).length === 4, JSON.stringify(text));
}

console.log(`\n${pass} passed, ${fail} failed`);
