import { execFile } from "node:child_process";
import { join } from "node:path";
import { ensureTaskRuntime } from "./task-runtime";
import { readOptionalJson } from "./spool-publish";
import { TaskSubmissionError } from "./task-submission";
import { applicationPaths } from "./application-paths";

const engine = () => join(applicationPaths().resources, process.platform === "win32" ? "spool-engine.exe" : "spool-engine");
export async function scheduleEngine(root: string, input: unknown): Promise<unknown> {
  const binary = engine();
  return new Promise((resolve, reject) => {
    const child = execFile(binary, ["--root", root, "schedules"], {
      windowsHide: true, timeout: 15000, maxBuffer: 20 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) { console.error("Scheduled-task engine failed:", error, stderr); reject(new TaskSubmissionError("Scheduled tasks could not be loaded. Check the server log.", 503)); return; }
      try {
        const value = JSON.parse(stdout);
        if (typeof value?.error === "string") reject(new TaskSubmissionError(value.error, value.status ?? 400));
        else resolve(value);
      } catch (error) { reject(error); }
    });
    child.stdin?.on("error", reject);
    child.stdin?.end(JSON.stringify(input));
  });
}

export async function ensureScheduleRuntime(root: string) {
  await ensureTaskRuntime(root, engine());
  const error = await scheduleRuntimeError(root);
  if (error) throw new TaskSubmissionError(error, 503);
}
export async function scheduleRuntimeError(root: string): Promise<string | null> {
  const capability = await readOptionalJson(join(root, "controls", "capabilities.json")) as {
    updatedAt?: string; schedulesVersion?: number; pid?: number;
  } | undefined;
  const age = Date.now() - Date.parse(capability?.updatedAt ?? "");
  let live = false;
  if (Number.isSafeInteger(capability?.pid) && capability!.pid! > 0) {
    try { process.kill(capability!.pid!, 0); live = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
  if (!live || !Number.isFinite(age) || age < 0 || age >= 12000 || capability?.schedulesVersion !== 1)
    return "Scheduled execution needs a responsive, updated Spool daemon. Existing agents have not been stopped. Update the daemon when they finish, then retry.";
  return null;
}
