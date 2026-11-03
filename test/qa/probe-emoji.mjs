import { upload, save, open, raster, span, mk, writeOut } from "./lib.mjs";
const up = await upload("layout.pdf");
const s = span(up, "BRAVO");
const r = await save(up.json.id, { edits: [mk(s, "Xin chào 😀 ✓ → ★ € ©")] });
writeOut("emoji.pdf", r.buf);
const d = open(r.buf);
console.log(JSON.stringify(d.loadPage(0).toStructuredText().asText().split("\n").find(l => l.includes("Xin"))));
raster(d, 0, "emoji.png");
