import { realpathSync } from "fs";
import { basename, dirname, join, resolve, sep } from "path";

// Shared across MCP clients. Directory reservations protect children during recursive retention.
const owners = new Set<string>();

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try { return realpathSync(absolute); }
  catch (e: any) {
    if (e?.code !== "ENOENT") throw e;
    return join(realpathSync(dirname(absolute)), basename(absolute));
  }
}

function overlaps(key: string): boolean {
  for (const held of owners) {
    if (key === held || key.startsWith(held + sep) || held.startsWith(key + sep)) return true;
  }
  return false;
}

export function outputInUse(path: string): boolean {
  return overlaps(canonicalPath(path));
}

export function reserveOutput(path: string): () => void {
  const key = canonicalPath(path);
  if (overlaps(key)) throw new Error(`another active capture is already writing ${path}`);
  owners.add(key);
  return () => { owners.delete(key); };
}
