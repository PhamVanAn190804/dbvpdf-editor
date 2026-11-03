// LRU eviction: run against a server started with MAX_TOTAL_BYTES=40000 (layout.pdf ~12.6KB => 3 fit).
import { upload, check, summary } from "./lib.mjs";
const BASE = process.env.BASE;
const st = async (id) => (await fetch(`${BASE}/api/doc/${id}/page/0?scale=0.25`)).status;
const A = (await upload("layout.pdf")).json.id;
const B = (await upload("layout.pdf")).json.id;
const C = (await upload("layout.pdf")).json.id;
await new Promise((r) => setTimeout(r, 20));
check("A alive before eviction (also touches A)", (await st(A)) === 200);
const D = (await upload("layout.pdf")).json.id;
check("B (least recently used) evicted", (await st(B)) === 404);
check("A (recently touched) kept", (await st(A)) === 200);
check("C kept", (await st(C)) === 200);
check("D kept", (await st(D)) === 200);
const r = await fetch(`${BASE}/api/doc/${B}/save`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
const j = await r.json();
check("evicted save -> 404 with code EXPIRED", r.status === 404 && j.code === "EXPIRED", JSON.stringify(j));
summary();
