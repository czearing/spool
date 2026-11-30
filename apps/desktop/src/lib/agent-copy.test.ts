import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentCatalog, copyAgent } from "./agent-copy";
import { deleteAgent, readAgentPrompt, saveAgentPrompt } from "./agents";
import { deleteProject, getProjects } from "./projects";
import { GET, POST } from "../app/api/projects/[project]/agent-copy/route";

const sandbox = vi.hoisted(() => ({ data: "" }));
vi.mock("./application-paths", () => ({ applicationPaths: () => ({ data: sandbox.data, resources: sandbox.data }) }));
let root: string, source: string, target: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "spool-copy-"));
  source = join(root, "source"); target = join(root, "target");
  sandbox.data = root;
  for (const directory of [source, target]) {
    for (const name of ["agents", "queues/incoming", "queues/in_progress", "queues/completed", "queues/failed"])
      await mkdir(join(directory, name), { recursive: true });
  }
  await writeFile(join(source, "agents", "designer.md"),
    '---\ndescription: "Product designer"\nmodel: source-model\nicon: pen-tool\nmax_concurrent_runs: null\nreasoning_effort: high\ntools: read,search\n---\n# Design\nResearch before recommending.\n');
  await writeFile(join(root, "projects.json"), JSON.stringify({ version: 1, projects: [
    { id: "source", name: "Source", root: source }, { id: "target", name: "Target", root: target },
  ] }));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
async function draft(name = "designer") {
  return { name, sourceProject: "source", sourceAgent: "designer", revision: (await readAgentPrompt(source, "designer")).revision };
}
it("copies instructions and settings without creating a shared reference or modifying the source", async () => {
  const before = await readFile(join(source, "agents", "designer.md"), "utf8");
  expect(await copyAgent("target", await draft())).toEqual({ name: "designer", copied: true });
  const a = await readAgentPrompt(source, "designer"), b = await readAgentPrompt(target, "designer");
  expect(b.prompt).toBe(a.prompt);
  expect(await readFile(join(source, "agents", "designer.md"), "utf8")).toBe(before);
  expect(await readFile(join(target, "agents", "designer.md"), "utf8")).toBe(before);
});
it("keeps source and copied edits independent in both directions", async () => {
  await copyAgent("target", await draft());
  await saveAgentPrompt(target, "designer", { ...await readAgentPrompt(target, "designer"), prompt: "Target-only instructions" });
  expect((await readAgentPrompt(source, "designer")).prompt).toContain("Research before recommending");
  await saveAgentPrompt(source, "designer", { ...await readAgentPrompt(source, "designer"), prompt: "Source-only instructions" });
  expect((await readAgentPrompt(target, "designer")).prompt).toBe("Target-only instructions");
});
it("keeps copied agents working after deleting the source agent and disconnecting its project", async () => {
  await copyAgent("target", await draft());
  await deleteAgent(source, "designer");
  await deleteProject("source");
  expect((await readAgentPrompt(target, "designer")).prompt).toContain("Research before recommending");
  expect((await getProjects()).map(project => project.id)).toEqual(["target"]);
  await deleteAgent(target, "designer");
});
it("does not copy source workspaces, job history, or controls and needs no running daemon", async () => {
  const file = join(source, "agents", "designer.md");
  await writeFile(file, `---\nmodel: source-model\ndefault_workspace: ${JSON.stringify(source)}\n---\n# Role\n`);
  await writeFile(join(source, "queues", "completed", "old.json"), '{"id":"old"}');
  await copyAgent("target", await draft());
  const copied = await readFile(join(target, "agents", "designer.md"), "utf8");
  expect(copied).toContain("model: source-model");
  expect(copied).not.toContain("default_workspace");
  expect(await readdir(join(target, "queues", "completed"))).toEqual([]);
  expect(await readdir(target)).toEqual(["agents", "queues"]);
});
it("allows copying a blank agent and preserves CRLF configuration", async () => {
  await writeFile(join(source, "agents", "designer.md"), "---\r\nmodel: source-model\r\n---\r\n");
  await copyAgent("target", await draft());
  expect((await readAgentPrompt(target, "designer")).prompt).toBe("");
  expect(await readFile(join(target, "agents", "designer.md"), "utf8")).toBe("---\r\nmodel: source-model\r\n---\r\n");
});
it("rejects duplicate names and changed source previews without overwriting existing work", async () => {
  const input = await draft();
  await writeFile(join(target, "agents", "designer.md"), "Existing local role");
  await expect(copyAgent("target", input)).rejects.toMatchObject({ status: 409 });
  expect(await readFile(join(target, "agents", "designer.md"), "utf8")).toBe("Existing local role");
  await writeFile(join(source, "agents", "designer.md"), "Changed source role");
  await expect(copyAgent("target", { ...input, name: "other" })).rejects.toMatchObject({ status: 409 });
  expect(await readdir(join(target, "agents"))).toEqual(["designer.md"]);
});
it("serializes duplicate copies without leaving locks or temporary files", async () => {
  const input = await draft();
  const results = await Promise.allSettled([copyAgent("target", input), copyAgent("target", input)]);
  expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(await readdir(join(target, "agents"))).toEqual(["designer.md"]);
  expect(await readdir(join(source, "agents"))).toEqual(["designer.md"]);
});
it.each(["../outside", "nul", "Uppercase", "a".repeat(65)])("rejects invalid copy names: %s", async name => {
  await expect(copyAgent("target", { ...await draft(), name })).rejects.toMatchObject({ status: 400 });
  expect(await readdir(join(target, "agents"))).toEqual([]);
});
it("keeps the catalog project-scoped and reports unknown projects explicitly", async () => {
  expect(await agentCatalog("target")).toEqual({ projects: [{ id: "source", name: "Source", agents: ["designer"] }] });
  await expect(copyAgent("target", { ...await draft(), sourceProject: "target" })).rejects.toMatchObject({ status: 400 });
  await expect(copyAgent("missing", await draft())).rejects.toMatchObject({ status: 404 });
  await expect(agentCatalog("missing")).rejects.toMatchObject({ status: 404 });
});
it("rejects removed prompt references instead of following them or publishing a partial copy", async () => {
  const file = join(source, "agents", "designer.md"), before = await draft();
  await writeFile(file, `---\nshared_prompt: ${JSON.stringify(join(target, "agents", "other.md"))}\n---\nLocal context`);
  await expect(copyAgent("target", before)).rejects.toMatchObject({ status: 400, message: expect.stringContaining("no longer supported") });
  expect(await readdir(join(target, "agents"))).toEqual([]);
  expect(await readdir(join(source, "agents"))).toEqual(["designer.md"]);
});
it("serves the copy catalog and validates copy requests before creating an agent", async () => {
  const context = { params: Promise.resolve({ project: "target" }) };
  const request = (body: string, headers: Record<string, string> = {}) => new Request("http://localhost/api/projects/target/agent-copy", {
    method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json", ...headers }, body,
  });
  expect((await GET(new Request("http://localhost/api/projects/target/agent-copy"), context)).status).toBe(200);
  expect((await POST(request("{}", { origin: "https://foreign.invalid" }), context)).status).toBe(403);
  expect((await POST(request("{}", { "content-type": "text/plain" }), context)).status).toBe(415);
  expect((await POST(request("{broken"), context)).status).toBe(400);
  expect((await POST(request("x".repeat(24001)), context)).status).toBe(413);
  expect(await readdir(join(target, "agents"))).toEqual([]);
  const response = await POST(request(JSON.stringify(await draft())), context);
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ name: "designer", copied: true });
});
