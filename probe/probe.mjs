// Temporary: main's retry and this branch's, with other processes reading the file as a hook reads it.
import { fork } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const [role, dir] = process.argv.slice(2);
if (role === "reader") {
  while (!fs.existsSync(join(dir, "done"))) { try { fs.readFileSync(join(dir, "s.json"), "utf8"); } catch {} pause(1); }
  process.exit();
}
for (const which of ["main", "fix"])
  for (const readers of [2, 4, 8]) {
    const { replaceFile } = await import(`./${which}/replace-file.ts`);
    const d = fs.mkdtempSync(join(tmpdir(), "p-")), f = join(d, "s.json"); fs.writeFileSync(f, "{}".padEnd(2000));
    const kids = Array.from({ length: readers }, () => new Promise((ok) => fork(import.meta.filename, ["reader", d]).once("exit", ok)));
    pause(600);
    let failed = 0, n = 0; const ms = [], end = performance.now() + 30_000;
    for (; n < 1500 && performance.now() < end; n++) { fs.writeFileSync(`${f}.n`, "{}".padEnd(2000)); const t = performance.now(); try { replaceFile(`${f}.n`, f); } catch { failed++; } ms.push(performance.now() - t); pause(2); }
    fs.writeFileSync(join(d, "done"), ""); await Promise.all(kids); ms.sort((a, b) => a - b);
    console.log(`${which}: ${readers} readers: ${failed} of ${n} writes failed; ms p50 ${ms[n >> 1].toFixed(1)} p99 ${ms[Math.floor(n * 0.99)].toFixed(1)} max ${ms[n - 1].toFixed(1)}`);
  }
