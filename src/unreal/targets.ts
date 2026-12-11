import * as fs from 'fs';
import * as path from 'path';
import { BuildTargetInfo } from '../core/types';
import { Logger } from '../core/logger';

const log = new Logger('unreal.targets');

interface RawTarget {
  name: string;
  type?: string;
}

/**
 * Discover UBT targets by scanning Source/ for *Target.cs files — both at
 * Source/<Module>/ and directly under Source/ (Unreal allows both layouts).
 * The authoritative target type comes from `Type = TargetType.X;` in the file;
 * name heuristics are only a fallback.
 */
export function discoverBuildTargets(projectDir: string): BuildTargetInfo[] {
  const sourceDir = path.join(projectDir, 'Source');
  const raw: RawTarget[] = [];
  const projectName = path.basename(projectDir);

  const scanDir = (dir: string) => {
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.Target.cs')) continue;
      const filePath = path.join(dir, f.name);
      let content: string;
      try {
        content = fs.readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }
      // UBT names targets after the .Target.cs filename stem
      // (UConnectProbeEditor.Target.cs -> "UConnectProbeEditor"), NOT the
      // C# class name (UConnectProbeEditorTarget). The class regex is kept
      // only as a sanity fallback.
      const baseName = f.name.replace(/\.Target\.cs$/, '');
      const classMatch = content.match(/class\s+(\w+Target)\b/);
      const name = baseName || (classMatch?.[1] ?? '').replace(/Target$/, '') || projectName;
      const typeMatch = content.match(/Type\s*=\s*TargetType\.(\w+)/);
      raw.push({ name, type: typeMatch?.[1] });
    }
  };

  scanDir(sourceDir);
  try {
    for (const mod of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      if (mod.isDirectory()) scanDir(path.join(sourceDir, mod.name));
    }
  } catch {
    // no Source dir
  }

  const seen = new Set<string>();
  const targets = raw.filter((t) => {
    if (seen.has(t.name)) return false;
    seen.add(t.name);
    return true;
  }).map((t) => toBuildTarget(t, projectName));

  const order = { editor: 0, game: 1, server: 2, other: 3 } as const;
  targets.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
  log.debug(`Discovered ${targets.length} build target(s): ${targets.map((t) => t.name).join(', ')}`);
  return targets;
}

function toBuildTarget(raw: RawTarget, projectName: string): BuildTargetInfo {
  let kind: BuildTargetInfo['kind'] = 'other';
  switch ((raw.type ?? '').toLowerCase()) {
    case 'editor': kind = 'editor'; break;
    case 'game': kind = 'game'; break;
    case 'server': kind = 'server'; break;
    case 'program': kind = 'other'; break;
    default:
      kind = classifyByName(raw.name, projectName);
  }
  return { name: raw.name, kind, isPrimary: kind === 'editor' };
}

function classifyByName(name: string, projectName: string): BuildTargetInfo['kind'] {
  const lower = name.toLowerCase();
  if (lower === projectName.toLowerCase()) return 'game';
  if (lower.endsWith('editortarget') || lower.endsWith('editor')) return 'editor';
  if (lower.endsWith('gametarget') || lower.endsWith('game')) return 'game';
  if (lower.endsWith('servertarget') || lower.endsWith('server')) return 'server';
  return 'other';
}
