import test from "node:test";
import assert from "node:assert/strict";
import { scheduledCheck } from "../scripts/raspberry-pi/scheduled-check.mjs";

test("Pi updater skips intervening Sunday, retries failed deployments and avoids unchanged builds", () => {
  let previous,
    head = "a",
    remote = "a",
    deploys = 0,
    fail = false,
    fetches = 0;
  function check(date) {
    return scheduledCheck({
      now: new Date(date + "T03:30:00"),
      previous,
      git: (cmd, arg) => {
        if (cmd === "branch") return "main";
        if (cmd === "fetch") fetches++;
        if (cmd === "merge") head = remote;
        if (cmd === "rev-parse") return arg === "HEAD" ? head : remote;
      },
      deploy: () => {
        deploys++;
        if (fail) throw Error("build failed");
      },
      save: (value) => (previous = value)
    });
  }
  check("2026-03-01");
  assert.equal(check("2026-03-08"), "Not due");
  assert.equal(fetches, 1);
  check("2026-03-15");
  assert.equal(deploys, 1);
  remote = "b";
  fail = true;
  assert.throws(() => check("2026-03-29"), /build failed/);
  assert.equal(previous.commit, "a");
  fail = false;
  check("2026-04-07");
  assert.equal(previous.commit, "b");
  assert.equal(deploys, 3);
  assert.equal(check("2026-04-12"), "Not due");
});
