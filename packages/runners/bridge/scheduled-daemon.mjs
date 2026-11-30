import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { runnerEngine } from "./engine-path.mjs";

const execute = promisify(execFile);
export async function ensureScheduledDaemon(root, launch = execute) {
  let schedules;
  try { schedules = JSON.parse(await readFile(path.join(root, "controls", "schedules.json"), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (schedules.version !== 1 || !Array.isArray(schedules.schedules)) throw new Error("Invalid scheduled-task configuration.");
  if (!schedules.schedules.some(row => row.enabled && row.timing?.kind !== "manual" || row.pending)) return;
  let capability;
  try { capability = JSON.parse(await readFile(path.join(root, "controls", "capabilities.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const age = Date.now() - Date.parse(capability?.updatedAt);
  if (Number.isSafeInteger(capability?.pid) && capability.pid > 0) {
    let live = false;
    try { process.kill(capability.pid, 0); live = true; }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    if (live) {
      if (capability.schedulesVersion === 1 && age >= 0 && age < 12000) return;
      throw new Error("Scheduled tasks need an updated, responsive daemon. Existing agents were left running.");
    }
  }
  await launch(process.env.SPOOL_AGENT_BINARY || runnerEngine(), ["--root", root, "daemon", "--detach"], {
    windowsHide: true, timeout: 15000, maxBuffer: 65536,
    env: { ...process.env, SPOOL_INTERACTIVE_ACP: "1" },
  });
}
