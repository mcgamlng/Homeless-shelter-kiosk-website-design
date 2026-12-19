import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { mock } from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-day-"));
process.env.DATABASE_PATH = path.join(dir, "day.sqlite");
mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 12, 8).getTime() });
const repo = await import("../server/repository.js");
const { db, getDatabasePath } = await import("../server/db.js");
try {
  assert.equal(getDatabasePath(), process.env.DATABASE_PATH);
  const ids = ["Test showers", "Test laundry", "Test desks", "Test calls"].map(
    (name) =>
      repo.createActivity({
        name,
        capacity: 4,
        time_limit_enabled: true,
        duration_minutes: 15,
        active: true
      }).id
  );
  function bytes() {
    db.pragma("wal_checkpoint(TRUNCATE)");
    return fs.statSync(process.env.DATABASE_PATH).size;
  }
  const base = bytes();
  const times = [];
  for (let i = 0; i < 200; i++) {
    if (process.argv.includes("--staggered")) mock.timers.tick(120000);
    const start = performance.now();
    repo.createCheckIn({
      activityIds: [ids[i % 4], ids[(i + 1) % 4]],
      language: "en",
      signIn: {
        mode: "auto",
        firstName: "Guest" + String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26)),
        lastName: "Example"
      }
    });
    times.push(performance.now() - start);
    if (i % 50 === 49) console.log(i + 1, "last write ms", times.at(-1));
  }
  const original = repo.getDashboardData().scheduledItems;
  validate(original);
  const repair = performance.now();
  if (process.argv.includes("--staggered")) {
    // With no staff completions, 400 waiting appointments cannot all move into the last hour.
    assert.throws(() => repo.rebalanceActiveWaitingSchedule(), { status: 409 });
    assert.deepEqual(repo.getDashboardData().scheduledItems, original);
    console.log("Over-capacity repack declined, original schedule retained");
  } else {
    repo.rebalanceActiveWaitingSchedule();
  }
  console.log("repack ms", performance.now() - repair);
  const read = performance.now();
  const data = repo.getDashboardData();
  const json = JSON.stringify(data);
  console.log("dashboard ms", performance.now() - read, "bytes", Buffer.byteLength(json));
  assert.equal(data.scheduledItems.length, 400);
  assert.equal(data.activeCheckIns.length, 200);
  function validate(items) {
    const ends = new Map();
    for (const item of [...items].sort(
      (a, b) => Date.parse(a.scheduled_start) - Date.parse(b.scheduled_start)
    )) {
      const start = Date.parse(item.scheduled_start);
      const end = Date.parse(item.scheduled_end);
      assert.equal(end - start, 900000);
      assert(item.room_number >= 1 && item.room_number <= 4);
      for (const key of ["guest/" + item.guest_id, item.activity_id + "/" + item.room_number]) {
        assert(!ends.has(key) || start >= ends.get(key), "Overlap: " + key);
        ends.set(key, end);
      }
    }
  }
  validate(data.scheduledItems);
  assert.equal(new Set(data.scheduledItems.map((item) => item.guest_id)).size, 200);
  times.sort((a, b) => a - b);
  console.log({
    p95: times[189],
    max: times[199],
    base,
    growth: bytes() - base,
    rss: process.memoryUsage().rss
  });
  const reset = performance.now();
  assert.equal(repo.resetDailyData().activeCheckIns.length, 0);
  console.log("daily clear ms", performance.now() - reset);
  assert.equal(db.prepare("SELECT count(*) AS n FROM check_ins").get().n, 200);
  assert.equal(db.pragma("quick_check", { simple: true }), "ok");
} finally {
  db.close();
  mock.timers.reset();
  fs.rmSync(dir, { recursive: true, force: true });
}
