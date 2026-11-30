import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBackendFixture } from "./protocol-fixture.mjs";

test("native provider chat needs no runner registration and retries publish only once", { timeout: 30000 }, async t => {
  const data = await mkdtemp(join(tmpdir(), "spool-provider-chat-")), root = join(data, "project");
  for (const folder of ["agents", "controls", "queues/incoming", "queues/in_progress", "queues/completed", "queues/failed"])
    await mkdir(join(root, folder), { recursive: true });
  await writeFile(join(root, "agents", "reviewer.md"), "Isolated fixture. Do not execute a provider.");
  await writeFile(join(root, "spool.json"), JSON.stringify({
    copilotProviders: { reviewer: { command: process.execPath, args: [], workingDirectory: "/spool/local" } },
  }));
  await writeFile(join(data, "projects.json"), JSON.stringify({ version: 1,
    projects: [{ id: "fixture", name: "Fixture", root }] }));
  const backend = startBackendFixture(data);
  t.after(async () => { await backend.stop(); await rm(data, { recursive: true, force: true }); });
  await backend.ready;
  const legacy = join(root, ".runner", "automation", "spool-runners.json");
  await mkdir(join(root, ".runner", "automation"), { recursive: true });
  for (const state of ["missing", "stale", "invalid"]) {
    await writeFile(join(root, "controls", "capabilities.json"), JSON.stringify({
      version: 1, taskControl: true, updatedAt: new Date().toISOString(),
    }));
    if (state === "missing") await rm(legacy, { force: true });
    else await writeFile(legacy, state === "invalid" ? "obsolete invalid JSON"
      : JSON.stringify({ agent_workspaces: { reviewer: join(root, "unavailable") } }));
    const input = { requestId: randomUUID(), agent: "reviewer", title: "Native chat",
      prompt: `Exact ${state} prompt.\nNo wrapper or repository preparation.` };
    const response = await backend.request("/api/projects/fixture/tasks", "POST", JSON.stringify(input));
    assert.equal(response.status, 201, JSON.stringify(response));
    assert.deepEqual((await backend.request("/api/projects/fixture/tasks", "POST", JSON.stringify(input))).body,
      response.body);
    const task = JSON.parse(await readFile(join(root, "queues", "incoming", `${response.body.id}.json`), "utf8"));
    assert.equal(task.workspace, null);
    assert.equal(task.prompt, input.prompt);
    assert.equal(task.session_id, null);
  }
  assert.equal((await readdir(join(root, "queues", "incoming"))).length, 3);
});
