import { resolve } from "node:path";

/** A `[path#TAG]` section header of omp's edit tool input. */
const EDIT_SECTION_HEADER = /^\[(.+)#[0-9A-Fa-f]{4}\]$/gm;

/** Internal URLs (`local://`, `agent://`) are not files of the tree. */
function resolveFilePaths(paths: unknown[], cwd: string): string[] {
  return paths
    .filter((path): path is string => typeof path === "string" && path.trim() !== "" && !path.includes("://"))
    .map(path => resolve(cwd, path));
}

/** Absolute paths of the files an omp `write` or `edit` tool call targets. */
export function getObservedToolActivityPaths(toolName: string, input: unknown, cwd: string): string[] {
  if (!input || typeof input !== "object") return [];
  const fields = input as Record<string, unknown>;
  if (toolName === "write") return resolveFilePaths([fields.path], cwd);
  if (toolName !== "edit") return [];
  // One call edits several files: each section opens with its own header.
  if (typeof fields.input === "string") {
    return resolveFilePaths([...fields.input.matchAll(EDIT_SECTION_HEADER)].map(match => match[1]), cwd);
  }
  return resolveFilePaths([fields.path], cwd);
}
