import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureScheduledDaemon } from "../scheduled-daemon.mjs";

test("only enabled timed schedules start a daemon and a live old daemon is never replaced", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "spool-scheduled-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "controls"));
  let launches = 0;
  const launch = async (_binary, args, options) => {
    launches++;
    assert.deepEqual(args, ["--root", root, "daemon", "--detach"]);
    assert.equal(options.windowsHide, true);
  };
  const config = rows => writeFile(path.join(root, "controls", "schedules.json"), JSON.stringify({ version: 1, schedules: rows }));
  await ensureScheduledDaemon(root, launch);
  await config([{ enabled: true, timing: { kind: "manual" } }, { enabled: false, timing: { kind: "daily" } }]);
  await ensureScheduledDaemon(root, launch);
  assert.equal(launches, 0);
  await config([{ enabled: true, timing: { kind: "daily" } }]);
  await ensureScheduledDaemon(root, launch);
  assert.equal(launches, 1);
  const capabilities = version => writeFile(path.join(root, "controls", "capabilities.json"), JSON.stringify({
    pid: process.pid, schedulesVersion: version, updatedAt: new Date().toISOString(),
  }));
  await capabilities(1);
  await ensureScheduledDaemon(root, launch);
  assert.equal(launches, 1);
  await capabilities(0);
  await assert.rejects(ensureScheduledDaemon(root, launch), /Existing agents were left running/);
  assert.equal(launches, 1);
});
