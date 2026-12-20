import { readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";

// Explicit paths keep Node 20 from walking the running kiosk's Chromium profile.
const files = readdirSync("tests", { recursive: true, withFileTypes: false })
  .filter((name) => name.endsWith(".test.js"))
  .sort()
  .map((name) => "tests/" + name);
if (!files.length) throw new Error("No project tests found.");
execFileSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
