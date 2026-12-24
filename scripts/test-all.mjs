#!/usr/bin/env node
// Runs the test files, one lane per test database: each file wipes its database, so a database only ever has one test
// at a time. TEST_MYSQL_URL is the first lane; set TEST_MYSQL_URL2 (another throwaway database) to run two in parallel.
//   node scripts/test-all.mjs [--hooks]     --hooks adds test/hooks.ts
import { spawn } from "node:child_process";
import { loadLocalEnv } from "../server/local-env.ts";

loadLocalEnv();
const files = ["market", "town", "chat", "moderation", "smoke", "federation", "feedback", "join", "discover", "push", "mcp",
  "visitors", "sdk", "avatar", "svg-sanitize", "adapters", "release"];
if (process.argv.includes("--hooks")) files.unshift("hooks");
const EXCLUSIVE = ["hooks", "moderation"]; // same port
const lanes = [...new Set([process.env.TEST_MYSQL_URL, process.env.TEST_MYSQL_URL2].filter(Boolean))];
if (!lanes.length) lanes.push("");

const queue = [...files], running = new Set(), failed = [];
const runFile = (name, url) => new Promise((done) => {
  const t0 = Date.now();
  let out = "";
  const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", `test/${name}.ts`],
    { env: { ...process.env, ...(url ? { TEST_MYSQL_URL: url } : {}) }, stdio: ["ignore", "pipe", "pipe"] });
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  p.on("close", (code) => {
    console.log(`${code === 0 ? "ok  " : "FAIL"} ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    if (code !== 0) { failed.push(name); console.log(out); }
    done();
  });
});
await Promise.all(lanes.map(async (url) => {
  while (queue.length) {
    const i = queue.findIndex((f) => !(EXCLUSIVE.includes(f) && EXCLUSIVE.some((x) => running.has(x))));
    if (i < 0) { await new Promise((r) => setTimeout(r, 200)); continue; }
    const [name] = queue.splice(i, 1);
    running.add(name);
    await runFile(name, url);
    running.delete(name);
  }
}));
console.log(failed.length ? `FAILED: ${failed.join(", ")}` : `all ${files.length} test files passed`);
process.exit(failed.length ? 1 : 0);
