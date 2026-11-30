import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function runnerEngine() {
  if (process.env.SPOOL_RUNNER_ENGINE) return process.env.SPOOL_RUNNER_ENGINE;
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const relative of [`../../spool-engine${suffix}`, `../../../target/debug/spool${suffix}`,
    `../../../target/release/spool${suffix}`]) {
    const file = fileURLToPath(new URL(relative, import.meta.url));
    if (existsSync(file)) return file;
  }
  throw new Error("The native Spool engine is missing. Build the engine before starting scheduled tasks.");
}
