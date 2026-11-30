import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createMemoryQueue } from "../../../packages/bohemia-agent-tooling/src/index.js";
import { paperclipReviewerTasks } from "../lib/task-source.mjs";
import { runReviewer } from "../run.mjs";

async function waitFor(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail("Reviewer did not reach the expected state");
}

for (const failPreparation of [false, true]) {
  test(`discovery continues during ${failPreparation ? "failing" : "successful"} preparation without a second delivery`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "review-discovery-"));
    const config = {
      repoRoot: root, workFolder: path.join(root, ".runner", "queue"), agentId: "reviewer",
      transport: "spool", pollSeconds: 0.025, revisionSettleSeconds: 0,
    };
    const first = {
      id: "1", title: "First", repository: "repo", sourceCommit: "a".repeat(40),
      eligible: true, reasons: [], url: "https://example.test/pr/1",
    };
    const second = { ...first, id: "5973891", title: "New assignment", sourceCommit: "b".repeat(40) };
    let detected = [first], preparing = 0, lifecycle, failDiscovery = false, scans = 0;
    const release = Promise.withResolvers();
    const started = Promise.withResolvers();
    const queue = createMemoryQueue();
    const running = runReviewer(pathToFileURL(path.join(root, "run.mjs")), {
      config, queue, once: false, onLifecycle: value => { lifecycle = value; },
      taskSource: () => paperclipReviewerTasks(config, queue),
      scanAssignedPullRequests: async () => {
        scans++;
        if (failDiscovery) throw new Error("Temporary discovery failure");
        return { detected, eligible: detected };
      },
      isBusy: async () => false,
      prepareWorkspace: async ({ repoRoot, sourceCommit }) => {
        preparing++;
        lifecycle.observe({ preparation: { message: "Preparing first review" } });
        started.resolve();
        await release.promise;
        if (failPreparation) throw new Error("Install failed");
        return { repoRoot, sourceCommit, branch: "review/pr-1" };
      },
    });
    t.after(async () => {
      lifecycle?.stop();
      release.resolve();
      try { await running; }
      finally { await rm(root, { recursive: true, force: true }); }
    });
    await started.promise;
    const scannedBeforePreparation = scans;
    failDiscovery = true;
    await waitFor(() => lifecycle.status.lastError === "Temporary discovery failure");
    failDiscovery = false;
    detected = [first, second];
    await waitFor(() => lifecycle.status.pullRequests?.some(pr => pr.id === second.id));
    assert.ok(scans > scannedBeforePreparation);
    assert.equal(lifecycle.status.lastError, null);
    assert.equal(lifecycle.status.preparation.message, "Preparing first review");
    assert.equal(preparing, 1);
    assert.equal(queue.created.length, 0);
    const state = JSON.parse(await readFile(path.join(root, ".runner", "state.json"), "utf8"));
    assert.ok(state.reviewerAssignments.includes(second.id));
    assert.ok((await readdir(config.workFolder)).some(name => name.includes(`pr-${second.id}-`)));
    lifecycle.stop();
    release.resolve();
    await running;
    assert.equal(preparing, 1);
    assert.equal(queue.created.length, failPreparation ? 0 : 1);
  });
}
