import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { nativeCopilotCommand, withNativeInstructions } from "../src/codespaces/copilot.mjs";

test("Autopilot remote startup streams the adapter without changing ordinary ACP sessions", () => {
  assert.equal(nativeCopilotCommand(["--model", "fixture"]), 'copilot --acp --stdio \'--model\' \'fixture\' --additional-mcp-config "$MCP_CONFIG"');
  const shell = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "sh";
  const source = fs.readFileSync(new URL("../src/copilot-autopilot.mjs", import.meta.url), "utf8") +
    "\nawait serveAutopilot(process.argv.slice(2));";
  const output = execFileSync(shell, ["-c", `MCP_CONFIG='{}'; ${withNativeInstructions(nativeCopilotCommand(["--model", "fixture"], true))}`], {
    input: "\n" + Buffer.from(source).toString("base64") + '\n{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n', encoding: "utf8",
  });
  assert.equal(JSON.parse(output).result.agentInfo.name, "spool-copilot-autopilot");
});

test("Autopilot remote instructions remain separate and their temporary directory is cleaned", () => {
  const shell = process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "sh";
  const role = "# Assigned role\nPreserve exact multiline instructions.\n";
  const command = 'cat "$SPOOL_AGENT_ROLE_DIRECTORY/role.instructions.md"; printf "\\n%s" "$SPOOL_AGENT_ROLE_DIRECTORY"';
  const output = execFileSync(shell, ["-c", withNativeInstructions(command)], {
    input: Buffer.from(role).toString("base64") + "\n\n", encoding: "utf8",
  });
  assert.equal(output.slice(0, role.length), role);
  const directory = output.slice(role.length + 1);
  assert.ok(directory);
  assert.equal(execFileSync(shell, ["-c", `test ! -e '${directory}' && printf cleaned`], { encoding: "utf8" }), "cleaned");
  assert.equal(execFileSync(shell, ["-c", withNativeInstructions("printf unchanged")], { input: "\n\n", encoding: "utf8" }), "unchanged");
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spool-autopilot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = path.join(root, "copilot.cjs");
  fs.writeFileSync(cli, `
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2), resumed = args.includes("--resume");
const id = args[args.indexOf(resumed ? "--resume" : "--session-id") + 1];
if (!args.includes("--autopilot") || !args.includes("--output-format")) throw Error("Missing native prompt-mode options");
const directory = path.join(process.env.COPILOT_HOME, "session-state", id);
if (resumed && !fs.existsSync(path.join(directory, "events.jsonl"))) throw Error("Session was not restored");
let input = "";
process.stdin.setEncoding("utf8").on("data", data => input += data).on("end", () => {
  if (!input.startsWith("/autopilot ")) throw Error("Missing slash objective");
  fs.mkdirSync(directory, { recursive: true });
  const objective = input.slice("/autopilot ".length);
  fs.writeFileSync(path.join(directory, "autopilot-objective.json"),
    JSON.stringify({current:{objective:objective.includes("Mismatch") ? "Wrong task" : objective}}));
  fs.appendFileSync(path.join(directory, "events.jsonl"),
    JSON.stringify({type:"session.start",data:{selectedModel:"fixture-model",reasoningEffort:"high"}}) + "\\n");
  const send = (type, data, timestamp = new Date().toISOString()) => console.log(JSON.stringify({type,data,timestamp}));
  send("session.autopilot_objective_changed", {operation:"create"});
  if (objective.includes("Stale receipt")) {
    send("user.message", {content:"Autopilot objective: " + objective}, "2000-01-01T00:00:00Z");
    console.log(JSON.stringify({type:"result",sessionId:id,exitCode:0}));
    return;
  }
  send("user.message", {content:"Autopilot objective: " + objective});
  if (objective.includes("Wait before output")) { setInterval(() => {}, 1000); return; }
  send("tool.execution_start", {toolCallId:"completion",toolName:"task_complete",arguments:{summary:objective}});
  if (objective.includes("Wait for cancellation")) { setInterval(() => {}, 1000); return; }
  send("assistant.message_delta", {messageId:"answer",deltaContent:"Done"});
  send("assistant.message", {messageId:"answer",content:"Done"});
  send("tool.execution_complete", {toolCallId:"completion",success:true,result:{content:"Done"}});
  console.log(JSON.stringify({type:"result",sessionId:id,exitCode:0}));
});
`);
  return { root, cli };
}

async function client(t, root, cli, native = false, permissionArgs = [], localProvider = false) {
  const adapter = native ? "serveNativeAutopilot" : "serveAutopilot";
  const source = localProvider
    ? `import { serveLocalCopilot } from ${JSON.stringify(new URL("../src/local-copilot.mjs", import.meta.url).href)};
       await serveLocalCopilot(process.argv.slice(1));`
    : `import { ${adapter} } from ${JSON.stringify(new URL("../src/copilot-autopilot.mjs", import.meta.url).href)};
       await ${adapter}(process.argv.slice(1)${native ? ", { local: true }" : ""});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, "--", process.execPath, cli,
    "--acp", "--stdio", "--model", "fixture-model", ...permissionArgs], {
    cwd: localProvider ? root : import.meta.dirname, env: { ...process.env, COPILOT_HOME: root,
      COPILOT_ALLOW_ALL: "",
      SPOOL_AGENT_INSTRUCTIONS: localProvider === true ? path.join(root, "role.instructions.md") : "",
      ...(native ? { COPILOT_CUSTOM_INSTRUCTIONS_DIRS: path.join(root, "instructions") } : {}) },
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error(`Adapter exited ${code}`)));
  });
  let sequence = 0, errors = "";
  const pending = new Map(), updates = [], permissions = [];
  child.stderr.on("data", data => { errors += data; });
  createInterface({ input: child.stdout }).on("line", line => {
    const response = JSON.parse(line);
    if (response.method === "session/request_permission") {
      permissions.push(response.params);
      send({ id: response.id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    } else if (response.method) updates.push(response.params.update);
    else { pending.get(response.id)?.(response); pending.delete(response.id); }
  });
  const send = value => child.stdin.write(JSON.stringify({jsonrpc:"2.0", ...value}) + "\n");
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => reject(new Error(`${method} timed out: ${errors}`)), 15000);
    pending.set(id, response => {
      clearTimeout(timeout);
      response.error ? reject(new Error(response.error.message)) : resolve(response.result);
    });
    send({id,method,params});
  });
  let closing;
  const close = () => closing ||= (async () => { child.stdin.end(); await closed; })();
  t.after(close);
  assert.equal((await call("initialize", {})).agentCapabilities.loadSession, true);
  return { call, send, close, updates, permissions };
}

test("Autopilot runs native prompt mode, verifies objectives, and restores only new assignments", async t => {
  const { root, cli } = fixture(t), first = await client(t, root, cli);
  const sessionId = (await first.call("session/new", {cwd:root})).sessionId;
  const prompt = (provider, text) => provider.call("session/prompt", {
    sessionId, prompt:[{type:"text",text:`/autopilot ${text}`}],
  });
  assert.equal((await prompt(first, "Only the first assignment")).stopReason, "end_turn");
  assert.equal(first.updates.filter(update => update.sessionUpdate === "user_message_chunk").length, 1);
  assert.ok(first.updates.some(update => update.currentModeId?.endsWith("#autopilot")));
  assert.equal(first.updates.filter(update => update.sessionUpdate === "agent_message_chunk").length, 1);
  assert.ok(first.updates.some(update => update.sessionUpdate === "tool_call_update" && update.status === "completed"));
  await first.close();
  const restored = await client(t, root, cli);
  const session = await restored.call("session/load", {cwd:root,sessionId});
  assert.equal(session.models.currentModelId, "fixture-model");
  assert.equal(session.configOptions[0].currentValue, "high");
  assert.equal((await prompt(restored, "Only the subsequent assignment")).stopReason, "end_turn");
  const stored = JSON.parse(fs.readFileSync(path.join(root, "session-state", sessionId, "autopilot-objective.json")));
  assert.equal(stored.current.objective, "Only the subsequent assignment");
});

test("Autopilot rejects mismatched objectives and invalid session identities", async t => {
  const { root, cli } = fixture(t), provider = await client(t, root, cli);
  const sessionId = (await provider.call("session/new", {cwd:root})).sessionId;
  await assert.rejects(provider.call("session/prompt", {sessionId:"another-session",prompt:[]}), /identity does not match/);
  await assert.rejects(provider.call("session/prompt", {sessionId,prompt:[{type:"text",text:"/autopilot Mismatch"}]}),
    /exactly the incoming objective/);
  assert.ok(!provider.updates.some(update => update.currentModeId?.endsWith("#autopilot")));
  assert.ok(!provider.updates.some(update => update.sessionUpdate === "user_message_chunk"));
});

test("Autopilot cancels only its owned CLI and can resume the saved session", async t => {
  const { root, cli } = fixture(t), provider = await client(t, root, cli);
  const sessionId = (await provider.call("session/new", {cwd:root})).sessionId;
  const turn = provider.call("session/prompt", {sessionId,prompt:[{type:"text",text:"/autopilot Wait for cancellation"}]});
  const deadline = Date.now() + 10000;
  while (!provider.updates.some(update => update.sessionUpdate === "tool_call")) {
    assert.ok(Date.now() < deadline, "CLI did not start");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  provider.send({method:"session/cancel",params:{sessionId}});
  assert.equal((await turn).stopReason, "cancelled");
  assert.equal((await provider.call("session/prompt", {
    sessionId,prompt:[{type:"text",text:"/autopilot Only the resumed assignment"}],
  })).stopReason, "end_turn");
});

test("Autopilot confirms the provider's saved input before any reply, even when the turn is interrupted", async t => {
  const { root, cli } = fixture(t), provider = await client(t, root, cli);
  const sessionId = (await provider.call("session/new", {cwd:root})).sessionId;
  const text = "/autopilot Wait before output";
  const turn = provider.call("session/prompt", {sessionId,prompt:[{type:"text",text}]});
  const deadline = Date.now() + 10000;
  while (!provider.updates.some(update => update.sessionUpdate === "user_message_chunk")) {
    assert.ok(Date.now() < deadline, "Saved input was not acknowledged before a reply");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(provider.updates.filter(update => update.sessionUpdate === "user_message_chunk").length, 1);
  assert.deepEqual(provider.updates.find(update => update.sessionUpdate === "user_message_chunk").content, {type:"text",text});
  assert.ok(!provider.updates.some(update => ["agent_message_chunk", "tool_call"].includes(update.sessionUpdate)));
  provider.send({method:"session/cancel",params:{sessionId}});
  assert.equal((await turn).stopReason, "cancelled");
});

test("Autopilot never acknowledges a replayed receipt for identical historical text", async t => {
  const { root, cli } = fixture(t), provider = await client(t, root, cli);
  const sessionId = (await provider.call("session/new", {cwd:root})).sessionId;
  await provider.call("session/prompt", {sessionId,prompt:[{type:"text",text:"/autopilot Stale receipt"}]});
  assert.ok(!provider.updates.some(update => update.sessionUpdate === "user_message_chunk"));
});

function nativeFixture(t) {
  const { root, cli } = fixture(t);
  fs.writeFileSync(cli, `
const fs = require("node:fs"), path = require("node:path");
if (!process.argv.includes("--headless") || process.argv.includes("--auth-token-env")) throw Error("Local authentication changed");
fs.appendFileSync(path.join(process.env.COPILOT_HOME, "starts.jsonl"), JSON.stringify(process.pid) + "\\n");
let buffer = Buffer.alloc(0), sessionId, directory, mode, next = 0, messageId, allowAll = false;
const send = value => {
 const body = Buffer.from(JSON.stringify({jsonrpc:"2.0", ...value}));
 process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
 process.stdout.write(body);
};
const event = (type, data) => send({method:"session.event", params:{sessionId, event:{type,data}}});
process.stdin.on("data", data => {
 buffer = Buffer.concat([buffer, data]);
 for (;;) {
  const header = buffer.indexOf("\\r\\n\\r\\n");
  if (header < 0) return;
  const length = Number(buffer.subarray(0, header).toString().match(/Content-Length:\\s*(\\d+)/i)[1]);
  if (buffer.length < header + 4 + length) return;
  const request = JSON.parse(buffer.subarray(header + 4, header + 4 + length));
  buffer = buffer.subarray(header + 4 + length);
  const params = request.params;
  fs.appendFileSync(path.join(process.env.COPILOT_HOME, "native-requests.jsonl"), JSON.stringify(request) + "\\n");
  let result = {};
  if (request.method === "connect") {
   const file = path.join(process.env.COPILOT_HOME, "protocol.json");
   result = {protocolVersion:fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : 4};
  } else if (["session.create", "session.resume"].includes(request.method)) {
   sessionId = params.sessionId;
   directory = path.join(process.env.COPILOT_HOME, "session-state", sessionId);
   fs.mkdirSync(directory, {recursive:true});
   fs.appendFileSync(path.join(directory, "events.jsonl"), JSON.stringify({
    type:"session.start",data:{selectedModel:params.model,reasoningEffort:params.reasoningEffort}
   }) + "\\n");
   result = {sessionId};
  } else if (request.method === "session.permissions.configure") {
   allowAll = params.approveAllToolPermissionRequests && params.paths?.unrestricted && params.urls?.unrestricted &&
    !fs.existsSync(path.join(process.env.COPILOT_HOME, "reject-allow-all"));
   result = {success:allowAll};
  } else if (request.method === "session.workspaces.writeAutopilotObjective")
   fs.writeFileSync(path.join(directory, "autopilot-objective.json"), params.content);
  else if (request.method === "session.mode.set") mode = params.mode;
  else if (request.method === "session.mode.get") result = mode;
  else if (request.method === "session.send") {
   if (params.prompt.includes("Check preauthorized permissions") && !allowAll) throw Error("Session is still manual");
   messageId = "message-" + (++next);
   event("user.message", {messageId});
   if (params.prompt.includes("Wait")) {
    if (params.prompt.includes("permission"))
     event("permission.requested", {requestId:messageId,permissionRequest:{
      kind:"shell",managedApprovalRequired:!params.prompt.includes("ordinary")}});
    send({id:request.id,result:{messageId}});
    continue;
   }
   if (!params.prompt.includes("No streamed reply"))
    event("assistant.message_delta", {messageId:"answer-" + next,deltaContent:params.prompt});
   event("tool.execution_start", {toolCallId:messageId,toolName:"task_complete",arguments:{summary:params.prompt}});
   event("tool.execution_complete", {toolCallId:messageId,success:true,result:{content:"Done"}});
   event("assistant.usage", {inputTokens:10,outputTokens:1});
   event("session.autopilot_stopped", {requestId:messageId,reason:"task_complete"});
   result = {messageId};
  } else if (request.method === "session.permissions.handlePendingPermissionRequest") {
   if (params.result.kind === "approve-once")
    event("session.autopilot_stopped", {requestId:messageId,reason:"task_complete"});
  } else if (request.method === "session.abort")
   event("session.autopilot_stopped", {requestId:messageId,reason:"aborted"});
  send({id:request.id,result});
 }
});
`);
  return { root, cli };
}

test("local Autopilot reuses one native process while preserving hooks, instructions, tools and session identity", async t => {
  const { root, cli } = nativeFixture(t);
  fs.writeFileSync(path.join(root, "mcp-config.json"), JSON.stringify({
    mcpServers: { docs: { type: "http", url: "https://example.invalid/mcp", tools: ["*"] } },
  }));
  const provider = await client(t, root, cli, true);
  const { sessionId } = await provider.call("session/new", { cwd: root });
  for (const text of ["First greeting", "No streamed reply"]) {
    const result = await provider.call("session/prompt", {
      sessionId, prompt: [{ type: "text", text: `/autopilot ${text}` }],
    });
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.usage.inputTokens, 10);
    const objective = JSON.parse(fs.readFileSync(path.join(root, "session-state", sessionId, "autopilot-objective.json")));
    assert.equal(objective.current.objective, text);
    assert.equal(objective.current.status, "completed");
  }
  assert.equal(fs.readFileSync(path.join(root, "starts.jsonl"), "utf8").trim().split("\n").length, 1);
  assert.equal(provider.updates.filter(update => update.sessionUpdate === "user_message_chunk").length, 2);
  assert.equal(provider.updates.filter(update => update.sessionUpdate === "agent_message_chunk").length, 2);
  assert.equal(provider.updates.filter(update => update.sessionUpdate === "agent_message_chunk").at(-1).content.text,
    "No streamed reply");
  const requests = fs.readFileSync(path.join(root, "native-requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const admission = requests.find(request => request.method === "session.create").params;
  for (const key of ["enableFileHooks", "enableConfigDiscovery", "enableOnDemandInstructionDiscovery",
    "enableHostGitOperations", "enableSessionStore", "enableSkills"]) assert.equal(admission[key], true, key);
  assert.equal(admission.hooks, false);
  assert.equal(admission.agentContext, "cli");
  assert.equal(admission.runningInInteractiveMode, false);
  assert.ok(!requests.some(request => request.method === "session.permissions.configure"));
  assert.ok(admission.sessionCapabilities.includes("cli-documentation"));
  assert.ok(admission.sessionCapabilities.includes("memory"));
  assert.deepEqual(admission.instructionDirectories, [path.join(root, "instructions")]);
  assert.equal(admission.mcpServers.docs.url, "https://example.invalid/mcp");
  assert.equal(requests.filter(request => request.method === "session.create").length, 1);
  await provider.close();
  const restored = await client(t, root, cli, true);
  assert.equal((await restored.call("session/load", { cwd: root, sessionId })).sessionId, sessionId);
  assert.equal((await restored.call("session/prompt", {
    sessionId, prompt: [{ type: "text", text: "/autopilot Only new feedback" }],
  })).stopReason, "end_turn");
  await restored.close();
});

test("local Autopilot rejects unsupported native protocols instead of falling back to repeated process launches", async t => {
  const { root, cli } = nativeFixture(t);
  fs.writeFileSync(path.join(root, "protocol.json"), "9");
  const provider = await client(t, root, cli, true);
  await assert.rejects(provider.call("session/new", { cwd: root }), /supported SDK protocol/);
  await provider.close();
});

test("local Autopilot applies explicit allow-all policy before both new and restored objectives", async t => {
  const { root, cli } = nativeFixture(t);
  const provider = await client(t, root, cli, true, ["--allow-all"]);
  const { sessionId } = await provider.call("session/new", { cwd: root });
  const prompt = { sessionId, prompt: [{ type: "text", text: "/autopilot Check preauthorized permissions" }] };
  await provider.call("session/prompt", prompt);
  await provider.close();
  const restored = await client(t, root, cli, true, ["--allow-all"]);
  await restored.call("session/load", { cwd: root, sessionId });
  await restored.call("session/prompt", prompt);
  await restored.close();
  const requests = fs.readFileSync(path.join(root, "native-requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const policies = requests.filter(request => request.method === "session.permissions.configure");
  assert.equal(policies.length, 2);
  for (const policy of policies) assert.deepEqual(policy.params, {
    sessionId, approveAllToolPermissionRequests: true, paths: { unrestricted: true }, urls: { unrestricted: true },
  });
  for (const method of ["session.create", "session.resume"]) {
    const index = requests.findIndex(request => request.method === method);
    assert.equal(requests[index + 1].method, "session.permissions.configure");
  }
});

test("registered local provider preserves native sessions, host workspace and permission policy", async t => {
  const { root, cli } = nativeFixture(t);
  fs.writeFileSync(path.join(root, "role.instructions.md"), "Use this existing assigned role.");
  let sessionId;
  for (const restored of [false, true]) {
    const provider = await client(t, root, cli, true, [], true);
    const session = await provider.call(restored ? "session/load" : "session/new",
      { cwd: "/spool/local", ...(restored ? { sessionId } : {}) });
    if (!restored) sessionId = session.sessionId;
    else assert.equal(session.sessionId, sessionId);
    await provider.call("session/prompt", {
      sessionId, prompt: [{ type: "text", text: "/autopilot Check preauthorized permissions" }],
    });
    await provider.close();
  }
  const requests = fs.readFileSync(path.join(root, "native-requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  for (const request of requests.filter(request => ["session.create", "session.resume"].includes(request.method)))
    assert.equal(request.params.workingDirectory, root);
  assert.equal(requests.filter(request => request.method === "session.permissions.configure").length, 2);
});

test("registered local provider preserves ordinary ACP continuations without changing their prompts", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spool-local-acp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = path.join(root, "copilot.cjs");
  fs.writeFileSync(cli, `
const fs = require("node:fs"), path = require("node:path"), readline = require("node:readline");
if (!process.argv.includes("--allow-all") || process.argv.includes("--headless")) throw Error("ACP mode changed");
readline.createInterface({input:process.stdin}).on("line", line => {
 const request = JSON.parse(line);
 fs.appendFileSync(path.join(process.env.COPILOT_HOME, "requests.jsonl"), line + "\\n");
 let result = {};
 if (request.method === "initialize") result = {agentCapabilities:{loadSession:true}};
 if (request.method === "session/new") result = {sessionId:"12345678-1234-1234-1234-123456789012"};
 if (request.method === "session/prompt") result = {stopReason:"end_turn"};
 process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,result}) + "\\n");
});
`);
  const sessionId = "12345678-1234-1234-1234-123456789012";
  for (const restored of [false, true]) {
    const provider = await client(t, root, cli, false, [], "interactive");
    await provider.call(restored ? "session/load" : "session/new",
      { cwd: "/spool/local", ...(restored ? { sessionId } : {}) });
    await provider.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Keep my exact message." }] });
    await provider.close();
  }
  const requests = fs.readFileSync(path.join(root, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  for (const request of requests.filter(request => ["session/new", "session/load"].includes(request.method)))
    assert.equal(request.params.cwd, root);
  for (const request of requests.filter(request => request.method === "session/prompt"))
    assert.deepEqual(request.params.prompt, [{ type: "text", text: "Keep my exact message." }]);
});

test("registered local provider rejects a different workspace before starting the CLI", async t => {
  const { root, cli } = nativeFixture(t);
  fs.writeFileSync(path.join(root, "role.instructions.md"), "Use this existing assigned role.");
  const provider = await client(t, root, cli, true, [], true);
  await assert.rejects(provider.call("session/new", { cwd: root }), /workspace identity does not match/);
  await provider.close();
  assert.equal(fs.existsSync(path.join(root, "starts.jsonl")), false);
});

test("local Autopilot does not silently run when the requested permission policy was refused", async t => {
  const { root, cli } = nativeFixture(t);
  fs.writeFileSync(path.join(root, "reject-allow-all"), "");
  const provider = await client(t, root, cli, true, ["--allow-all"]);
  await assert.rejects(provider.call("session/new", { cwd: root }), /could not apply.*permission policy/);
  await provider.close();
  const requests = fs.readFileSync(path.join(root, "native-requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(!requests.some(request => request.method === "session.send"));
});

test("local Autopilot forwards ordinary command approvals to its ACP owner", async t => {
  const { root, cli } = nativeFixture(t), provider = await client(t, root, cli, true, ["--allow-all"]);
  const { sessionId } = await provider.call("session/new", { cwd: root });
  const turn = provider.call("session/prompt", {
    sessionId, prompt: [{ type: "text", text: "/autopilot Wait for ordinary command permission" }],
  });
  const deadline = Date.now() + 3000;
  let requests;
  do {
    requests = fs.readFileSync(path.join(root, "native-requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    if (requests.some(request => request.method === "session.permissions.handlePendingPermissionRequest")) break;
    assert.ok(Date.now() < deadline, "Command permission request was not resolved");
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (true);
  const approval = requests.find(request => request.method === "session.permissions.handlePendingPermissionRequest");
  if (approval.params.result.kind !== "approve-once")
    provider.send({ method: "session/cancel", params: { sessionId } });
  await turn;
  await provider.close();
  assert.deepEqual(approval.params.result, { kind: "approve-once" });
  assert.equal(provider.permissions.length, 1);
});

test("local Autopilot cancels and resumes without approving managed requests even in allow-all mode", async t => {
  const { root, cli } = nativeFixture(t), provider = await client(t, root, cli, true, ["--allow-all"]);
  const { sessionId } = await provider.call("session/new", { cwd: root });
  const turn = provider.call("session/prompt", {
    sessionId, prompt: [{ type: "text", text: "/autopilot Wait for permission" }],
  });
  const deadline = Date.now() + 10000;
  let requests;
  do {
    requests = fs.readFileSync(path.join(root, "native-requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    if (requests.some(request => request.method === "session.permissions.handlePendingPermissionRequest")) break;
    assert.ok(Date.now() < deadline, "Permission request was not resolved");
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (true);
  assert.deepEqual(requests.find(request => request.method === "session.permissions.handlePendingPermissionRequest").params.result,
    { kind: "user-not-available" });
  provider.send({ method: "session/cancel", params: { sessionId } });
  assert.equal((await turn).stopReason, "cancelled");
  assert.equal((await provider.call("session/prompt", {
    sessionId, prompt: [{ type: "text", text: "/autopilot Only new feedback" }],
  })).stopReason, "end_turn");
  assert.equal(fs.readFileSync(path.join(root, "starts.jsonl"), "utf8").trim().split("\n").length, 1);
  await provider.close();
});
