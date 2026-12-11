import * as fs from 'fs';
import * as path from 'path';
import { BuildTargetInfo } from '../core/types';
import { Logger } from '../core/logger';

const log = new Logger('unreal.targets');

/**
 * Discover UBT targets by scanning Source/<Module>/ for *Target.cs files.
 * Unreal target files declare classes like `public class UConnectProbeEditorTarget : TargetRules`.
 */
export function discoverBuildTargets(projectDir: string): BuildTargetInfo[] {
  const sourceDir = path.join(projectDir, 'Source');
  const targets: BuildTargetInfo[] = [];
  let modules: fs.Dirent[];
  try {
    modules = fs.readdirSync(sourceDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const projectName = path.basename(projectDir);

  for (const mod of modules) {
    if (!mod.isDirectory()) continue;
    const moduleDir = path.join(sourceDir, mod.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(moduleDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.Target.cs')) continue;
      const filePath = path.join(moduleDir, f.name);
      let content: string;
      try {
        content = fs.readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }
      // Match "class <Name>Target" or fallback to filename minus .Target.cs
      const classMatch = content.match(/class\s+(\w+Target)\b/);
      const baseName = f.name.replace(/\.Target\.cs$/, '');
      const targetName = classMatch?.[1] ?? `${projectName}${baseName}`;
      targets.push(classifyTarget(targetName));
    }
  }

  // De-duplicate and sort: Editor first, then Game, then others.
  const seen = new Set<string>();
  const unique = targets.filter((t) => {
    if (seen.has(t.name)) return false;
    seen.add(t.name);
    return true;
  });
  const order = { editor: 0, game: 1, server: 2, other: 3 } as const;
  unique.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
  log.debug(`Discovered ${unique.length} build target(s): ${unique.map((t) => t.name).join(', ')}`);
  return unique;
}

function classifyTarget(name: string): BuildTargetInfo {
  const lower = name.toLowerCase();
  let kind: BuildTargetInfo['kind'] = 'other';
  if (lower.endsWith('editortarget') || lower.endsWith('editor')) kind = 'editor';
  else if (lower.endsWith('gametarget') || lower.endsWith('game')) kind = 'game';
  else if (lower.endsWith('servertarget') || lower.endsWith('server')) kind = 'server';
  const isPrimary = kind === 'editor';
  return { name, kind, isPrimary };
}
