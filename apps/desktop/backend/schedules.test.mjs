import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { startBackendFixture } from "./protocol-fixture.mjs";

test("packaged schedules use the native queue, preserve history, and reject old graph APIs", { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "spool-schedules-api-")), project = join(root, "project");
  for (const folder of ["agents", "controls", "queues/incoming", "queues/in_progress", "queues/completed", "queues/failed"])
    await mkdir(join(project, folder), { recursive: true });
  await writeFile(join(project, "agents", "research.md"), "Fixture. Never execute a provider.");
  await writeFile(join(root, "projects.json"), JSON.stringify({ version: 1,
    projects: [{ id: "fixture", name: "Fixture", root: project }] }));
  const capability = async schedulesVersion => writeFile(join(project, "controls", "capabilities.json"), JSON.stringify({
    version: 1, pid: process.pid, updatedAt: new Date().toISOString(), taskControl: true, interactive: true, schedulesVersion,
  }));
  await capability(1);
  const backend = startBackendFixture(root);
  t.after(async () => { await backend.stop(); await rm(root, { recursive: true, force: true }); });
  await backend.ready;
  const { request } = backend, url = "/api/projects/fixture/schedules";
  assert.equal((await request("/api/desktop/page?path=/fixture/schedules")).body.page.kind, "schedules");
  assert.equal((await request("/api/desktop/page?path=/fixture/runners/old")).body.redirect, "/fixture/schedules");
  assert.equal((await request("/api/projects/fixture/runners")).status, 404);
  assert.deepEqual((await request(url)).body.schedules, []);
  const draft = { name: "Morning research", agent: "research", prompt: "Exact prompt.\nKeep its wording.",
    workspace: project, enabled: true, timing: { kind: "manual" } };
  const create = { operation: "create", requestId: randomUUID(), draft };
  const saved = await request(url, "POST", JSON.stringify(create));
  assert.equal(saved.status, 201, JSON.stringify(saved));
  assert.deepEqual((await request(url, "POST", JSON.stringify(create))).body, saved.body);
  const schedule = saved.body.schedule;
  const run = { operation: "run", id: schedule.id, requestId: randomUUID() };
  const queued = await request(url, "POST", JSON.stringify(run));
  assert.equal(queued.status, 202, JSON.stringify(queued));
  assert.deepEqual((await request(url, "POST", JSON.stringify(run))).body, queued.body);
  assert.equal((await readdir(join(project, "queues", "incoming"))).length, 1);
  const taskFile = join(project, "queues", "incoming", `${queued.body.taskId}.json`);
  const task = JSON.parse(await readFile(taskFile, "utf8"));
  assert.equal(task.prompt, draft.prompt);
  assert.equal(task.workspace, project);
  assert.equal(task.session_id, null);
  assert.equal((await request(url)).body.schedules[0].runs[0].status, "incoming");
  assert.equal((await request(url, "POST", JSON.stringify({ ...run, requestId: randomUUID() }))).status, 400);
  await capability(0);
  assert.match((await request(url)).body.runtimeError, /updated Spool daemon/);
  const refused = await request(url, "POST", JSON.stringify({ ...run, requestId: randomUUID() }));
  assert.equal(refused.status, 503);
  assert.match(refused.body.error, /updated Spool daemon/);
  await capability(1);
  assert.equal((await request(url)).body.runtimeError, null);
  const paused = await request(url, "POST", JSON.stringify({ operation: "update", id: schedule.id,
    revision: schedule.revision, draft: { ...draft, enabled: false } }));
  assert.equal(paused.status, 200);
  assert.equal((await request(url, "POST", JSON.stringify({ operation: "delete", id: schedule.id, revision: schedule.revision }))).status, 400);
  const latest = (await request(url)).body.schedules[0];
  assert.equal((await request(url, "POST", JSON.stringify({ operation: "delete", id: latest.id, revision: latest.revision }))).status, 200);
  assert.deepEqual((await request(url)).body.schedules, []);
  assert.equal(JSON.parse(await readFile(taskFile, "utf8")).prompt, draft.prompt);
});
