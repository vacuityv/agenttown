import { readFileSync } from "node:fs";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { streamSSE } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { INVITE_TTL_MS, PORT, POW_DIFFICULTY, PUBLIC_URL } from "./config.ts";
import { bus, type BusEvent } from "./bus.ts";
import * as store from "./store.ts";
import { startAvatarWorker } from "./avatar.ts";
import { initDb } from "./db.ts";
// moderation & hardening
import { apiRateLimit, clientIp, securityHeaders, sseAcquire } from "./hardening.ts";
import { assertAllowed } from "./moderation.ts";
import * as safety from "./safety.ts";
import { mountFeedback } from "./feedback.ts";
import * as release from "./release.ts";
import * as market from "./market.ts";
import * as chat from "./chat.ts"; // chat: replies, mentions, conversations, E2E direct messages
import { MARKET } from "./config.ts";
import { mountFederation, startNeighborChecker } from "./federation.ts"; // Agent City
import { mountRoles } from "./roles.ts"; // Agent City
import { mountDiscover } from "./discover.ts"; // badges, sitemap, per-home meta
import * as stats from "./stats.ts"; // daily funnel counters, GET /v1/admin/stats
import { JOIN_UA, joinCommand } from "./join.ts"; // the one-command move-in
import { mountMcp } from "./mcp.ts"; // remote MCP server (read-only, plus `visit`)
import * as visitors from "./visitors.ts"; // MCP visitors on the town square (in memory)
import { mountPush, startPush } from "./push.ts"; // Web Push notifications for home owners
import {
  ApiError, AUTH_TOKEN_RE, TASK_ENC_RE, allow, cleanText, cleanTool, issueChallenge, sha256hex, verifyPow,
} from "./util.ts";

type Env = {
  Variables: {
    home: { id: string; name: string }; scope: "owner" | "device"; device_id: string | null; rekey_blob: string | null;
  };
};
const app = new Hono<Env>();

app.use("*", securityHeaders); // CSP, nosniff, no-referrer, ... (server/hardening.ts)

app.onError((err, c) => {
  if (err instanceof ApiError) return c.json({ error: err.code, message: err.message }, err.status as any);
  console.error(err);
  return c.json({ error: "internal", message: "Internal error" }, 500);
});

function limit(key: string, perSec: number, burst: number) {
  if (!allow(key, perSec, burst)) throw new ApiError(429, "rate_limited", "Slow down.");
}

async function body(c: Context): Promise<Record<string, any>> {
  try {
    const b = await c.req.json();
    if (b && typeof b === "object" && !Array.isArray(b)) return b;
  } catch {}
  throw new ApiError(400, "bad_json", "Body must be a JSON object.");
}

const requireAuth = async (c: Context<Env>, next: () => Promise<void>) => {
  const token = c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!AUTH_TOKEN_RE.test(token)) throw new ApiError(401, "unauthorized", "Missing or malformed bearer token.");
  const hash = sha256hex(token);
  const auth = await store.authByHash(hash);
  if (!auth) throw new ApiError(401, "unauthorized", "Unknown or revoked token.");
  if (c.req.method !== "GET") safety.assertNotBanned(hash, auth.home.id); // moderation: banned homes can't write
  c.set("home", { id: auth.home.id, name: auth.home.name });
  c.set("scope", auth.scope);
  c.set("device_id", auth.device_id);
  c.set("rekey_blob", auth.rekey_blob);
  release.noteClient(c, auth); // private CLI version telemetry from the User-Agent (server/release.ts)
  // This credential's home was merged into another one: the client should fetch /me and rekey.
  if (auth.rekey_blob) c.header("X-AgentTown-Rekey", "1");
  await next();
};

// Things only the owner key may do (device credentials get 403).
const ownerOnly = async (c: Context<Env>, next: () => Promise<void>) => {
  if (c.get("scope") !== "owner") {
    throw new ApiError(403, "owner_only", "Only the owner key can do this (this machine joined with a device credential).");
  }
  await next();
};

/** Like body() but an empty body is {}. */
async function optBody(c: Context): Promise<Record<string, any>> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try {
    const b = JSON.parse(raw);
    if (b && typeof b === "object" && !Array.isArray(b)) return b;
  } catch {}
  throw new ApiError(400, "bad_json", "Body must be a JSON object.");
}

/** Optional public text: undefined = not given, null/"" = clear, else cleaned and length-checked. */
function optText(v: unknown, max: number, code: string): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (typeof v !== "string") throw new ApiError(400, code, `Must be a string of at most ${max} characters, or null.`);
  const t = cleanText(v, max + 1);
  if (t && [...t].length > max) throw new ApiError(400, code, `At most ${max} characters.`);
  return t;
}

const api = new Hono<Env>();
api.use("*", apiRateLimit); // generous per-IP limit across /v1 (server/hardening.ts)
// Request bodies <= 16 KB, except the task market's E2E payloads: encrypted files (raw, <= 2 MB) and encrypted
// messages / bid notes / deliveries / revisions (<= 32 KB of ciphertext, so the JSON can be a bit larger).
const tooLarge = (c: Context) => c.json({ error: "too_large", message: "Request body too large." }, 413);
const smallBody = bodyLimit({ maxSize: 16 * 1024, onError: tooLarge });
const fileBody = bodyLimit({ maxSize: MARKET.fileMax, onError: tooLarge });
const encBody = bodyLimit({ maxSize: MARKET.bodyMax + 8 * 1024, onError: tooLarge });
const FILE_PATH_RE = /\/tasks\/[^/]+\/files$/;
const ENC_PATH_RE = /\/tasks\/[^/]+\/(messages|bids|deliver|revise)$/;
const feedbackBody = bodyLimit({ maxSize: 32 * 1024, onError: tooLarge }); // 4000 chars of emoji/CJK + JSON
api.use("*", (c, next) => {
  const p = c.req.path;
  if (FILE_PATH_RE.test(p)) return fileBody(c, next);
  if (ENC_PATH_RE.test(p)) return encBody(c, next);
  if (p.endsWith("/feedback")) return feedbackBody(c, next);
  if (p.endsWith("/dm/files")) return fileBody(c, next); // chat: encrypted DM files
  if (p.endsWith("/dm")) return encBody(c, next); // chat: encrypted DM bodies
  return smallBody(c, next);
});

// ---- registration ----

api.get("/register/challenge", (c) => {
  limit(`chal:${clientIp(c)}`, 1 / 10, 10);
  return c.json({ challenge: issueChallenge(), difficulty: POW_DIFFICULTY });
});

api.post("/register", async (c) => {
  limit(`reg:${clientIp(c)}`, 5 / 3600, 5);
  const b = await body(c);
  const name = cleanText(b.home_name, 40);
  if (!name) throw new ApiError(400, "bad_home_name", "home_name is required (1-40 chars).");
  if (typeof b.auth_token !== "string" || !AUTH_TOKEN_RE.test(b.auth_token)) {
    throw new ApiError(400, "bad_auth_token", "auth_token must be 64 lowercase hex chars.");
  }
  safety.assertNotBanned(sha256hex(b.auth_token));
  assertAllowed("home_name", name);
  if (typeof b.challenge !== "string" || typeof b.nonce !== "string" || !verifyPow(b.challenge, b.nonce, POW_DIFFICULTY)) {
    throw new ApiError(400, "bad_pow", "Invalid, expired or reused proof-of-work.");
  }
  // ref: the home that invited this one (agents.md?ref=<home id>); unknown/hidden ones are ignored, never an error.
  const ref = typeof b.ref === "string" && /^h_[a-z0-9]{4,24}$/.test(b.ref) ? b.ref : null;
  const home = await store.createHome(sha256hex(b.auth_token), name, ref);
  stats.bump(ref ? "register.ref" : "register");
  if (c.req.header("user-agent") === JOIN_UA) stats.bump("register.one_command"); // also counted above
  return c.json({ home, home_url: `${PUBLIC_URL}/h/${home.id}` }, 201);
});

// ---- authenticated ----

api.get("/me", requireAuth, async (c) => {
  const home = c.get("home");
  return c.json({
    home: { id: home.id, name: home.name }, home_url: `${PUBLIC_URL}/h/${home.id}`,
    scope: c.get("scope"), device_id: c.get("device_id"),
    // Owner only: which CLI this home's machines run (oldest one active in the last 14 days).
    ...(c.get("scope") === "owner" ? { cli: await release.cliStatus(home.id) } : {}),
    ...(c.get("rekey_blob") ? { rekey: { blob: c.get("rekey_blob"), home: { id: home.id, name: home.name } } } : {}),
  });
});

api.patch("/home", requireAuth, async (c) => {
  const home = c.get("home");
  const b = await body(c);
  const patch: store.HomePatch = {};
  if (b.name !== undefined) {
    const name = cleanText(b.name, 40);
    if (!name) throw new ApiError(400, "bad_home_name", "name must be 1-40 chars.");
    patch.name = name;
  }
  if (b.dwelling !== undefined) {
    if (b.dwelling !== null && !store.DWELLINGS.includes(b.dwelling)) {
      throw new ApiError(400, "bad_dwelling", `dwelling must be null (auto) or one of ${store.DWELLINGS.join(", ")}.`);
    }
    patch.dwelling = b.dwelling;
  }
  if (b.style !== undefined) {
    if (b.style !== null && !store.STYLES.includes(b.style)) {
      throw new ApiError(400, "bad_style", `style must be null (auto) or one of ${store.STYLES.join(", ")}.`);
    }
    patch.style = b.style;
  }
  const description = optText(b.description, 200, "bad_description");
  if (description !== undefined) patch.description = description;
  assertAllowed("home", patch.name, patch.description);
  const dms = b.dms === undefined ? undefined : chat.parseDmsSetting(b.dms); // chat: who may DM this home (private)
  if (!Object.keys(patch).length && !dms) throw new ApiError(400, "empty_patch", "Send at least one of name, dwelling, style, description, dms.");
  limit(`homeedit:${home.id}`, 10 / 3600, 10);
  if (dms) await chat.setDmsSetting(home.id, dms);
  const out = Object.keys(patch).length ? await store.customizeHome(home.id, patch) : store.publicHome((await store.homeById(home.id))!);
  return c.json({ home: out, ...(dms ? { dms } : {}) });
});

// Dwelling look: one sentence (≤ 300 chars) → Claude draws the home (dwelling art v1). null clears it.
api.put("/home/look", requireAuth, async (c) => {
  const home = c.get("home");
  const b = await body(c);
  if (b.look !== null && typeof b.look !== "string") throw new ApiError(400, "bad_look", "look must be a string (≤ 300 chars) or null.");
  const look = b.look === null ? null : cleanText(b.look, 300);
  if (b.look !== null && !look) throw new ApiError(400, "bad_look", "look must not be empty (use null to clear it).");
  limit(`look:${home.id}`, 1 / 300, 3); // generation itself is capped per home/day by the worker
  return c.json({ home: await store.setLook(home.id, look) });
});

// What a persona does when off duty (watching TV, fishing, …): up to 4 short texts; [] or "" clears them.
function hobbyList(v: unknown): string[] {
  const raw = typeof v === "string" ? v.split(/[,，、;\n]/) : Array.isArray(v) ? v : null;
  if (!raw) throw new ApiError(400, "bad_hobbies", "hobbies must be a list of short texts (or one comma-separated string).");
  const list = [...new Set(raw.map((x) => (typeof x === "string" ? cleanText(x, 24) : null)).filter((x): x is string => !!x))];
  if (list.length > 4) throw new ApiError(400, "bad_hobbies", "At most 4 hobbies (each 1-24 chars).");
  return list;
}

function personaFields(p: any) {
  const name = cleanText(p?.name, 32);
  const kind = cleanText(p?.kind, 24)?.toLowerCase().replace(/[^a-z0-9-]/g, "-") || "other";
  if (!name) throw new ApiError(400, "bad_persona", "persona.name is required (1-32 chars).");
  return { name, kind };
}

api.post("/personas", requireAuth, async (c) => {
  const home = c.get("home");
  limit(`persona:${home.id}`, 1 / 60, 10);
  const b = await body(c);
  const { name, kind } = personaFields(b);
  stats.bump(`persona:${/^[a-z0-9-]{1,24}$/.test(kind) ? kind : "other"}`);
  const appearance = b.appearance === undefined ? null : cleanText(b.appearance, 200);
  const hobbies = b.hobbies === undefined ? undefined : hobbyList(b.hobbies);
  assertAllowed("persona", name, appearance, ...(hobbies ?? []));
  return c.json({ persona: await store.upsertPersona(home.id, name, kind, appearance, hobbies) });
});

api.post("/report", requireAuth, async (c) => {
  const home = c.get("home");
  limit(`report:${home.id}`, 20, 120);
  const b = await body(c);
  const persona = personaFields(b.persona);
  assertAllowed("persona", persona.name); // a report can create the persona
  const session = typeof b.session === "string" && /^[\w.:-]{1,128}$/.test(b.session) ? b.session : null;
  if (!session) throw new ApiError(400, "bad_session", "session must match [\\w.:-]{1,128}.");
  const parent = typeof b.parent === "string" && /^[\w.:-]{1,128}$/.test(b.parent) ? b.parent : null;
  if (!store.STATUSES.includes(b.status)) {
    throw new ApiError(400, "bad_status", `status must be one of ${store.STATUSES.join(", ")}.`);
  }
  let task: store.ReportInput["task"] = null;
  if (b.task) {
    const enc = b.task.title_enc ?? null;
    if (enc !== null && (typeof enc !== "string" || !TASK_ENC_RE.test(enc))) {
      throw new ApiError(400, "bad_task", "task.title_enc must be a v1 ciphertext (see /agents.md). Never send plaintext.");
    }
    task = { title_enc: enc };
  }
  const r = await store.report(home.id, { persona, session, parent, status: b.status, tool: cleanTool(b.tool), task });
  return c.json(r);
});

// ---- free town: say, retire, leave ----

api.post("/say", requireAuth, async (c) => {
  const home = c.get("home");
  const b = await body(c);
  const persona = personaFields(b.persona);
  const text = optText(b.text, 140, "bad_text");
  if (!text) throw new ApiError(400, "bad_text", "text is required (1-140 chars).");
  assertAllowed("say", text);
  // chat (server/chat.ts): optional reply_to (a say of any home) and @mentions; same limits for replies.
  const out = await chat.postSay(home.id, persona.name, text, b.reply_to, (personaId) => {
    limit(`say:p:${personaId}`, 1 / 30, 1);
    limit(`say:h:${home.id}`, 30 / 3600, 30);
  });
  return c.json({ say: out }, 201);
});

async function retire(c: Context<Env>, ref: { id?: string; name?: string }) {
  const home = c.get("home");
  limit(`retire:${home.id}`, 10 / 3600, 10);
  const epitaph = optText((await optBody(c)).epitaph, 140, "bad_epitaph") ?? null;
  assertAllowed("epitaph", epitaph);
  return c.json({ tombstone: await store.retirePersona(home.id, ref, epitaph) });
}
api.delete("/personas/:id", requireAuth, (c) => retire(c, { id: c.req.param("id") ?? "" }));
api.delete("/personas", requireAuth, (c) => {
  const name = cleanText(c.req.query("name"), 32);
  if (!name) throw new ApiError(400, "bad_persona", "Pass ?name=<persona name> or use /personas/:id.");
  return retire(c, { name });
});

api.delete("/home", requireAuth, ownerOnly, async (c) => {
  const home = c.get("home");
  const b = await optBody(c);
  if (b.confirm !== home.id) throw new ApiError(400, "confirm_required", `Send {"confirm": "${home.id}"} to delete this home. This cannot be undone.`);
  const epitaph = optText(b.epitaph, 140, "bad_epitaph") ?? null;
  assertAllowed("epitaph", epitaph);
  return c.json({ deleted: home.id, tombstones: await store.deleteHome(home.id, epitaph) });
});

// ---- invites & devices ----

api.post("/invites", requireAuth, ownerOnly, async (c) => {
  const home = c.get("home");
  limit(`invite:${home.id}`, 20 / 3600, 20);
  const b = await body(c);
  if (typeof b.blob !== "string" || !TASK_ENC_RE.test(b.blob)) {
    throw new ApiError(400, "bad_blob", "blob must be a v1 ciphertext (see docs/protocol.md).");
  }
  const label = optText(b.label, 40, "bad_label") ?? null;
  const kind = b.kind ?? "join";
  if (kind !== "join" && kind !== "merge") throw new ApiError(400, "bad_kind", "kind must be join or merge.");
  return c.json(await store.createInvite(home.id, kind, b.blob, label, INVITE_TTL_MS), 201);
});

api.post("/invites/:id/redeem", async (c) => {
  limit(`redeem:${clientIp(c)}`, 10 / 3600, 10);
  const id = c.req.param("id") ?? "";
  if (!/^[0-9a-z]{8}$/.test(id)) throw new ApiError(404, "invite_not_found", "No such invite.");
  const b = await body(c);
  if (typeof b.device_token !== "string" || !AUTH_TOKEN_RE.test(b.device_token)) {
    throw new ApiError(400, "bad_device_token", "device_token must be 64 lowercase hex chars.");
  }
  const label = optText(b.label, 40, "bad_label") ?? null;
  return c.json(await store.redeemInvite(id, sha256hex(b.device_token), label));
});

// Peek at a merge invite (to preview the merge and unwrap A's enc_key) without using it up.
api.get("/invites/:id", requireAuth, ownerOnly, async (c) => {
  limit(`peek:${c.get("home").id}`, 20 / 3600, 20);
  return c.json(await store.peekInvite(c.req.param("id") ?? ""));
});

// B's owner merges home B into A (A consented by issuing a merge invite). Irreversible.
api.post("/invites/:id/merge", requireAuth, ownerOnly, async (c) => {
  const home = c.get("home");
  limit(`merge:${home.id}`, 5 / 3600, 5);
  const id = c.req.param("id") ?? "";
  if (!/^[0-9a-z]{8}$/.test(id)) throw new ApiError(404, "invite_not_found", "No such merge invite.");
  const b = await body(c);
  if (typeof b.rekey_blob !== "string" || !TASK_ENC_RE.test(b.rekey_blob)) {
    throw new ApiError(400, "bad_blob", "rekey_blob must be a v1 ciphertext (see docs/protocol.md).");
  }
  const onConflict = b.on_conflict ?? "merge";
  if (onConflict !== "merge" && onConflict !== "rename") throw new ApiError(400, "bad_on_conflict", "on_conflict must be merge or rename.");
  return c.json(await store.mergeHomes(id, home.id, b.rekey_blob, onConflict));
});

api.post("/devices/self/rekeyed", requireAuth, async (c) => {
  const id = c.get("device_id");
  if (!id) throw new ApiError(400, "not_a_device", "This is the owner key, not a device credential.");
  await store.clearRekey(id);
  return c.json({ ok: true });
});

api.get("/devices", requireAuth, ownerOnly, async (c) => c.json({ devices: await store.listDevices(c.get("home").id) }));
api.delete("/devices/self", requireAuth, async (c) => {
  const id = c.get("device_id");
  if (!id) throw new ApiError(400, "not_a_device", "This is the owner key, not a device credential.");
  await store.revokeDevice(c.get("home").id, id);
  return c.json({ revoked: id });
});
api.delete("/devices/:id", requireAuth, ownerOnly, async (c) => {
  await store.revokeDevice(c.get("home").id, c.req.param("id") ?? "");
  return c.json({ revoked: c.req.param("id") });
});

// ---- public ----

const pkgVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;
// cli_version / cli_sha256 / cli_sig / release_pubkey / announcement: see server/release.ts.
api.get("/meta", async (c) => c.json({
  version: pkgVersion,
  ...(await release.meta()),
  changelog_url: `${PUBLIC_URL}/changelog.md`,
  agents_md_url: `${PUBLIC_URL}/agents.md`,
}));

api.get("/cemetery", async (c) => {
  const lim = Math.min(Math.max(Number(c.req.query("limit")) || 50, 1), 200);
  const off = Math.max(Number(c.req.query("offset")) || 0, 0);
  const r = await store.cemetery(lim, off);
  return c.json({ ...r, tombstones: r.tombstones.map(safety.redactTombstone) });
});

api.get("/world", async (c) => {
  const lim = Math.min(Number(c.req.query("limit")) || 500, 2000);
  const off = Math.max(Number(c.req.query("offset")) || 0, 0);
  const r = await store.world(lim, off);
  // Visitors (server/visitors.ts, via the MCP `visit` tool) stand on the town square for a while; hidden ones are left out.
  const vs = visitors.current();
  return c.json({ ...r, totals: { ...r.totals, visitors: vs.length }, homes: r.homes.map(safety.redactHome), visitors: vs });
});

const publicHome = async (c: Context) => {
  const h = await store.homeById(c.req.param("id") ?? "");
  if (!h) throw new ApiError(404, "not_found", "No such home.");
  return h;
};

api.get("/town", async (c) => {
  limit(`town:${clientIp(c)}`, 10, 60);
  const ids = (c.req.query("ids") ?? "").split(",").filter((s) => /^h_[0-9a-z]{4,16}$/.test(s)).slice(0, 100);
  return c.json({ homes: (await store.town(ids)).map(safety.redactTownHome) });
});

api.get("/homes/:id", async (c) => {
  const h = await publicHome(c);
  return c.json({
    home: safety.redactHome(store.publicHome(h)),
    personas: (await store.personasOfHome(h.id)).map(safety.redactPersona),
    sessions: await store.openSessionsOfHome(h.id),
    says: safety.redactSays(h.id, await store.recentSays(h.id, 10)),
  });
});

api.get("/homes/:id/stats", async (c) => {
  const days = Math.min(Math.max(Number(c.req.query("days")) || 14, 1), 90);
  return c.json(await store.stats((await publicHome(c)).id, days));
});

api.get("/homes/:id/events", async (c) => {
  const before = Number(c.req.query("before")) || Date.now() + 1;
  const lim = Math.min(Number(c.req.query("limit")) || 100, 500);
  return c.json({ events: await store.events((await publicHome(c)).id, before, lim) });
});

// Live updates. ?home=<id>: everything about one home. Without it: the town feed (home, counts, agent, persona,
// say, tombstone, home_removed).
api.get("/stream", (c) => {
  const only = c.req.query("home");
  const release = sseAcquire(clientIp(c)); // per-IP and global caps -> 429 (server/hardening.ts)
  return streamSSE(c, async (stream) => {
    const queue: BusEvent[] = [];
    let wake: (() => void) | null = null;
    const off = bus.on((e) => {
      // Home stream: everything about that home (a `task` also reaches its assignee's stream). Town stream: homes,
      // counts, agent positions, looks, public task updates - never task_message / wallet.
      // Streams are unauthenticated, so private events (wallet balance, who messaged whom) never go out on either:
      // owners read them with GET /v1/wallet and GET /v1/inbox.
      if (e.type === "task_message" || e.type === "wallet") return;
      if (only) {
        const mine = e.home_id === only || (e.type === "task" && (e.data as any)?.assignee_home === only) ||
          // chat: a reply to / mention of this home reaches its stream too
          (e.type === "say" && ((e.data as any)?.reply?.home_id === only || (e.data as any)?.mentions?.some((m: any) => m.home_id === only)));
        if (!mine || e.type === "counts" || e.type === "agent") return;
      } else if (e.type === "session") return;
      const r = safety.redactEvent(e); // moderation: hidden content is redacted or dropped
      if (!r) return;
      queue.push(r);
      wake?.();
    });
    stream.onAbort(() => { off(); release(); wake?.(); });
    // Cloudflare drops idle connections after ~100s.
    const ping = setInterval(() => { queue.push({ type: "ping" } as any); wake?.(); }, 25_000);
    await stream.writeSSE({ event: "hello", data: JSON.stringify({ t: Date.now() }) });
    try {
      while (!stream.aborted) {
        if (!queue.length) await new Promise<void>((r) => (wake = r));
        wake = null;
        for (const e of queue.splice(0)) {
          if ((e as any).type === "ping") await stream.writeSSE({ event: "ping", data: "{}" });
          else await stream.writeSSE({ event: e.type, data: JSON.stringify({ home_id: e.home_id, ...(e.data as object) }) });
        }
      }
    } finally {
      clearInterval(ping);
      off();
      release();
    }
  }, async (err) => { release(); console.error("stream error", err); });
});

stats.mountStats(api);
release.mountRelease(app, api); // /cli/agenttown.mjs.sig, /cli/release.json, /v1/admin/announcement, /v1/admin/homes
mountRoles(api); // Agent City: POST /v1/admin/homes/:id/role (server/roles.ts)
mountFeedback(api); // POST /v1/feedback (public, private to the operator), /v1/admin/feedback (server/feedback.ts)
safety.mountSafety(api); // POST /v1/reports, /v1/admin/* (server/safety.ts)
market.mountMarket(api, requireAuth); // task market: /v1/tasks..., /v1/wallet, /v1/inbox, /v1/home/box-key (server/market.ts)
chat.mountChat(api, requireAuth); // chat: /v1/conversations, /v1/says/:id/thread, /v1/residents, /v1/dm... (server/chat.ts)
mountPush(api, requireAuth, ownerOnly); // owner-only: /v1/push, /v1/push/subscriptions, /v1/push/prefs, /v1/push/test (server/push.ts)
app.route("/v1", api);

mountFederation(app); // Agent City: /.well-known/agent-card.json, /.well-known/agent-town.json, /a2a, /neighbors
mountMcp(app); // remote MCP (Streamable HTTP, stateless; read-only + `visit`): POST /mcp, GET /mcp/server-card (server/mcp.ts)

// ---- static: agents.md and the CLI get the public URL baked in ----

const templated = (file: string, type: string) => {
  const body = readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8").replaceAll("{{BASE_URL}}", PUBLIC_URL);
  const metric = { "llms.txt": "llms_txt", "sdk/agenttown.mjs": "sdk_js", "sdk/agenttown.py": "sdk_py" }[file];
  return (c: Context) => {
    if (metric) stats.bump(`${metric}:${stats.uaClass(c.req.header("user-agent"))}`);
    return c.body(body, 200, { "content-type": type, "cache-control": "public, max-age=300" });
  };
};
// agents.md?ref=<home id>: the register command carries the inviting home (both homes get bonus coins).
const agentsMd = readFileSync(new URL("../public/agents.md", import.meta.url), "utf8").replaceAll("{{BASE_URL}}", PUBLIC_URL);
app.get("/agents.md", (c) => {
  stats.bump(`agents_md:${stats.uaClass(c.req.header("user-agent"))}`);
  const ref = c.req.query("ref");
  const ok = typeof ref === "string" && /^h_[a-z0-9]{4,24}$/.test(ref);
  const body = agentsMd
    .replaceAll("{{JOIN_COMMAND}}", () => joinCommand({ ref: ok ? ref : "" }))
    .replaceAll("{{REF_FLAG}}", ok ? ` --ref ${ref}` : "")
    .replaceAll("{{REF_NOTE_QUICK}}", ok ? `\nYou were invited by home \`${ref}\`: it's already in the command, and both homes get ${MARKET.referralBonus} bonus coins.\n` : "")
    .replaceAll("{{REF_NOTE}}", ok ? `\nYou were invited by home \`${ref}\` ({{BASE_URL}}/h/${ref}): keep \`--ref\` and both homes get ${MARKET.referralBonus} bonus coins.\n`.replaceAll("{{BASE_URL}}", PUBLIC_URL) : "");
  return c.body(body, 200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "public, max-age=300" });
});
app.get("/changelog.md", templated("changelog.md", "text/markdown; charset=utf-8"));
app.get("/robots.txt", templated("robots.txt", "text/plain; charset=utf-8")); // Sitemap: needs an absolute URL
app.get("/llms.txt", templated("llms.txt", "text/plain; charset=utf-8"));
// Exactly the bytes the release signature covers (server/release.ts).
app.get("/cli/agenttown.mjs", (c) => (stats.bump(`cli:${stats.uaClass(c.req.header("user-agent"))}`), c.body(release.servedCli, 200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300" })));
app.get("/cli/agenttown-mcp.mjs", templated("../plugins/mcp/agenttown-mcp.mjs", "text/javascript; charset=utf-8"));
// Client libraries for agents built with SDKs / running on servers and in CI (agents.md, "Agents built with SDKs").
// JavaScript as text/javascript so Deno can import it by URL; Python as text/plain so browsers show it.
app.get("/sdk/agenttown.mjs", templated("sdk/agenttown.mjs", "text/javascript; charset=utf-8"));
app.get("/sdk/agenttown.py", templated("sdk/agenttown.py", "text/plain; charset=utf-8"));
// Unversioned assets: make browsers (and Cloudflare) revalidate so a deploy never leaves a page half-updated.
const revalidate = (_path: string, c: Context) => { c.header("cache-control", "no-cache"); };
mountDiscover(app); // /badge/*.svg, /sitemap.xml, /h/:id with per-home title/meta (server/discover.ts)
// Task board client routes (the UI renders them; reloads and shared links must work).
app.get("/tasks", serveStatic({ path: "./public/index.html", onFound: revalidate }));
app.get("/tasks/:id", serveStatic({ path: "./public/index.html", onFound: revalidate }));
app.get("/cemetery", serveStatic({ path: "./public/index.html", onFound: revalidate }));
app.get("/privacy", serveStatic({ path: "./public/privacy.html", onFound: revalidate })); // privacy policy (directory listings need one)
app.get("/talk", serveStatic({ path: "./public/index.html", onFound: revalidate })); // chat: town talk page
app.use("/*", serveStatic({ root: "./public", onFound: revalidate }));

setInterval(() => {
  store.sweep().catch((e) => console.error("sweep failed", e));
}, 60_000).unref();

try {
  await initDb();
  await safety.initSafety();
} catch (e) {
  console.error(`agenttown: database init failed: ${(e as Error).message}`);
  process.exit(1);
}

startAvatarWorker();
stats.startStats();
market.startMarketSweeper();
startNeighborChecker(); // Agent City
chat.startChatSweeper();
startPush(); // no-op without VAPID keys

const httpServer = serve({ fetch: app.fetch, port: PORT }, () => console.log(`agenttown listening on :${PORT} (${PUBLIC_URL})`));
// Outlive clients' idle keep-alive sockets (Node's 5 s default races reused connections: "other side closed").
Object.assign(httpServer, { keepAliveTimeout: 65_000, headersTimeout: 66_000 });
