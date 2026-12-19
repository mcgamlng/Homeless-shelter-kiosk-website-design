import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("four independent shower timers, queue, release and workday closing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-shower-"));
  process.env.DATABASE_PATH = path.join(dir, "test.sqlite");
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 12, 15, 30).getTime() });
  const repo = await import("../server/repository.js");
  const { db } = await import("../server/db.js");
  try {
    const shower = () => repo.getActivities({ checkSlots: true }).find((a) => a.name === "Showers");
    assert.equal(shower().effective_end, "16:00");
    assert.equal(shower().is_unavailable, false);
    const book = (firstName) =>
      repo.createCheckIn({
        activityIds: [shower().id],
        language: "en",
        signIn: { mode: "sign_up", firstName, lastName: "Guest" }
      });
    const result = book("First");
    const start = (entry) => repo.updateScheduledItemStatus(entry.items[0].id, "In Progress");
    const first = start(result);
    const second = book("Second");
    const third = book("Third");
    const fourth = book("Fourth");
    assert.deepEqual(
      [
        first.room_number,
        second.items[0].room_number,
        third.items[0].room_number,
        fourth.items[0].room_number
      ],
      [1, 2, 3, 4]
    );
    assert.equal(new Date(result.items[0].scheduled_end).getHours(), 16);
    assert.equal(shower().is_unavailable, true);
    repo.updateSettings({ workday_end: "17:00" });
    assert.equal(shower().is_unavailable, false);
    t.mock.timers.tick(63000);
    const running = [first, start(second), start(third), start(fourth)];
    const fifth = book("Fifth");
    assert.equal(fifth.items[0].scheduled_start, first.scheduled_end);
    assert.throws(() => start(fifth), /busy/);
    const verify = (entry) => {
      const saved = repo.getCheckIn(entry.check_in_id).items[0];
      assert.equal(saved.scheduled_end, entry.scheduled_end);
      assert.equal(saved.scheduled_start, entry.scheduled_start);
      assert.equal(Date.parse(saved.scheduled_end) - Date.parse(saved.scheduled_start), 1800000);
    };
    running.forEach(verify);
    repo.updateScheduledItemStatus(running[2].id, "Completed");
    assert.equal(repo.getCheckIn(fifth.items[0].check_in_id).items[0].room_number, 3);
    assert.equal(start(fifth).room_number, 3);
    [first, running[1], running[3]].forEach(verify);
    t.mock.timers.tick(65 * 60000);
    assert.equal(shower().is_unavailable, true);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
