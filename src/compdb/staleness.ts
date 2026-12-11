import * as fs from 'fs';
import * as path from 'path';

/**
 * Cheap staleness heuristic for a compile_commands.json: newest mtime under the
 * project's Source/ tree vs the DB file mtime. Not a correctness proof — just
 * avoids pointless regeneration when sources are clearly newer.
 */
export function isCompileDbStale(dbPath: string, sourceDir: string, maxFiles = 5000): boolean {
  let dbMtime: number;
  try {
    dbMtime = fs.statSync(dbPath).mtimeMs;
  } catch {
    return true; // missing → stale
  }
  if (!fs.existsSync(sourceDir)) return false;

  let newest = 0;
  let visited = 0;
  const stack = [sourceDir];
  while (stack.length > 0 && visited < maxFiles) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      visited++;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'Intermediate' && e.name !== 'Binaries') stack.push(full);
      } else if (e.isFile()) {
        try {
          const m = fs.statSync(full).mtimeMs;
          if (m > newest) newest = m;
        } catch {
          // ignore
        }
      }
      if (visited >= maxFiles) break;
    }
  }
  return newest > dbMtime;
}
