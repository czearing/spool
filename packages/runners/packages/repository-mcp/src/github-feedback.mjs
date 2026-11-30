import { execute } from "./process.mjs";

const pageInfo = "pageInfo { hasNextPage endCursor }";
const commentFields = "id body url createdAt updatedAt author { login __typename }";
const prFields = "repository(owner:$owner,name:$name){pullRequest(number:$number)";
const prVariables = "$owner:String!,$name:String!,$number:Int!,$endCursor:String";
const comment = value => ({
  id: value.id, content: value.body, url: value.url, commentType: "text",
  publishedDate: value.createdAt || value.submittedAt, lastUpdatedDate: value.updatedAt || value.submittedAt,
  author: { id: value.author?.login || "", uniqueName: value.author?.login || "",
    displayName: /^agency(?:\[bot\])?$/i.test(value.author?.login || "") ? "Agency" : value.author?.login || "" },
});

export function githubFeedbackClient({ run = execute } = {}) {
  const json = async args => JSON.parse((await run("gh", ["api", ...args])).stdout);
  const restPages = async endpoint => {
    const pages = await json(["--paginate", "--slurp", endpoint]);
    if (!Array.isArray(pages)) throw new Error("Invalid GitHub paginated response");
    return pages;
  };
  async function connection(query, variables, select) {
    const values = [], cursors = new Set();
    let cursor;
    do {
      const args = ["graphql", "-f", `query=${query}`];
      for (const [key, value] of Object.entries({ ...variables, ...(cursor ? { endCursor: cursor } : {}) }))
        args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
      const payload = await json(args);
      if (payload.errors?.length) throw new Error(payload.errors.map(error => error.message).join("; "));
      const page = select(payload.data);
      if (!Array.isArray(page?.nodes) || !page.pageInfo) throw new Error("Incomplete GitHub feedback response");
      values.push(...page.nodes);
      cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      if (page.pageInfo.hasNextPage && (!cursor || cursors.has(cursor)))
        throw new Error("GitHub feedback pagination did not advance");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return values;
  }
  const variables = (config, id) => ({ owner: config.owner, name: config.repository, number: Number(id) });
  const repo = config => `repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repository)}`;
  return {
    async getPullRequest(config, id) {
      const pr = await json([`${repo(config)}/pulls/${id}`]);
      if (!pr.head?.sha || !pr.user?.login) throw new Error("Invalid GitHub pull request response");
      return { id: String(pr.number), title: pr.title, description: pr.body || "", url: pr.html_url,
        status: pr.merged ? "completed" : pr.state === "open" ? "active" : "abandoned", isDraft: pr.draft === true,
        sourceCommit: pr.head.sha, branch: pr.head.ref, targetBranch: pr.base.ref, author: pr.user.login,
        mergeStatus: pr.mergeable === false ? "conflicts" : pr.mergeable === true ? "succeeded" : "unknown" };
    },
    async listThreads(config, id) {
      const vars = variables(config, id);
      const [threads, discussions, reviews] = await Promise.all([
        connection(`query(${prVariables}){${prFields}{reviewThreads(first:100,after:$endCursor){${pageInfo}
          nodes{id isResolved isOutdated path line comments(first:100){${pageInfo} nodes{${commentFields}}}}}}}}`,
        vars, data => data?.repository?.pullRequest?.reviewThreads),
        connection(`query(${prVariables}){${prFields}{comments(first:100,after:$endCursor){${pageInfo} nodes{${commentFields}}}}}}`,
          vars, data => data?.repository?.pullRequest?.comments),
        connection(`query(${prVariables}){${prFields}{latestReviews(first:100,after:$endCursor){${pageInfo}
          nodes{id body url state submittedAt author{login __typename}}}}}}`,
        vars, data => data?.repository?.pullRequest?.latestReviews),
      ]);
      const normalized = [];
      for (const thread of threads) {
        if (thread.isResolved) continue;
        const values = thread.comments.pageInfo.hasNextPage
          ? await connection(`query($id:ID!,$endCursor:String){node(id:$id){...on PullRequestReviewThread{
            comments(first:100,after:$endCursor){${pageInfo} nodes{${commentFields}}}}}}`,
          { id: thread.id }, data => data?.node?.comments) : thread.comments.nodes;
        normalized.push({ id: thread.id, status: "active", threadContext: { filePath: thread.path, line: thread.line },
          isOutdated: thread.isOutdated, comments: values.map(comment) });
      }
      for (const value of discussions) {
        const row = comment(value);
        if (value.author?.__typename === "Bot" && row.author.displayName !== "Agency")
          row.author.descriptor = "s2s.github";
        normalized.push({ id: value.id, status: "active", comments: [row] });
      }
      for (const value of reviews) {
        if (["DISMISSED", "PENDING", "APPROVED"].includes(value.state) ||
            !value.body?.trim() && value.state !== "CHANGES_REQUESTED") continue;
        normalized.push({ id: value.id, status: "active", comments: [comment({
          ...value, body: value.body || "Reviewer requested changes. Inspect their review and unresolved inline feedback.",
        })] });
      }
      return normalized;
    },
    async listBuilds(config, _id, { pr }) {
      const prefix = `${repo(config)}/commits/${pr.sourceCommit}`;
      const [checkPages, statusPages] = await Promise.all([
        restPages(`${prefix}/check-runs?filter=latest&per_page=100`),
        restPages(`${prefix}/statuses?per_page=100`),
      ]);
      const checks = checkPages.flatMap(page => {
        if (!Array.isArray(page.check_runs)) throw new Error("Incomplete GitHub check runs response");
        return page.check_runs;
      }).map(check => ({ id: check.id, name: check.name, url: check.html_url, conclusion: check.conclusion,
        result: check.status !== "completed" ? "pending"
          : ["success", "neutral", "skipped"].includes(check.conclusion) ? "succeeded"
            : check.conclusion === "cancelled" ? "canceled" : "failed" }));
      const statuses = new Map();
      for (const page of statusPages) {
        if (!Array.isArray(page)) throw new Error("Incomplete GitHub commit statuses response");
        for (const status of page) {
          if (!statuses.has(status.context)) statuses.set(status.context, { id: status.id, name: status.context,
            url: status.target_url, result: ["error", "failure"].includes(status.state) ? "failed"
              : status.state === "success" ? "succeeded" : "pending" });
        }
      }
      return [...checks, ...statuses.values()];
    },
  };
}
