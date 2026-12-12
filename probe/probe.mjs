// Temporary: what Windows does to a file replaced while others read it.
import { fork } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir, release } from "node:os";
import { join } from "node:path";
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const now = () => performance.now();
const stats = (xs) => { const s = [...xs].sort((a, b) => a - b); const at = (p) => +(s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0).toFixed(2); return { n: s.length, min: at(0), p50: at(0.5), p99: at(0.99), max: at(1) }; };
const [role, dir, arg] = process.argv.slice(2);
if (role === "reader") {
  // held: as the test's readers; real: as a hook reads (readFileSync), then 1 ms.
  const file = join(dir, "s.json"), done = join(dir, "done");
  const opens = [], gaps = []; let closed = now();
  while (!fs.existsSync(done)) {
    if (arg === "held") {
      let fd; try { fd = fs.openSync(file, "r"); } catch { continue; }
      const t = now(); gaps.push(t - closed); pause(3); fs.readFileSync(fd, "utf8"); fs.closeSync(fd); closed = now(); opens.push(closed - t);
    } else { const t = now(); gaps.push(t - closed); try { fs.readFileSync(file, "utf8"); } catch {} closed = now(); opens.push(closed - t); }
    if (arg !== "tight") pause(1);
  }
  process.send({ open: stats(opens), closed: stats(gaps) }, () => process.exit());
} else {
  console.log(process.version, process.versions.uv, release());
  for (const ms of [1, 3, 5, 10]) { const xs = []; for (let i = 0; i < 60; i++) { const t = now(); pause(ms); xs.push(now() - t); } console.log(`pause(${ms}) takes ms`, JSON.stringify(stats(xs))); }
  { // one handle held open by this very process, shared as Node shares it
    const d = fs.mkdtempSync(join(tmpdir(), "p-")); const f = join(d, "s.json"); fs.writeFileSync(f, "old"); fs.writeFileSync(`${f}.n`, "new"); const fd = fs.openSync(f, "r");
    const tryIt = (name, step) => { try { step(); console.log(`open target: ${name} ok`); } catch (e) { console.log(`open target: ${name} ${e.code}`); } };
    tryIt("rename over it", () => fs.renameSync(`${f}.n`, f));
    tryIt("rename it aside", () => { fs.renameSync(f, `${f}.aside`); fs.renameSync(`${f}.aside`, f); });
    tryIt("unlink it", () => fs.unlinkSync(f)); console.log("after unlink, exists:", fs.existsSync(f));
    tryIt("rename onto the unlinked name", () => fs.renameSync(`${f}.n`, f));
    console.log("handle still reads:", fs.readFileSync(fd, "utf8"), "| file has:", fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "nothing"); fs.closeSync(fd);
    fs.writeFileSync(`${f}.n`, "x"); const fd2 = fs.openSync(`${f}.n`, "r"); tryIt("rename an open source", () => fs.renameSync(`${f}.n`, f)); fs.closeSync(fd2);
  }
  const strategies = {
    "5 ms pauses, no limit": () => pause(5),
    "no pause (spin)": () => {},
  };
  for (const [kind, readers] of [["held", 1], ["held", 2], ["real", 2], ["real", 8], ["tight", 2], ["tight", 8]])
    for (const [name, between] of Object.entries(strategies)) {
      const d = fs.mkdtempSync(join(tmpdir(), "p-")); const f = join(d, "s.json"); fs.writeFileSync(f, "{}".padEnd(2000));
      const kids = Array.from({ length: readers }, () => { const c = fork(import.meta.filename, ["reader", d, kind]); const said = new Promise((ok) => c.once("message", ok)); return said; });
      pause(400);
      const tries = [], times = []; let gaveUp = 0; const codes = {};
      const end = now() + 12_000;
      for (let i = 0; i < 300 && now() < end; i++) {
        fs.writeFileSync(`${f}.n`, "{}".padEnd(2000)); const t = now(); let n = 1;
        for (;; n++) { try { fs.renameSync(`${f}.n`, f); break; } catch (e) { codes[e.code] = (codes[e.code] ?? 0) + 1; if (now() - t > 5000) { gaveUp++; break; } between(); } }
        tries.push(n); times.push(now() - t); pause(2);
      }
      fs.writeFileSync(join(d, "done"), "");
      const said = await Promise.all(kids);
      console.log(`\n${readers} ${kind} readers, ${name}: past 40 tries ${tries.filter((n) => n > 40).length}/${tries.length}, gave up at 5 s: ${gaveUp}`, JSON.stringify({ tries: stats(tries), ms: stats(times), codes, reader: said[0] }));
    }
}
