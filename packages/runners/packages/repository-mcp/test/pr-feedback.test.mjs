import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applicableFeedback, getPrFeedback, parsePrReference } from "../src/pr-feedback.mjs";

const config = { organization: "https://dev.azure.com/example", project: "Project", repository: "repo",
  projectId: "project-id", agencyAuthorId: "agency-id", botAccounts: ["pipeline@example.com"] };
const pr = { id: "2", author: "owner@example.com", sourceCommit: "head", mergeStatus: "succeeded", isDraft: true };
const note = (id, name, content, extra = {}) => ({ id, commentType: "text", content,
  author: { id: name, uniqueName: `${name}@example.com`, displayName: name }, ...extra });

test("PR references preserve repository identity and give short references an explicit ADO scope", () => {
  for (const reference of ["ado/pr/2", "pr2", "#2", "2"])
    assert.deepEqual(parsePrReference(reference, config), { provider: "ado", id: "2", config });
  const github = parsePrReference("https://github.com/owner/repo/pull/42/files#discussion", config);
  assert.equal(github.provider, "github");
  assert.equal(github.config.owner, "owner");
  assert.equal(github.id, "42");
  const ado = parsePrReference("https://example.visualstudio.com/Other%20Project/_git/another/pullrequest/17", config);
  assert.equal(ado.config.project, "Other Project");
  assert.equal(ado.config.organization, config.organization);
  assert.equal(ado.config.projectId, undefined);
  for (const url of ["https://evil.example/owner/repo/pull/1", "http://github.com/owner/repo/pull/1",
    "https://user:password@github.com/owner/repo/pull/1", "https://github.com/owner/repo/pull/0",
    "https://github.com/owner/repo/pull/9007199254740992"])
    assert.throws(() => parsePrReference(url, config));
  assert.throws(() => parsePrReference("pr2", {}), /repository configuration/);
});

test("all concurrent updater signals survive without dispatch priority, cooldowns or mutations", () => {
  const threads = [
    { id: 1, status: "active", comments: [note(1, "reviewer", "Check this race.")] },
    { id: 2, status: "pending", threadContext: { filePath: "/src/view.ts" },
      comments: [note(2, "Agency", "**Suggestion** Reproduce the stale render.")] },
    { id: 3, status: "fixed", comments: [note(3, "reviewer", "Already resolved.")] },
    { id: 4, status: "active", comments: [note(4, "Agency", "**No issues found**")] },
    { id: 5, status: "active", comments: [note(5, "owner", "My own reply.")] },
    { id: 6, status: "active", comments: [note(6, "pipeline", "Run finished.")] },
    { id: 7, status: "active", comments: [note(7, "reviewer", "System event", { commentType: "system" })] },
  ];
  const builds = [
    { id: 1, name: "test", result: "failed" },
    { id: 2, name: "lint", result: "succeeded" },
    { id: 3, name: "infra", result: "canceled", failureKind: "infrastructure" },
    { id: 4, name: "expired", result: "queued", timedOut: true },
    { id: 5, name: "missing", result: "failed", failureKind: "unavailable", failureReason: "Evidence unavailable" },
  ];
  const actions = applicableFeedback({ pr: { ...pr, mergeStatus: "conflicts" }, threads, builds, config });
  assert.deepEqual(actions.map(action => action.kind), ["conflict", "build", "ci_retry", "ci_retry", "ci_evidence", "review", "agency"]);
  assert.equal(actions[5].comments[0].body, "Check this race.");
  assert.equal(actions[6].file, "/src/view.ts");
  assert.equal(actions[6].comments[0].source, "agency");
  assert.equal(actions[5].comments[0].source, "reviewer");
});

test("collection includes drafts and keeps other PRs and feedback when one source fails", async () => {
  const calls = [];
  const client = {
    getPullRequest: async (_config, id) => { calls.push(id); return { ...pr, id }; },
    listThreads: async (_config, id) => {
      if (id === "3") throw new Error("Reviews unavailable");
      return [{ id: "thread", status: "active", comments: [note(1, "Agency", "Finding: validate this")] }];
    },
    listBuilds: async () => [{ id: 8, name: "build", result: "failed" }],
  };
  const result = await getPrFeedback({ prUrls: ["pr2", "pr3", "bad-url"] },
    { config, clients: { ado: client }, now: () => "now" });
  assert.equal(result.complete, false);
  assert.deepEqual(calls, ["2", "3"]);
  assert.equal(result.results[0].complete, true);
  assert.equal(result.results[0].pr.isDraft, true);
  assert.deepEqual(result.results[0].actions.map(action => action.kind), ["build", "agency"]);
  assert.deepEqual(result.results[1].actions.map(action => action.kind), ["build"]);
  assert.equal(result.results[1].errors[0].source, "reviews");
  assert.equal(result.results[2].complete, false);
  await assert.rejects(getPrFeedback({ prUrls: [], extra: true }, { config }), /Expected/);
});

test("missing build evidence is never reported as a complete clean result", async () => {
  const client = {
    getPullRequest: async () => pr, listThreads: async () => [],
    listBuilds: async () => [{ id: 5, result: "failed", failureKind: "unavailable", failureReason: "404" }],
  };
  const result = await getPrFeedback({ prUrls: ["pr2"] }, { config, clients: { ado: client } });
  assert.equal(result.complete, false);
  assert.deepEqual(result.results[0].actions.map(action => action.kind), ["ci_evidence"]);
});

test("unknown mergeability and inaccessible PRs do not masquerade as clean feedback", async () => {
  const client = {
    getPullRequest: async (_scope, id) => {
      if (id === "3") throw new Error("Access denied");
      return { ...pr, status: "active", mergeStatus: "unknown" };
    },
    listThreads: async () => [], listBuilds: async () => [],
  };
  const result = await getPrFeedback({ prUrls: ["pr2", "pr3"] }, { config, clients: { ado: client } });
  assert.equal(result.results[0].complete, false);
  assert.equal(result.results[0].errors[0].source, "merge");
  assert.equal(result.results[1].errors[0].message, "Access denied");
});

test("existing MCP entrypoint exposes only the read-only feedback tool in feedback mode", () => {
  const entry = fileURLToPath(new URL("../src/index.mjs", import.meta.url));
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_pr_feedback", arguments: { prUrls: [] } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "repo_pr", arguments: {} } },
  ];
  const result = spawnSync(process.execPath, [entry, "--pr-feedback"], {
    input: requests.map(request => JSON.stringify(request)).join("\n") + "\n", encoding: "utf8", timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = new Map(result.stdout.trim().split("\n").map(line => {
    const reply = JSON.parse(line); return [reply.id, reply];
  }));
  assert.deepEqual(replies.get(2).result.tools.map(tool => tool.name), ["get_pr_feedback"]);
  assert.equal(replies.get(2).result.tools[0].annotations.readOnlyHint, true);
  assert.equal(replies.get(3).result.isError, true);
  assert.equal(replies.get(4).result.isError, true);
});
