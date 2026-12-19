import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// Compare local Sundays as calendar dates so daylight saving cannot skip a cycle.
export function sunday(date) {
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate() - date.getDay()))
    .toISOString()
    .slice(0, 10);
}

export function scheduledCheck({ now, previous, git, deploy, save }) {
  const week = sunday(now);
  if (previous && Date.parse(week) - Date.parse(previous.week) < 14 * 86400000) return "Not due";
  if (git("branch", "--show-current") !== "main") throw Error("Expected main branch");
  git("fetch", "origin", "main");
  const target = git("rev-parse", "FETCH_HEAD");
  if (git("rev-parse", "HEAD") !== target) git("merge", "--ff-only", target);
  if (git("rev-parse", "HEAD") !== target) throw Error("Local version differs from origin/main");
  if (previous?.commit !== target) deploy();
  save({ week, commit: target, checked: now.toISOString() });
  return "Checked " + target;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = "data/auto-update.json";
  const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  console.log(
    scheduledCheck({
      now: new Date(),
      previous,
      git: (...args) => execFileSync("git", args, { encoding: "utf8", timeout: 120000 }).trim(),
      deploy: () =>
        execFileSync(process.execPath, ["scripts/raspberry-pi/check-update.mjs"], {
          stdio: "inherit"
        }),
      save: (state) => {
        fs.mkdirSync("data", { recursive: true });
        fs.writeFileSync(file + ".tmp", JSON.stringify(state));
        fs.renameSync(file + ".tmp", file);
      }
    })
  );
}
