import { profile } from "./sources.mjs";

const parameters = {
  "pr-reviewer": [["maxAgeDays", 30, 1, 3650], ["revisionSettleSeconds", 120, 0, 86400]],
  livesite: [["maxBuilds", 10, 1, 100], ["stuckMinutes", 90, 1, 10080],
    ["persistentFailureMinutes", 60, 1, 10080], ["alertCooldownHours", 6, 0, 720]],
  "pr-updater": [["quietMinutes", 10, 0, 10080], ["retryMinutes", 120, 1, 10080]],
  spelling: [], perf: [["maxOpenPrs", 3, 1, 3]], ci: [["maxOpenPrs", 1, 1, 1]],
  backlog: [["parentWorkItem", 1, 1, 2147483647], ["maxOpenPrs", 3, 1, 5]],
};
export function managedParameters(id, setting) {
  const base = profile(id), result = {};
  const fields = parameters[id];
  if (setting.parameters != null && (typeof setting.parameters !== "object" || Array.isArray(setting.parameters) ||
      Object.keys(setting.parameters).some(key => !fields.some(([name]) => name === key))))
    throw new Error(`Unsupported policy parameters for ${id}.`);
  for (const [key, fallback, min, max] of fields) {
    const value = setting.parameters?.[key] ?? base[key] ?? fallback;
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw new Error(`${key} must be an integer from ${min} to ${max}.`);
    result[key] = value;
  }
  return result;
}
export function handoffInstructions(setting) {
  const value = setting.handoff_instructions ?? "";
  if (typeof value !== "string" || value.length > 16384 || value.includes("\0"))
    throw new Error("Additional task instructions must be text under 16,385 characters.");
  return value;
}
export const withHandoffInstructions = (prompt, instructions = "") =>
  instructions.trim() ? `${prompt}\n\n## Additional runner instructions\n${instructions}` : prompt;
