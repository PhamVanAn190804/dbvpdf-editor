// Robustness: bad ids, bad page numbers, malformed/hostile payloads, concurrency.
import { upload, save, open, check, summary, span, mk, BASE } from "./lib.mjs";
const up = await upload("layout.pdf");
const id = up.json.id;
const s = span(up, "BRAVO");
const isJson = async (res) => { try { return JSON.parse(await res.text()); } catch { return null; } };

// ids & pages
for (const [label, url, want] of [
  ["unknown id page", `/api/doc/00000000-0000-0000-0000-000000000000/page/0`, 404],
  ["page -1", `/api/doc/${id}/page/-1`, 400],
  ["page 1 (out of range)", `/api/doc/${id}/page/1`, 400],
  ["page abc", `/api/doc/${id}/page/abc`, 400],
  ["page 0.5", `/api/doc/${id}/page/0.5`, 400],
  ["page 1e0", `/api/doc/${id}/page/1e0`, 400],
  ["scale=NaN", `/api/doc/${id}/page/0?scale=abc`, 200],
  ["scale=1e9 (clamped)", `/api/doc/${id}/page/0?scale=1e9`, 200],
  ["scale=-5 (clamped)", `/api/doc/${id}/page/0?scale=-5`, 200],
]) {
  const r = await fetch(BASE + url);
  check(`${label} -> ${want}`, r.status === want, `got ${r.status} ${r.headers.get("content-type")}`);
}
{
  const r = await fetch(`${BASE}/api/doc/x/save`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  check("save unknown id -> 404 json", r.status === 404 && (await isJson(r)), r.status);
}

// malformed JSON
{
  const r = await fetch(`${BASE}/api/doc/${id}/save`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{bad json" });
  const body = await r.text();
  check("malformed JSON -> 400", r.status === 400, r.status);
  check("malformed JSON -> JSON error body (not HTML stack trace)", body.trim().startsWith("{"), body.slice(0, 120).replace(/\s+/g, " "));
}

// hostile/invalid payload shapes - none should 500; each should be 200 (ignored) or 400
const cases = {
  "body is array": [],
  "edits not array": { edits: "x" },
  "objects not array": { objects: { a: 1 } },
  "edit missing bbox": { edits: [{ page: 0, origin: [50, 94], text: "x", size: 12 }] },
  "edit missing origin": { edits: [{ page: 0, bbox: s.bbox, text: "x", size: 12 }] },
  "edit bbox strings": { edits: [{ ...mk(s, "x"), bbox: ["a", "b", "c", "d"] }] },
  "edit text number": { edits: [mk(s, 12345)] },
  "edit text object": { edits: [mk(s, { a: 1 })] },
  "edit size huge": { edits: [mk(s, "x", { size: 1e9 })] },
  "edit size negative": { edits: [mk(s, "x", { size: -5 })] },
  "edit page as string '0'": { edits: [{ ...mk(s, "STRPAGE"), page: "0" }] },
  "edit null entry": { edits: [null] },
  "edit color garbage": { edits: [mk(s, "x", { color: "javascript:alert(1)" })] },
  "edit family unknown": { edits: [mk(s, "x", { family: "../../etc/passwd" })] },
  "edit emoji text": { edits: [mk(s, "Xin chào 😀🎉 ✓")] },
  "edit control chars": { edits: [mk(s, "a\u0000b\u0007c\tc")] },
  "edit very long text": { edits: [mk(s, "A".repeat(200000))] },
  "obj null entry": { objects: [null] },
  "obj unknown type": { objects: [{ type: "bogus", page: 0 }] },
  "obj text missing text": { objects: [{ type: "text", page: 0, x: 10, y: 10, size: 12 }] },
  "obj text NaN coords": { objects: [{ type: "text", page: 0, x: "a", y: null, text: "hi", size: 12 }] },
  "obj rect missing w/h": { objects: [{ type: "rect", page: 0, x: 10, y: 10 }] },
  "obj rect negative w/h": { objects: [{ type: "rect", page: 0, x: 100, y: 100, w: -50, h: -20, color: "#ff0000" }] },
  "obj image bad base64": { objects: [{ type: "image", page: 0, x: 0, y: 0, w: 10, h: 10, src: "data:image/png;base64,!!!!" }] },
  "obj image svg": { objects: [{ type: "image", page: 0, x: 0, y: 0, w: 10, h: 10, src: "data:image/svg+xml;base64,PHN2Zy8+" }] },
  "obj image remote url": { objects: [{ type: "image", page: 0, x: 0, y: 0, w: 10, h: 10, src: "http://127.0.0.1:1/x.png" }] },
  "obj ink points garbage": { objects: [{ type: "ink", page: 0, points: "abc" }] },
  "obj ink stroke not array": { objects: [{ type: "ink", page: 0, points: [5, null, [[1]]] }] },
  "obj ink 1 point": { objects: [{ type: "ink", page: 0, points: [[[10, 10]]] }] },
  "obj page out of range": { objects: [{ type: "rect", page: 99, x: 1, y: 1, w: 5, h: 5 }] },
};
for (const [label, body] of Object.entries(cases)) {
  const r = await save(id, body);
  const ok = r.status === 200 || r.status === 400;
  let detail = `${r.status}`;
  if (r.status !== 200) detail += " " + Buffer.from(r.buf).toString().slice(0, 160);
  else { try { open(r.buf).countPages(); } catch (e) { detail += " output unreadable: " + e.message; } }
  check(`payload: ${label} -> no 500`, ok && !detail.includes("unreadable"), detail);
  if (label === "edit page as string '0'" && r.status === 200) {
    const t = open(r.buf).loadPage(0).toStructuredText().asText();
    check("payload: page '0' as string -> applied or rejected (not silently dropped)", t.includes("STRPAGE"), "edit silently ignored");
  }
}

// concurrency: 30 parallel saves + renders on the same doc, plus 10 parallel uploads
{
  const t0 = Date.now();
  const jobs = [];
  for (let i = 0; i < 30; i++) jobs.push(save(id, { edits: [mk(s, "Concurrent " + i)] }).then((r) => ({ i, r })));
  for (let i = 0; i < 30; i++) jobs.push(fetch(`${BASE}/api/doc/${id}/page/0?scale=2`).then((r) => ({ render: true, status: r.status })));
  for (let i = 0; i < 10; i++) jobs.push(upload("many-pages.pdf").then((r) => ({ up: true, status: r.status })));
  const res = await Promise.all(jobs);
  const saves = res.filter((x) => x.r);
  const badSave = saves.filter(({ i, r }) => r.status !== 200 || !open(r.buf).loadPage(0).toStructuredText().asText().includes("Concurrent " + i));
  check("30 concurrent saves all 200 with their own text", badSave.length === 0, badSave.map((x) => x.i + ":" + x.r.status).join(","));
  check("30 concurrent renders all 200", res.filter((x) => x.render && x.status !== 200).length === 0);
  check("10 concurrent 300-page uploads all 200", res.filter((x) => x.up && x.status !== 200).length === 0);
  console.log(`   concurrency batch took ${Date.now() - t0}ms`);
}
// event-loop blocking: how long is a trivial request delayed by a big upload?
{
  const big = upload("many-pages.pdf");
  await new Promise((r) => setTimeout(r, 50));
  const t = Date.now();
  await fetch(`${BASE}/`);
  const lag = Date.now() - t;
  await big;
  console.log(`   GET / latency while a 300-page upload is parsing: ${lag}ms`);
}
summary();
