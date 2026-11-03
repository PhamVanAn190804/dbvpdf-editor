import { upload, save, open, pageText, span } from "./lib.mjs";
const up = await upload("layout.pdf");
const s = span(up, "Hello");
const [x0, y0, x1, y1] = s.bbox;
const r = await save(up.json.id, { objects: [{ type: "whiteout", page: 0, x: x0 - 2, y: y0 - 2, w: x1 - x0 + 4, h: y1 - y0 + 4 }] });
console.log("text under whiteout still extractable:", pageText(open(r.buf), 0).includes("Hello"));
