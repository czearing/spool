import assert from "node:assert/strict";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startProductionApp } from "./production-app.mjs";

test("scheduled tasks can be created, run, paused, edited and deleted without a graph or feature flag", { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "spool-scheduled-ui-")), project = join(root, "project");
  let server, browser;
  t.after(async () => { await browser?.close(); await server?.close(); await rm(root, { recursive: true, force: true }); });
  for (const folder of ["agents", "controls", ".runner/automation", "queues/incoming", "queues/in_progress", "queues/completed", "queues/failed"])
    await mkdir(join(project, folder), { recursive: true });
  await writeFile(join(root, "projects.json"), JSON.stringify({ version: 1, projects: [{ id: "fixture", name: "Fixture", root: project }] }));
  await writeFile(join(project, "agents", "research.md"), "Fixture agent. Never execute.");
  const legacy = join(project, ".runner", "automation", "spool-runners.json");
  await writeFile(legacy, "{private legacy configuration remains unchanged");
  const capability = () => writeFile(join(project, "controls", "capabilities.json"), JSON.stringify({
    version: 1, pid: process.pid, interactive: true, taskControl: true, schedulesVersion: 1, updatedAt: new Date().toISOString(),
  }));
  await capability();
  server = await startProductionApp(root);
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${server.url}/#/fixture/schedules`);
  await expect(page.getByRole("heading", { name: "Scheduled tasks", exact: true })).toBeVisible();
  await expect(page.getByText(/Legacy workflow configuration was preserved/)).toBeVisible();
  await page.getByRole("button", { name: "New scheduled task", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name (required)", { exact: true }).fill("Daily research");
  await dialog.getByLabel("Prompt (required)", { exact: true }).fill("Exact scheduled prompt.\nNo wrapper or setup.");
  await dialog.getByLabel("Working folder (required)", { exact: true }).fill(project);
  await dialog.getByRole("combobox", { name: "Schedule", exact: true }).click();
  await page.getByRole("option", { name: "Manual", exact: true }).click();
  await capability();
  await dialog.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const row = page.getByRole("region", { name: "Daily research", exact: true });
  await expect(row.getByRole("heading", { name: "Daily research" })).toBeVisible();
  await row.getByRole("button", { name: "Run now", exact: true }).click();
  await expect(row.getByText("Queued or running", { exact: true })).toBeVisible();
  const files = await readdir(join(project, "queues", "incoming"));
  assert.equal(files.length, 1);
  const task = JSON.parse(await readFile(join(project, "queues", "incoming", files[0]), "utf8"));
  assert.equal(task.prompt, "Exact scheduled prompt.\nNo wrapper or setup.");
  assert.equal(task.session_id, null);
  await row.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(row.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  await dialog.getByLabel("Name (required)", { exact: true }).fill("Renamed research");
  await dialog.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const renamed = page.getByRole("region", { name: "Renamed research", exact: true });
  await renamed.getByRole("button", { name: "Delete", exact: true }).click();
  await dialog.getByRole("button", { name: "Delete scheduled task", exact: true }).click();
  await expect(page.getByText("No scheduled tasks yet.", { exact: true })).toBeVisible();
  assert.equal((await readdir(join(project, "queues", "incoming"))).length, 1, "Deleting a schedule must preserve its active task");
  const forbidden = await fetch(`${server.url}/api/projects/fixture/schedules`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "https://unrelated.example" },
    body: JSON.stringify({ operation: "delete", id: "anything", revision: "" }),
  });
  assert.equal(forbidden.status, 403);
  assert.equal(await readFile(legacy, "utf8"), "{private legacy configuration remains unchanged");
  assert.deepEqual(errors, []);
});
