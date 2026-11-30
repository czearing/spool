import path from "node:path";
import { readdirSync } from "node:fs";
import { publicationUrl, readPublication, readPublications } from "../packages/bohemia-agent-tooling/src/publications.js";
import { readJson, samePath } from "./spool-files.mjs";

const belongs = (store, record) => record?.projectRoot && samePath(record.projectRoot, store.root);
const identity = record => record?.prUrl ? publicationUrl(record.prUrl) : JSON.stringify(record);

function currentConversation(store, record) {
  const task = record && store.task(record.taskId);
  if (record?.sessionId && task?.session_id && record.sessionId !== task.session_id) {
    const directory = path.join(store.records, "copilot-usage", task.session_id);
    const imported = readJson(path.join(directory, "conversation-import.json"));
    const provider = readJson(path.join(directory, "provider.json"));
    const configured = readJson(path.join(store.root, "spool.json"))?.copilotProviders?.[task.agent];
    const args = configured?.args, index = Array.isArray(args) ? args.indexOf("--config") : -1;
    const profile = index >= 0 && path.isAbsolute(args[index + 1] || "") ? readJson(args[index + 1]) : null;
    if (task.agent === record.agent && task.session_config?.agent === record.agent &&
        JSON.stringify(task.session_config.provider) === JSON.stringify(configured) &&
        profile && provider?.codespace === profile.codespace && provider.root === profile.remoteRoot &&
        provider.sshHost === profile.sshHost &&
        imported?.ok === true && imported.dryRun === false && imported.textVerified === true &&
        imported.externalId === record.sessionId && imported.sessionId === task.session_id &&
        /^[a-f0-9]{64}$/.test(imported.transcriptSha256 || "") &&
        imported.imported?.messages > 0 && Array.isArray(imported.diagnostics) && !imported.diagnostics.length)
      return { ...record, sessionId: task.session_id, continuity: {
        kind: "verified_conversation_import", originalSessionId: record.sessionId,
        sessionId: task.session_id, transcriptSha256: imported.transcriptSha256,
      } };
  }
  if (!record?.deferred || record.sessionId != null) return record;
  if (!task?.session_id) return record;
  const context = readJson(path.join(store.records, "creator-contexts", `${task.id}.json`));
  const descriptor = readJson(path.join(store.root, "controls", "executions", `${task.id}.json`)) || context;
  const activated = context?.version === 1 && context.originKind === "spool" &&
    samePath(context.projectRoot, store.root) &&
    context.taskId === task.id && context.agent === task.agent && context.sessionId === task.session_id &&
    typeof context.providerToken === "string" && context.providerToken.startsWith("spool-provider-") &&
    (context.providerToken === task.provider?.token ||
      !task.provider?.token && ["completed", "failed"].includes(task.status));
  if (!(task.deferred_session || task.deferred_pr_owner || activated) || task.agent !== record.agent ||
      descriptor?.taskId !== task.id || descriptor.agent !== task.agent || descriptor.sessionId !== task.session_id)
    throw new Error("Reserved publishing conversation does not match its saved execution identity");
  return { ...record, sessionId: task.session_id, ...(activated ? { deferred: false } : {}) };
}

export function publicationsForProject(store, registry = readJson(path.join(store.records, "ownership.json")), matches = () => true) {
  if (registry && (registry.version !== 1 || !Array.isArray(registry.pullRequests)))
    throw new Error("Invalid historical publication registry");
  let historical = [];
  const directory = path.join(store.records, "native-creators");
  try {
    historical = readdirSync(directory).filter(name => name.endsWith(".json"))
      .map(name => readJson(path.join(directory, name)));
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const publications = readPublications(store.publicationDirectory);
  const current = publications.filter(record => belongs(store, record));
  const recorded = new Set(publications.map(identity));
  return [...current, ...[...(registry?.pullRequests || []), ...historical].filter(record => !recorded.has(identity(record)))]
    .filter(matches)
    .map(record => currentConversation(store, record));
}

export function publicationForTask(store, taskId, { prId, prUrl, branch } = {}) {
  const matches = record => record?.taskId === taskId &&
    (prId == null || String(record.prId) === String(prId)) &&
    (!prUrl || record.prUrl && publicationUrl(record.prUrl) === publicationUrl(prUrl)) &&
    (!branch || record.branch === branch);
  if (prUrl) {
    const record = readPublication(prUrl, store.publicationDirectory);
    if (record) return belongs(store, record) && matches(record) ? currentConversation(store, record) : null;
  }
  const records = readPublications(store.publicationDirectory).filter(record => belongs(store, record) && matches(record));
  if (records.length > 1) throw new Error("Publication lookup requires a PR or branch, not just a task");
  if (records.length === 1) return currentConversation(store, records[0]);
  const previous = readJson(path.join(store.records, "native-creators", `${taskId}.json`));
  if (previous?.prUrl) {
    const current = readPublication(previous.prUrl, store.publicationDirectory);
    if (current) return belongs(store, current) && matches(current) ? currentConversation(store, current) : null;
  }
  return matches(previous) ? currentConversation(store, previous) : null;
}

export function taskHasPublication(store, taskId) {
  return publicationsForProject(store, undefined, record => record.taskId === taskId).length > 0;
}
