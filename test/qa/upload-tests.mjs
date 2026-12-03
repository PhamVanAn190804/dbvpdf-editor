// Upload endpoint tests against the running server.
import fs from "node:fs";
const BASE = process.env.BASE || "http://localhost:3000";
const FX = new URL("./fixtures/", import.meta.url);

// The upload returns page sizes only; each page's text comes from /spans (fetched here in chunks).
export async function withSpans(json, base = BASE) {
  if (!json?.id || !Array.isArray(json.pages)) return json;
  for (let from = 0; from < json.pages.length; from += 50) {
    const to = Math.min(json.pages.length, from + 50);
    const r = await fetch(`${base}/api/doc/${json.id}/spans?from=${from}&to=${to}`);
    if (!r.ok) throw new Error("spans " + r.status + " " + (await r.text()));
    for (const { n, spans } of (await r.json()).pages) json.pages[n].spans = spans;
  }
  return json;
}

export async function upload(name, { filename = name, field = "file", type = "application/pdf" } = {}) {
  const fd = new FormData();
  fd.append(field, new Blob([fs.readFileSync(new URL(name, FX))], { type }), filename);
  const t = Date.now();
  const res = await fetch(BASE + "/api/upload", { method: "POST", body: fd });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  const ms = Date.now() - t;
  if (res.ok) await withSpans(json);
  return { status: res.status, ms, json };
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}`) {
  const cases = [
    "layout.pdf", "rotated.pdf", "offset.pdf", "cjk.pdf", "form.pdf", "many-pages.pdf",
    "enc-user.pdf", "enc-owner-only.pdf", "empty.pdf", "not-a-pdf.pdf", "header-only.pdf",
    "truncated.pdf", "big-49mb.pdf", "big-51mb.pdf",
  ];
  for (const c of cases) {
    const r = await upload(c);
    const summary = r.json.pages
      ? `pages=${r.json.pages.length} spans=${r.json.pages.reduce((n, p) => n + p.spans.length, 0)} size0=${r.json.pages[0]?.width}x${r.json.pages[0]?.height}`
      : JSON.stringify(r.json);
    console.log(`${c.padEnd(20)} ${r.status} ${String(r.ms).padStart(6)}ms ${summary}`);
  }
  // no file field
  const res = await fetch(BASE + "/api/upload", { method: "POST", body: new FormData() });
  console.log("no-file              ", res.status, await res.text());
  // wrong field name
  const r2 = await upload("layout.pdf", { field: "pdf" });
  console.log("wrong-field          ", r2.status, JSON.stringify(r2.json));
  // UTF-8 filename
  const r3 = await upload("layout.pdf", { filename: "Hợp đồng số 1.pdf" });
  console.log("utf8-name            ", r3.status, JSON.stringify(r3.json.name));
  // json body instead of multipart
  const r4 = await fetch(BASE + "/api/upload", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  console.log("json-body            ", r4.status, await r4.text());
}
