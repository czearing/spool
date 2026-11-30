import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function preserveFailedPnpmPatch(root, output = "") {
  const marker = "[ERR_PNPM_PATCH_FAILED] Could not apply patch ";
  const line = output.split("\n").find(value => value.startsWith(marker));
  if (!line) return null;
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  if (!manifest.packageManager?.startsWith("pnpm@")) return null;
  const separator = line.lastIndexOf(" to ");
  if (separator < marker.length) return null;
  const store = path.resolve(root, "node_modules", ".pnpm");
  const relative = path.relative(store, line.slice(separator + 4).trim());
  const parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts.some(part => !part || part === "." || part === "..") ||
      !parts[0].includes("patch_hash=") || parts[1] !== "node_modules" ||
      parts.length !== (parts[2]?.startsWith("@") ? 4 : 3)) return null;
  const snapshot = path.join(store, parts[0]);
  if (!fs.existsSync(snapshot)) return null;
  const entry = fs.lstatSync(snapshot);
  const physicalRoot = fs.realpathSync.native(root);
  if (!entry.isDirectory() || entry.isSymbolicLink() ||
      !fs.realpathSync.native(store).startsWith(physicalRoot + path.sep)) return null;
  const directory = path.join(root, "node_modules", ".ci-patch-recovery", randomUUID());
  fs.mkdirSync(directory, { recursive: true });
  const backup = path.join(directory, parts[0]);
  fs.renameSync(snapshot, backup);
  fs.writeFileSync(path.join(directory, "recovery.json"), JSON.stringify({
    snapshot, backup, diagnostic: line, createdAt: new Date().toISOString(),
  }));
  return { snapshot, backup };
}
