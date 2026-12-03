// Regression suite: starts throwaway servers, runs every QA script, exits non-zero on failure.
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, "../..");
const TESTS = ["upload-tests", "edit-tests", "object-tests", "punct-tests", "robust-tests", "whiteout-diff", "pages-tests", "dots-tests", "inplace-tests", "align-tests", "concurrency-tests"];

function startServer(port, env = {}) {
  const proc = spawn(process.execPath, ["server.js"], { cwd: root, env: { ...process.env, PORT: String(port), ...env } });
  return new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => String(d).includes("running") && resolve(proc));
    proc.on("exit", (code) => reject(new Error(`server on ${port} exited with ${code}`)));
  });
}

function run(script, base) {
  console.log(`\n===== ${script}`);
  const r = spawnSync(process.execPath, [path.join(dir, script + ".mjs")], {
    cwd: root,
    env: { ...process.env, BASE: base },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  process.stdout.write(r.stdout || "");
  process.stderr.write(r.stderr || "");
  // Some suites print "N failed" but still exit 0.
  return r.status === 0 && !/\b[1-9]\d* failed\b/.test(r.stdout || "");
}

spawnSync(process.execPath, [path.join(dir, "make-fixtures.mjs")], { cwd: root, stdio: "inherit" });
const main = await startServer(3100);
const lru = await startServer(3101, { MAX_TOTAL_BYTES: "40000" });
const failed = [];
try {
  for (const t of TESTS) if (!run(t, "http://localhost:3100")) failed.push(t);
  if (!run("lru-test", "http://localhost:3101")) failed.push("lru-test");
} finally {
  main.kill();
  lru.kill();
}
console.log(failed.length ? `\nFAILED: ${failed.join(", ")}` : "\nAll QA suites passed.");
process.exit(failed.length ? 1 : 0);
