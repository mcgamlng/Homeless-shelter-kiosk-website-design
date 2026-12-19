import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("capacity controls concurrent use separately from daily limits and survives edits", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cap-"));
  process.env.DATABASE_PATH = path.join(dir, "test.sqlite");
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 12, 14, 0).getTime() });
  const repo = await import("../server/repository.js");
  const { db } = await import("../server/db.js");
  try {
    const beds = repo.getActivities().find((a) => a.name === "Beds");
    assert.equal(beds.capacity, 5);
    const book = (id, firstName) =>
      repo.createCheckIn({
        activityIds: [id],
        language: "en",
        signIn: { mode: "auto", firstName, lastName: "Example" }
      }).items[0];
    const start = (item) => repo.updateScheduledItemStatus(item.id, "In Progress");
    const guests = ["One", "Two", "Three", "Four", "Five", "Six"].map((name) =>
      book(beds.id, name)
    );
    assert.deepEqual(
      guests.slice(0, 5).map((item) => start(item).room_number),
      [1, 2, 3, 4, 5]
    );
    assert.throws(() => start(guests[5]), /busy/);
    assert.throws(() => repo.updateActivity(beds.id, { capacity: 4 }), /Finish/);
    repo.updateScheduledItemStatus(guests[2].id, "Completed");
    assert.equal(start(guests[5]).room_number, 3);
    assert.equal(repo.updateActivity(beds.id, { capacity: 7 }).daily_limit, 12);
    assert.equal(start(book(beds.id, "Seven")).room_number, 6);
    const timed = repo.createActivity({
      name: "Workstation",
      capacity: 2,
      time_limit_enabled: true,
      duration_minutes: 30,
      active: true
    });
    const bookings = ["Eight", "Nine", "Ten"].map((name) => book(timed.id, name));
    assert.equal(bookings[0].scheduled_start, bookings[1].scheduled_start);
    assert.equal(bookings[2].scheduled_start, bookings[0].scheduled_end);
    repo.updateActivity(timed.id, { capacity: 3 });
    assert.equal(
      repo.getCheckIn(bookings[2].check_in_id).items[0].scheduled_start,
      bookings[0].scheduled_start
    );
    assert.throws(() => repo.updateActivity(timed.id, { capacity: 1.5 }), /whole number/);
    assert.equal(repo.getActivities().find((a) => a.id === timed.id).capacity, 3);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
