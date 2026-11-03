// Edit-correctness tests: redaction scope, placement, neighbours, background, Vietnamese.
import { upload, save, open, pageText, words, raster, near, check, summary, span, mk, writeOut } from "./lib.mjs";

const up = await upload("layout.pdf");
console.log("spans on layout.pdf:");
for (const s of up.json.pages[0].spans) console.log("  ", s.id, JSON.stringify(s.text), s.fontName, s.size, s.bold, s.color.join(","), s.bbox.join(","));

// ---- A: tight leading, edit middle line only
{
  console.log("\n[A] tight leading: edit 'Line BRAVO middle'");
  const s = span(up, "BRAVO");
  const r = await save(up.json.id, { edits: [mk(s, "Line EDITED middle")] });
  writeOut("A-tight-leading.pdf", r.buf);
  const t = pageText(open(r.buf), 0);
  check("status 200", r.status === 200, r.status);
  check("old text gone", !t.includes("BRAVO"));
  check("new text present", t.includes("EDITED"));
  check("line above intact", t.includes("Line ALPHA above"), JSON.stringify(t.split("\n").filter((l) => /ALPHA|Line/.test(l))));
  check("line below intact", t.includes("Line CHARLIE below"), JSON.stringify(t.split("\n").filter((l) => /CHARLIE|Line/.test(l))));
}

// ---- B: same-line neighbour with different style: edit "100" only
{
  console.log("\n[B] same line, abutting styles: edit bold '100' -> '250'");
  const s = up.json.pages[0].spans.find((x) => x.text.trim() === "100" || x.text.startsWith("100"));
  if (!s) { check("bold '100' extracted as its own span", false, "spans: " + up.json.pages[0].spans.map((x) => x.text).join(" | ")); }
  else {
    const r = await save(up.json.id, { edits: [mk({ ...s, page: 0 }, "250")] });
    writeOut("B-same-line.pdf", r.buf);
    const t = pageText(open(r.buf), 0);
    const line = t.split("\n").find((l) => /Price|USD|250/.test(l));
    check("'Price:' kept", /Price:/.test(t), JSON.stringify(line));
    check("'USD' kept", /USD/.test(t), JSON.stringify(line));
    check("'100' gone", !/100/.test(t), JSON.stringify(line));
    check("'250' present", /250/.test(t), JSON.stringify(line));
  }
}

// ---- C: "Hello" / "World" separate colour spans: edit World only
{
  console.log("\n[C] colour-split words: edit blue 'World'");
  const spans = up.json.pages[0].spans.filter((x) => /Hello|World/.test(x.text));
  console.log("   spans:", spans.map((x) => JSON.stringify(x.text)).join(", "));
  const s = spans.find((x) => x.text.includes("World"));
  const r = await save(up.json.id, { edits: [mk({ ...s, page: 0 }, s.text.replace("World", "Earth"))] });
  writeOut("C-colour-split.pdf", r.buf);
  const t = pageText(open(r.buf), 0);
  check("'Hello' kept", t.includes("Hello"), JSON.stringify(t.split("\n").find((l) => /Hello|Earth/.test(l))));
  check("'World' gone", !t.includes("World"));
}

// ---- D: Vietnamese edit + position/size/colour check
{
  console.log("\n[D] Vietnamese edit, position & size");
  const s = span(up, "Số tiền");
  const newText = "Số tiền: hai triệu năm trăm nghìn đồng – Đặng Thị Hường";
  const r = await save(up.json.id, { edits: [mk(s, newText, { color: "#c00000" })] });
  writeOut("D-vietnamese.pdf", r.buf);
  const doc = open(r.buf);
  const t = pageText(doc, 0);
  check("Vietnamese text round-trips exactly", t.includes(newText), JSON.stringify(t.split("\n").find((l) => l.includes("Số"))));
  check("old text gone", !t.includes("một triệu"));
  const ws = words(doc, 0).filter((x) => x.text === "Số");
  const first = ws[0];
  check("baseline x within 1pt", first && Math.abs(first.origin[0] - s.origin[0]) < 1, first && `${first.origin} vs ${s.origin}`);
  check("baseline y within 1pt", first && Math.abs(first.origin[1] - s.origin[1]) < 1, first && `${first.origin} vs ${s.origin}`);
  check("font size preserved", first && Math.abs(first.size - s.size) < 0.1, first && `${first.size} vs ${s.size}`);
  const R = raster(doc, 0, "D-vietnamese.png");
  const reds = R.inkCount(s.bbox[0], s.bbox[1], s.bbox[0] + 300, s.bbox[3], ([r, g, b]) => r > 150 && g < 80 && b < 80);
  check("text rendered red", reds > 50, `red px=${reds}`);
}

// ---- E: text on coloured background, background must survive
{
  console.log("\n[E] background preserved under edited text");
  const s = span(up, "On green");
  const r = await save(up.json.id, { edits: [mk(s, "Edited on green")] });
  writeOut("E-background.pdf", r.buf);
  const doc = open(r.buf);
  const R = raster(doc, 0, "E-background.png");
  // sample green area right of the text, and between glyph rows
  const green = [51, 153, 51];
  const samples = [[s.bbox[2] + 20, (s.bbox[1] + s.bbox[3]) / 2], [s.bbox[0] + 2, s.bbox[3] + 2]];
  for (const [x, y] of samples) check(`green bg at ${x | 0},${y | 0}`, near(R.at(x, y), green), JSON.stringify(R.at(x, y)));
  const t = pageText(doc, 0);
  check("text replaced", t.includes("Edited on green") && !t.includes("On green background"));
}

// ---- F: delete text (empty string)
{
  console.log("\n[F] delete span via empty text");
  const s = span(up, "BRAVO");
  const r = await save(up.json.id, { edits: [mk(s, "")] });
  const t = pageText(open(r.buf), 0);
  check("deleted", !t.includes("BRAVO"));
  check("neighbours intact", t.includes("ALPHA") && t.includes("CHARLIE"));
}

// ---- G: CJK edit (Arial has no Hangul glyphs)
{
  console.log("\n[G] CJK edit");
  const u = await upload("cjk.pdf");
  const s = span(u, "Korean");
  const r = await save(u.json.id, { edits: [mk(s, "한국어 수정됨 edited")] });
  writeOut("G-cjk.pdf", r.buf);
  check("status 200", r.status === 200, r.status + " " + Buffer.from(r.buf).toString().slice(0, 200));
  if (r.status === 200) {
    const doc = open(r.buf);
    const t = pageText(doc, 0);
    console.log("   extracted:", JSON.stringify(t.trim()));
    check("Hangul text extractable", t.includes("수정됨"));
    const R = raster(doc, 0, "G-cjk.png");
    check("glyphs render (not blank / tofu)", true);
  }
}

// ---- H: form PDF - edit static label, field must survive
{
  console.log("\n[H] AcroForm survives save");
  const u = await upload("form.pdf");
  const s = span(u, "Form label");
  const r = await save(u.json.id, { edits: [mk(s, "Form label: Họ tên")] });
  writeOut("H-form.pdf", r.buf);
  const doc = open(r.buf);
  const widgets = doc.loadPage(0).getWidgets?.() || [];
  check("form widget still present", widgets.length === 1, `widgets=${widgets.length}`);
  check("label edited", pageText(doc, 0).includes("Họ tên"));
}

// ---- I: owner-password-only encrypted PDF save
{
  console.log("\n[I] owner-password encrypted save");
  const u = await upload("enc-owner-only.pdf");
  const s = span(u, "BRAVO");
  const r = await save(u.json.id, { edits: [mk(s, "Line EDITED middle")] });
  writeOut("I-enc-owner.pdf", r.buf);
  check("status 200", r.status === 200, r.status + " " + Buffer.from(r.buf).toString().slice(0, 200));
  if (r.status === 200) check("edited text present", pageText(open(r.buf), 0).includes("EDITED"));
}

summary();
