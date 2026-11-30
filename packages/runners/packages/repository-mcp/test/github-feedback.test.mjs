import assert from "node:assert/strict";
import test from "node:test";
import { githubFeedbackClient } from "../src/github-feedback.mjs";
import { applicableFeedback } from "../src/pr-feedback.mjs";

const config = { owner: "owner", repository: "repo" };
const page = (nodes, next = null) => ({ nodes, pageInfo: { hasNextPage: !!next, endCursor: next } });
const value = (id, body, login = "reviewer") => ({ id, body, author: { login, __typename: "User" } });
const graph = connection => ({ data: { repository: { pullRequest: connection } } });

test("GitHub review collection follows thread and nested comment pages and excludes resolved/no-op feedback", async () => {
  const calls = [];
  const client = githubFeedbackClient({ run: async (_command, args) => {
    calls.push(args);
    const query = args.find(arg => arg.startsWith("query=")) || "";
    let response;
    if (query.includes("node(id:$id)"))
      response = { data: { node: { comments: page([value("c1", "Fix this.", "agency[bot]"), value("c2", "Confirmed.")]) } } };
    else if (query.includes("reviewThreads")) response = graph({ reviewThreads: args.includes("endCursor=next")
      ? page([{ id: "resolved", isResolved: true }])
      : page([{ id: "thread", path: "src/view.ts", isOutdated: true, comments: page([value("c1", "Fix this.")], "more") }], "next") });
    else if (query.includes("latestReviews")) response = graph({ latestReviews: page([
      { ...value("review", ""), state: "CHANGES_REQUESTED" },
      { ...value("dismissed", "Old request."), state: "DISMISSED" },
      { ...value("approved", "LGTM."), state: "APPROVED" },
    ]) });
    else response = graph({ comments: page([
      value("human", "Please investigate this."),
      { ...value("bot", "CI run started.", "github-actions[bot]"), author: { login: "github-actions[bot]", __typename: "Bot" } },
    ]) });
    return { stdout: JSON.stringify(response) };
  } });
  const threads = await client.listThreads(config, "4");
  assert.equal(threads.find(thread => thread.id === "thread").comments.length, 2);
  assert.equal(threads.find(thread => thread.id === "thread").isOutdated, true);
  assert.equal(threads.some(thread => thread.id === "resolved"), false);
  assert.equal(calls.some(args => args.includes("endCursor=next")), true);
  const actions = applicableFeedback({ pr: { author: "owner" }, threads, builds: [], config });
  assert.equal(actions.some(action => action.threadId === "bot"), false);
  assert.equal(actions.some(action => action.threadId === "dismissed"), false);
  assert.equal(actions.find(action => action.threadId === "thread").comments[0].source, "agency");
  assert.equal(actions.some(action => action.threadId === "review"), true);
});

test("GitHub checks cover every page, latest commit statuses, and real timeouts as code-investigation signals", async () => {
  const client = githubFeedbackClient({ run: async (_command, args) => ({ stdout: JSON.stringify(
    args.at(-1).includes("check-runs") ? [
      { check_runs: [{ id: 1, name: "test", status: "completed", conclusion: "timed_out" }] },
      { check_runs: [{ id: 2, name: "lint", status: "in_progress", conclusion: null }] },
    ] : [
      [{ id: 3, context: "legacy", state: "success" }],
      [{ id: 4, context: "legacy", state: "failure" }, { id: 5, context: "external", state: "error" }],
    ]) }) });
  const builds = await client.listBuilds(config, "4", { pr: { sourceCommit: "head" } });
  assert.deepEqual(builds.map(build => build.result), ["failed", "pending", "succeeded", "failed"]);
  assert.deepEqual(applicableFeedback({ pr: {}, threads: [], builds, config }).map(action => action.build.name),
    ["test", "external"]);
});

test("GitHub pagination errors cannot silently hide feedback", async () => {
  const client = githubFeedbackClient({ run: async () => ({ stdout: JSON.stringify(
    graph({ reviewThreads: page([], "same"), comments: page([], "same"), latestReviews: page([], "same") }),
  ) }) });
  await assert.rejects(client.listThreads(config, "4"), /did not advance/);
});
