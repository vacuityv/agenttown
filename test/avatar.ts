// Daily drawing limits: requests over the cap go back in the queue on the next UTC day (test DB, no server, no API).
import assert from "node:assert/strict";
import { resetTestDb } from "./test-db.ts";

process.env.MYSQL_URL = await resetTestDb();
const { db, initDb, all, run } = await import("../server/db.ts");
const { reviveDailyLimited } = await import("../server/avatar.ts");

const NOW = new Date("2026-12-24T00:00:10Z");
const TODAY = "2026-12-24", YESTERDAY = "2026-12-23", LONG_AGO = "2026-12-01";

try {
  await initDb();
  // home id -> [art_error, day of usage, dwellings that day, dwellings today]
  const cases: Record<string, [string, string | null, number, number]> = {
    h_capped: ["daily_limit", YESTERDAY, 2, 0], // comes back
    h_room: ["daily_limit", YESTERDAY, 2, 1], // one drawing left today: comes back
    h_fulltoday: ["daily_limit", YESTERDAY, 2, 2], // no room today either
    h_cappedtoday: ["daily_limit", null, 0, 2], // hit the cap today: wait for tomorrow
    h_stale: ["daily_limit", LONG_AGO, 2, 0], // forgotten look: leave it
    h_refused: ["refused", YESTERDAY, 2, 0], // not a limit
  };
  let slot = 100;
  for (const [id, [error, day, n, today]] of Object.entries(cases)) {
    await run(db(), `INSERT INTO homes (id, auth_hash, name, created_at, slot, look, art_status, art_error)
      VALUES (?, ?, ?, 1, ?, 'a tower', 'failed', ?)`, [id, id, id, slot++, error]);
    if (day) await run(db(), "INSERT INTO avatar_usage (home_id, day, dwellings) VALUES (?, ?, ?)", [id, day, n]);
    if (today) await run(db(), "INSERT INTO avatar_usage (home_id, day, dwellings) VALUES (?, ?, ?)", [id, TODAY, today]);
  }
  // Portraits have their own cap: h_stale used 3 yesterday, h_capped only used up its home looks.
  await run(db(), "INSERT INTO avatar_usage (home_id, day, count) VALUES ('h_stale', ?, 3)", [YESTERDAY]);
  for (const [id, home] of [["p_capped", "h_stale"], ["p_other", "h_capped"]]) {
    await run(db(), `INSERT INTO personas (id, home_id, name, kind, appearance, sprite_status, sprite_error, created_at)
      VALUES (?, ?, ?, 'other', 'an owl', 'failed', 'daily_limit', 1)`, [id, home, id]);
  }

  const first = await reviveDailyLimited(NOW);
  assert.deepEqual(first.dwelling.sort(), ["h_capped", "h_room"]);
  assert.deepEqual(first.sprite, ["p_capped"]);
  const pending = await all(db(), "SELECT id, art_error FROM homes WHERE art_status = 'pending' ORDER BY id");
  assert.deepEqual(pending.map((r) => [r.id, r.art_error]), [["h_capped", null], ["h_room", null]]);

  // Over the cap again today: no loop until there is room.
  await run(db(), "UPDATE homes SET art_status = 'failed', art_error = 'daily_limit' WHERE id = 'h_capped'");
  await run(db(), "INSERT INTO avatar_usage (home_id, day, dwellings) VALUES ('h_capped', ?, 2)", [TODAY]);
  assert.deepEqual((await reviveDailyLimited(NOW)).dwelling, []);
  assert.deepEqual((await reviveDailyLimited(new Date("2026-12-25T00:00:10Z"))).dwelling.sort(),
    ["h_capped", "h_cappedtoday", "h_fulltoday"]);

  console.log("avatar: all checks passed");
} finally {
  await db().end();
}
