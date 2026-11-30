import path from "node:path";
import { lstatSync } from "node:fs";

export function relativeWorktreePath(root: string | undefined, target: string): string | undefined {
  if (!root || !target || target.includes("\0")) return;
  const base = path.resolve(root);
  const relative = path.relative(base, path.resolve(base, target));
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes("..")) return;
  let current = base;
  try {
    for (const part of ["", ...relative.split(path.sep)]) {
      current = path.join(current, part);
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    }
  } catch { return; }
  return relative.split(path.sep).join("/");
}
