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

console.log(`\n${pass} passed, ${fail} failed`);
