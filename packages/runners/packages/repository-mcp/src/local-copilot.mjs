import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { serveNativeAutopilot } from "./copilot-autopilot.mjs";

export async function serveLocalCopilot(argv) {
  const [program, ...args] = argv;
  if (!path.isAbsolute(program || "") || !fs.statSync(program).isFile())
    throw new Error("Local provider requires an existing absolute CLI executable");
  const role = process.env.SPOOL_AGENT_INSTRUCTIONS;
  if (role && (!path.isAbsolute(role) || !fs.statSync(role).isFile()))
    throw new Error("Local provider role instructions are unavailable");
  const input = new PassThrough();
  const lines = createInterface({ input: process.stdin });
  lines.on("line", line => {
    let request;
    try {
      request = JSON.parse(line);
      if (["session/new", "session/load"].includes(request.method)) {
        if (request.params?.cwd !== "/spool/local")
          throw new Error("Local provider workspace identity does not match");
        request.params.cwd = process.cwd();
      }
      input.write(JSON.stringify(request) + "\n");
    } catch (error) {
      if (request?.id !== undefined)
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id,
          error: { code: -32602, message: error.message } }) + "\n");
      else process.stderr.write(error.message + "\n");
      lines.close();
    }
  });
  lines.once("close", () => input.end());
  if (role) {
    await serveNativeAutopilot([program, ...args, "--allow-all"], { local: true, input });
  } else {
    const child = spawn(program, [...args, "--allow-all"], {
      cwd: process.cwd(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    input.pipe(child.stdin);
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
    child.stdin.on("error", error => {
      if (error.code !== "EPIPE") process.stderr.write(error.message + "\n");
      lines.close();
    });
    try { process.exitCode = await closed; }
    finally { lines.close(); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await serveLocalCopilot(process.argv.slice(2));
