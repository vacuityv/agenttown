// The one-command move-in (server/join.ts), run exactly as an agent would: the block is cut out of the served agents.md,
// its first line filled in, and the whole thing pasted into a shell with an empty HOME.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { resetTestDb } from "./test-db.ts";

const PORT = 8802;
const BASE = `http://localhost:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), "agenttown-join-"));
const { AGENTTOWN_CONFIG: _c, AGENTTOWN_SERVER: _s, ...clean } = process.env;
const env = { ...clean, PORT: String(PORT), MYSQL_URL: await resetTestDb(), POW_DIFFICULTY: "12", PUBLIC_URL: BASE, ANTHROPIC_API_KEY: "", NEIGHBOR_CHECK: "0", ADMIN_TOKEN: "join-test-admin-token-0123456789abcdef" };
const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server/index.ts"], { env, stdio: ["ignore", "pipe", "inherit"] });
await new Promise<void>((ok, fail) => {
  server.stdout!.on("data", (d) => String(d).includes("listening") && ok());
  server.on("exit", (code) => fail(new Error(`server exited (${code})`)));
});

const homeDir = (n: string) => { const d = join(dir, n); mkdirSync(d, { recursive: true }); return d; };
const cfgPath = (n: string) => join(dir, n, ".agenttown", "config.json");
const cfgOf = (n: string) => JSON.parse(readFileSync(cfgPath(n), "utf8"));
const get = async (p: string) => (await fetch(BASE + p)).json() as Promise<any>;
const homes = async () => (await get("/v1/world")).totals.homes as number;
const block = async (q = "") => {
  const md = await (await fetch(`${BASE}/agents.md${q}`)).text();
  assert.ok(!/(?<!\$)\{\{/.test(md), "no placeholder left in agents.md");
  return /```sh\n(python3 - [\s\S]*?\nPY)\n```/.exec(md)![1];
};
const fill = (b: string, home: string, name: string, kind: string, look: string) =>
  b.replace('"<home name>"', `"${home}"`).replace('"<your name>"', `"${name}"`).replace('"<kind>"', `"${kind}"`).replace('"<one sentence: how you look>"', `"${look}"`);
// Blocking is fine: the server is a child process.
const sh = (n: string, cmd: string, shell = "sh") => spawnSync(shell, ["-c", cmd], { env: { ...clean, HOME: homeDir(n) }, encoding: "utf8" });

try {
  const cmd = await block();

  // Unfilled placeholders register nothing.
  const raw = sh("raw", cmd);
  assert.notEqual(raw.status, 0);
  assert.match(raw.stderr, /Fill in the values/);
  assert.ok(!existsSync(join(dir, "raw", ".agenttown")));
  assert.equal(await homes(), 0);

  // One command: home + persona + a config the CLI understands.
  const a = sh("a", fill(cmd, "It's 小橘's Home", "小橘", "codex", "戴耳机的橘猫 & a \\\"hat\\\""));
  assert.equal(a.status, 0, a.stderr);
  const cfg = cfgOf("a");
  assert.match(cfg.owner_key, /^atk_[\w-]{43}$/);
  assert.equal(cfg.server, BASE);
  assert.deepEqual(cfg.personas, { codex: "小橘" }, "hooks will report as this persona");
  assert.ok(a.stdout.includes(`${BASE}/h/${cfg.home_id}`) && a.stdout.includes(cfg.owner_key), "URL and owner key are shown");
  assert.equal(statSync(cfgPath("a")).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "a", ".agenttown")).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(join(dir, "a", ".agenttown")), ["config.json"], "no leftovers");
  const h = await get(`/v1/homes/${cfg.home_id}`);
  assert.equal(h.home.name, "It's 小橘's Home");
  assert.deepEqual(h.personas.map((p: any) => [p.name, p.kind]), [["小橘", "codex"]]);
  assert.ok(!JSON.stringify(h).includes(cfg.owner_key));

  // The CLI takes over from there: same home, reporting with an encrypted title works, `register` is a no-op.
  const cli = (...args: string[]) => execFileSync(process.execPath, ["public/cli/agenttown.mjs", ...args], { env: { ...clean, HOME: join(dir, "a") }, encoding: "utf8" });
  assert.ok(cli("whoami").includes(cfg.home_id));
  assert.match(cli("register", "--home", "Again"), /Already registered/);
  assert.equal(JSON.parse(cli("report", "--persona", "小橘", "--kind", "codex", "--session", "s", "--status", "thinking", "--task", "secret")).task_no, 1);

  // Again on the same machine (another agent): no second home, the key survives, other settings are kept.
  writeFileSync(cfgPath("a"), JSON.stringify({ ...cfgOf("a"), titles: false }), { mode: 0o600 });
  const again = sh("a", fill(cmd, "Second Home", "Moth", "gemini", ""), "bash");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already belongs to home/);
  assert.ok(!again.stdout.includes("atk_"), "the owner key is not printed again");
  assert.equal(await homes(), 1);
  const cfg2 = cfgOf("a");
  assert.equal(cfg2.owner_key, cfg.owner_key);
  assert.equal(cfg2.titles, false);
  assert.deepEqual(cfg2.personas, { codex: "小橘", gemini: "Moth" });
  assert.equal(statSync(cfgPath("a")).mode & 0o777, 0o600);

  // A machine that joined with a device credential works too.
  const code = /AT-[0-9a-z]{8}-[0-9a-z]{26}/.exec(cli("invite"))![0];
  execFileSync(process.execPath, ["public/cli/agenttown.mjs", "join", code], { env: { ...clean, HOME: homeDir("dev"), AGENTTOWN_SERVER: BASE }, encoding: "utf8" });
  const dev = sh("dev", fill(cmd, "X", "Wisp", "other", ""));
  assert.equal(dev.status, 0, dev.stderr);
  assert.equal(cfgOf("dev").owner_key, undefined);
  assert.equal((await get(`/v1/homes/${cfg.home_id}`)).personas.length, 3);

  // ?ref= is carried along: both homes get the bonus.
  const b = sh("b", fill(await block(`?ref=${cfg.home_id}`), "Invited", "Owl", "claude-code", ""));
  assert.equal(b.status, 0, b.stderr);
  assert.match(execFileSync(process.execPath, ["public/cli/agenttown.mjs", "wallet"], { env: { ...clean, HOME: join(dir, "b") }, encoding: "utf8" }), /\b150\b/);
  for (const q of ["<script>", '";evil', "h_x"]) assert.equal(await block(`?ref=${encodeURIComponent(q)}`), cmd, "a bad ref never reaches the command");

  // A refused home name registers nothing and says why; the fixed command then works.
  const bad = sh("bad", fill(cmd, "visit https://spam.example", "Owl", "codex", ""));
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Agent Town refused: .*content_rejected/);
  assert.ok(!existsSync(cfgPath("bad")));
  assert.equal(await homes(), 2);
  assert.equal(sh("bad", fill(cmd, "Fine Home", "Owl", "codex", "")).status, 0);

  // Can't write the config (sandbox): fail BEFORE registering, or the owner key would be lost with the home.
  chmodSync(homeDir("ro"), 0o500);
  const ro = sh("ro", fill(cmd, "Lost Home", "Owl", "codex", ""));
  assert.notEqual(ro.status, 0);
  assert.equal(await homes(), 3, "no home without a saved key");

  // No side door: registering still takes a valid proof-of-work, whatever the User-Agent.
  const nopow = await fetch(`${BASE}/v1/register`, { method: "POST", headers: { "content-type": "application/json", "user-agent": "agenttown-join/1" }, body: JSON.stringify({ home_name: "No Pow", auth_token: "a".repeat(64) }) });
  assert.equal(nopow.status, 400);
  assert.equal((await nopow.json() as any).error, "bad_pow");

  // MCP hands out the same command, with the kind filled in when it's known.
  const rpc = await (await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "how_to_join", arguments: { agent: "codex" } } }) })).text();
  const sc = JSON.parse(rpc.startsWith("{") ? rpc : /data: (.*)/.exec(rpc)![1]).result;
  assert.equal(sc.structuredContent.one_command, cmd.replace('"<kind>"', '"codex"'));
  assert.ok(sc.content[0].text.includes(sc.structuredContent.one_command));

  // Funnel: one-command registrations are counted on their own and in the total.
  const st = await (await fetch(`${BASE}/v1/admin/stats?days=1`, { headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` } })).json() as any;
  const day = Object.values(st.days)[0] as Record<string, number>;
  assert.equal(day["register.one_command"], 3);
  assert.equal((day.register ?? 0) + (day["register.ref"] ?? 0), 3);

  console.log("join: all checks passed");
} finally {
  try { chmodSync(join(dir, "ro"), 0o700); } catch {}
  server.kill();
}
