import { upload, save } from "./lib.mjs";
import zlib from "node:zlib";
const up = await upload("layout.pdf");
const tryObj = async (label, o) => { const r = await save(up.json.id, { edits: [], objects: [{ page: 0, ...o }] }); console.log(label.padEnd(12), r.status, r.status !== 200 ? Buffer.from(r.buf).toString() : ""); };
await tryObj("whiteout", { type: "whiteout", x: 20, y: 20, w: 60, h: 30 });
await tryObj("highlight", { type: "highlight", x: 20, y: 20, w: 60, h: 30, color: "#00ff00" });
await tryObj("rect", { type: "rect", x: 20, y: 20, w: 60, h: 30, color: "#ff0000", strokeWidth: 3 });
await tryObj("ink", { type: "ink", points: [[[20, 150], [200, 150]]], color: "#0000ff", strokeWidth: 4 });
await tryObj("text", { type: "text", x: 20, y: 180, text: "A\nB", size: 14, family: "sans", color: "#000000" });
