// Exports must stay correct while other requests (page renders, thumbnails, text) run at the same
// time, as right after an upload or a re-upload. MuPDF output buffers are views into WebAssembly
// memory that those requests reuse: before the fix, exports failed at random with
// "not a dict (null)" and the heavy document below could crash the server.
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { BASE, open } from "./lib.mjs";

let pass = 0, fail = 0;
const check = (name, ok, info = "") => { ok ? pass++ : fail++; console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  " + info}`); };

// Two landscape pages with a dense line-art background (like a certificate's guilloche) and text.
const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.Helvetica);
for (let n = 0; n < 2; n++) {
  const p = pdf.addPage([842, 596]);
  let d = "";
  for (let i = 0; i < 1500; i++) {
    const a = i * 0.37, r = 40 + (i % 200), at = (k, j) => `${421 + r * Math.cos(a + k)} ${298 + r * Math.sin(a + j)}`;
    d += `M ${at(0, 0)} C ${at(1, 2)} ${at(2, 1)} ${at(3, 3)} `;
  }
  p.drawSvgPath(d, { x: 0, y: 596, borderColor: rgb(0.8, 0.9, 0.8), borderWidth: 0.3 });
  for (let l = 0; l < 30; l++) p.drawText(`Line ${l} Phi bao hiem 600,000 dong`, { x: 30, y: 560 - l * 18, size: 11, font });
}
const bytes = await pdf.save();

let saves = 0;
const errors = [];
for (let round = 0; round < 8; round++) {
  const fd = new FormData();
  fd.append("file", new Blob([bytes]), "heavy.pdf");
  let up;
  try {
    up = await (await fetch(BASE + "/api/upload", { method: "POST", body: fd })).json();
  } catch (e) {
    errors.push("upload failed (server down?): " + e.message);
    break;
  }
  const n = up.pages.length;
  const jobs = [];
  for (let p = 0; p < n; p++) {
    jobs.push(fetch(`${BASE}/api/doc/${up.id}/page/${p}?scale=2`).then((r) => r.arrayBuffer()));
    jobs.push(fetch(`${BASE}/api/doc/${up.id}/page/${p}?scale=0.4`).then((r) => r.arrayBuffer()));
  }
  jobs.push(fetch(`${BASE}/api/doc/${up.id}/spans?from=0&to=${n}`).then((r) => r.arrayBuffer()));
  for (let k = 0; k < 2; k++) {
    const order = up.pages.map((_, i) => ({ src: i, rotate: 0 })).reverse(); // forces the page rearrange step
    jobs.push(fetch(`${BASE}/api/doc/${up.id}/save`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ order }) })
      .then(async (r) => {
        saves++;
        const buf = new Uint8Array(await r.arrayBuffer());
        if (r.status !== 200) return errors.push(`${r.status} ${new TextDecoder().decode(buf).slice(0, 80)}`);
        try {
          if (open(buf).countPages() !== n) errors.push("wrong page count");
        } catch (e) {
          errors.push("unreadable export: " + e.message);
        }
      }));
  }
  try {
    await Promise.all(jobs);
  } catch (e) {
    errors.push("request failed (server down?): " + e.message);
    break;
  }
}
check(`${saves} exports during concurrent renders all succeed`, saves > 0 && errors.length === 0, errors.slice(0, 3).join(" | "));
const alive = await fetch(BASE + "/healthz").then((r) => r.ok, () => false);
check("server still running", alive);
console.log(`\n${pass} passed, ${fail} failed`);
