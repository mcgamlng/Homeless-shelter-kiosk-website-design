import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import dotenv from "dotenv";

const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: "inherit" });
const unit = "listening-house.service";
const get = (key) =>
  execFileSync("systemctl", ["show", unit, "-p", key, "--value"], { encoding: "utf8" }).trim();
if (
  process.platform !== "linux" ||
  !get("WorkingDirectory") ||
  fs.realpathSync(get("WorkingDirectory")) !== fs.realpathSync(".")
) {
  throw Error("Run from the installed service directory on the Pi.");
}
const env = fs.existsSync(".env") ? dotenv.parse(fs.readFileSync(".env")) : {};
const file = fs.realpathSync(env.DATABASE_PATH || "data/listening-house.sqlite");
const port = Number(env.PORT || 3000);
function verifyOpen() {
  const group = get("ControlGroup");
  if (!group || group === "/") throw Error("Kiosk service must be running.");
  const pids = fs
    .readFileSync(path.join("/sys/fs/cgroup", group, "cgroup.procs"), "utf8")
    .trim()
    .split(/\s+/);
  const open = pids.some((pid) => {
    try {
      const dir = "/proc/" + pid + "/fd";
      return fs.readdirSync(dir).some((fd) => {
        try {
          return fs.readlinkSync(path.join(dir, fd)) === file;
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  });
  if (!open)
    throw Error("Could not confirm live database. Check service account and database path.");
}
verifyOpen();
run("free", "-h");
run("df", "-h", ".", file);
run("node", "--version");
run("git", "log", "-1", "--oneline");
// Validating a sudo timestamp can prompt even when the restart is allowed.
try {
  execFileSync("sudo", ["-n", "-l", "systemctl", "restart", unit], {stdio: "ignore"});
} catch {
  throw Error("Cannot confirm permission to restart listening-house.service. Ask the Pi administrator to check sudo permissions.");
}
const db = new Database(file, { readonly: true, fileMustExist: true });
const backupDir = fs.mkdtempSync(path.join(process.env.HOME, "listening-house-backup-"));
const backup = path.join(backupDir, "kiosk.sqlite");
await db.backup(backup);
db.close();
console.log("Private backup", backup);
const copy = new Database(backup, { readonly: true });
if (copy.pragma("quick_check", { simple: true }) !== "ok")
  throw Error("Backup integrity check failed");
const count = (source) => source.prepare("SELECT count(*) AS n FROM check_ins").get().n;
const before = count(copy);
console.log({
  checkIns: before,
  backupBytes: fs.statSync(backup).size,
  databaseBytes: fs.statSync(file).size,
  walBytes: fs.existsSync(file + "-wal") ? fs.statSync(file + "-wal").size : 0
});
if (
  copy.prepare("SELECT value FROM settings WHERE key='yearly_data_deletion_enabled'").get()
    ?.value === "1"
) {
  console.warn("Scheduled deletion is enabled. Review its date before restarting.");
  process.exit(1);
}
copy.close();
run("npm", "install", "--include=dev", "--no-audit", "--no-fund");
run("npm", "test");
run("npm", "run", "build");
const start = performance.now();
run("sudo", "-n", "systemctl", "restart", unit);
let healthy = false;
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch("http://127.0.0.1:" + port + "/api/health", {
      signal: AbortSignal.timeout(2000)
    });
    if (r.ok) {
      healthy = true;
      break;
    }
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
if (!healthy) throw Error("Health check failed. Check journalctl -u listening-house.service -n 50");
console.log("Restart to healthy (seconds)", (performance.now() - start) / 1000);
run("systemctl", "is-active", unit);
verifyOpen();
const after = new Database(file, { readonly: true });
if (count(after) < before) throw Error("Record count fell. Preserve backup for review.");
console.log("Check-ins after restart", count(after), "Service memory bytes", get("MemoryCurrent"));
after.close();
