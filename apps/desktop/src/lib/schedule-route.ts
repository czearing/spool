import { getProjects } from "./projects";
import { scheduleEngine, ensureScheduleRuntime, scheduleRuntimeError } from "./schedule-engine";
import { TaskSubmissionError } from "./task-submission";

type Context = { params: Promise<{ project: string }> };
async function readInput(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
    throw new TaskSubmissionError("Send JSON input.", 415);
  const reader = request.body?.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 100000) { await reader.cancel(); throw new TaskSubmissionError("Scheduled-task request is too large.", 413); }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new TaskSubmissionError("Invalid JSON.", 400); }
}
export async function scheduleRoute(request: Request, { params }: Context) {
  try {
    const host = request.headers.get("host") ?? "", url = new URL(request.url);
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host))
      throw new TaskSubmissionError("Scheduled tasks require a local host.", 403);
    if (request.method !== "GET" && request.headers.get("origin") !== `${url.protocol}//${host}`)
      throw new TaskSubmissionError("Scheduled-task changes require a same-origin request.", 403);
    const { project: id } = await params;
    const project = (await getProjects()).find(row => row.id === id);
    if (!project) throw new TaskSubmissionError("Project not found.", 404);
    const input = request.method === "GET" ? { operation: "list" } : await readInput(request);
    if (request.method !== "GET") {
      if (!input || !["create", "update", "delete", "run"].includes(input.operation))
        throw new TaskSubmissionError("Unknown scheduled-task operation.", 400);
      if (input.operation === "run" || ["create", "update"].includes(input.operation) && input.draft?.enabled)
        await ensureScheduleRuntime(project.root);
    }
    let value = await scheduleEngine(project.root, input);
    if (request.method === "GET") value = { ...value as object, runtimeError: await scheduleRuntimeError(project.root) };
    return Response.json(value, {
      status: input.operation === "create" ? 201 : input.operation === "run" ? 202 : 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof TaskSubmissionError) return Response.json({ error: error.message }, { status: error.status });
    console.error("Scheduled-task request failed.", error);
    return Response.json({ error: "Scheduled-task request failed. Check the server log." }, { status: 503 });
  }
}
