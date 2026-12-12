import * as fs from 'fs';
import * as path from 'path';

/** Locate the project's primary .Build.cs file. */
export function findBuildCsPath(projectDir: string, projectName: string): string | null {
  const sourceDir = path.join(projectDir, 'Source');
  const preferred = path.join(sourceDir, projectName, `${projectName}.Build.cs`);
  if (fs.existsSync(preferred)) return preferred;
  // Fallback: first *.Build.cs found one level under Source/<Module>/.
  try {
    for (const mod of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      if (!mod.isDirectory()) continue;
      const dir = path.join(sourceDir, mod.name);
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.Build.cs')) return path.join(dir, f);
      }
    }
    // Some projects keep Build.cs directly in Source/.
    for (const f of fs.readdirSync(sourceDir)) {
      if (f.endsWith('.Build.cs')) return path.join(sourceDir, f);
    }
  } catch {
    // no Source dir
  }
  return null;
}

export type DepScope = 'Public' | 'Private';

/**
 * Collect module names listed in Public/PrivateDependencyModuleNames of a
 * .Build.cs file. Heuristic: quoted strings inside each dependency-list
 * region (up to the next *DependencyModuleNames keyword). Covers both
 * AddRange(new string[] {...}) and .Add("...") forms.
 */
export function buildCsDependencies(content: string): Set<string> {
  const deps = new Set<string>();
  const re = /(Public|Private)DependencyModuleNames/g;
  const marks: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) marks.push(m.index);
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i]!;
    const end = i + 1 < marks.length ? marks[i + 1]! : Math.min(content.length, start + 50000);
    const region = content.slice(start, end);
    for (const q of region.matchAll(/"([^"]+)"/g)) {
      if (q[1]) deps.add(q[1]);
    }
  }
  return deps;
}

/**
 * Return Build.cs content with `moduleName` added to the given dependency
 * scope's module list, or null when the edit can't be applied safely.
 * Handles the common `XDependencyModuleNames.AddRange(new string[] { ... })`
 * form plus simple `.Add(...)` lists.
 */
export function addModuleToBuildCs(content: string, moduleName: string, scope: DepScope): string | null {
  if (content.includes(`"${moduleName}"`)) return null; // already present

  const listName = `${scope}DependencyModuleNames`;
  // 1) AddRange(new string[] { ... }) — append before the closing brace so
  //    the new module lands at the END of the list.
  const addRangeRe = new RegExp(`${listName}\\.AddRange\\(new string\\[\\]\\s*\\{`);
  const m = addRangeRe.exec(content);
  if (m) {
    const bodyStart = m.index + m[0].length;
    const braceIdx = content.indexOf('}', bodyStart);
    if (braceIdx !== -1) {
      const region = content.slice(bodyStart, braceIdx);
      if (!region.includes('\n')) {
        // Single-line list: { "A", "B" } — insert inline before the brace.
        let pos = braceIdx;
        while (pos > bodyStart && content[pos - 1] === ' ') pos--;
        const prev = pos > bodyStart ? content[pos - 1] : '{';
        const text = prev === '{' ? `"${moduleName}" `
          : prev === ',' ? `"${moduleName}", `
          : `, "${moduleName}"`;
        return content.slice(0, pos) + text + content.slice(pos);
      }
      // Multi-line list — append before the closing-brace line, matching
      // the indentation of the existing entries. Add a comma after the
      // last entry first when it doesn't already have one.
      const indentMatch = /\n([ \t]*)"[^"]+"\s*,?\s*\n/.exec(region);
      const indent = indentMatch?.[1] ?? '\t\t';
      let p = braceIdx;
      while (p > bodyStart && /\s/.test(content[p - 1]!)) p--;
      const needsComma = content[p - 1] === '"';
      const lineStart = content.lastIndexOf('\n', braceIdx) + 1;
      return content.slice(0, p) + (needsComma ? ',' : '') + content.slice(p, lineStart)
        + `${indent}"${moduleName}",\n` + content.slice(lineStart);
    }
    const insertAt = bodyStart;
    return content.slice(0, insertAt) + ` "${moduleName}",` + content.slice(insertAt);
  }

  // 2) Existing .Add("...") — append a new .Add line after the last one in that list's block.
  const addRe = new RegExp(`${listName}\\.Add\\("[^"]*"\\)`, 'g');
  let last: RegExpExecArray | null = null;
  let mm: RegExpExecArray | null;
  while ((mm = addRe.exec(content)) !== null) last = mm;
  if (last) {
    const lineEnd = content.indexOf('\n', last.index + last[0].length);
    const at = lineEnd === -1 ? content.length : lineEnd + 1;
    const indentMatch = /([ \t]*)$/.exec(content.slice(0, last.index).split('\n').pop() ?? '');
    const indent = indentMatch?.[1] ?? '\t\t';
    return content.slice(0, at) + `${indent}${listName}.Add("${moduleName}");\n` + content.slice(at);
  }

  // 3) No dependency list at all — add one after the base(Target) initializer.
  const baseRe = /base\(Target\)\s*(:\s*base\(Target\))?\s*\n?\s*\{/;
  const b = baseRe.exec(content);
  if (b) {
    const insertAt = b.index + b[0].length;
    return content.slice(0, insertAt) + `\n\t\t${listName}.Add("${moduleName}");\n` + content.slice(insertAt);
  }
  return null;
}

export interface UprojectPluginInfo {
  content: string;
  plugins: Array<{ Name?: string; Enabled?: boolean }>;
}

export function readUproject(pathToFile: string): UprojectPluginInfo | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(pathToFile, 'utf8')) as { Plugins?: Array<{ Name?: string; Enabled?: boolean }> };
    return { content: fs.readFileSync(pathToFile, 'utf8'), plugins: parsed.Plugins ?? [] };
  } catch {
    return null;
  }
}

/**
 * Return .uproject JSON text with `pluginName` enabled, or null when the
 * plugin is already enabled. Preserves tab indentation.
 */
export function enablePluginInUproject(uprojectPath: string, pluginName: string): string | null {
  const raw = fs.readFileSync(uprojectPath, 'utf8');
  let parsed: { Plugins?: Array<{ Name?: string; Enabled?: boolean }> };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  parsed.Plugins = parsed.Plugins ?? [];
  const existing = parsed.Plugins.find((p) => p.Name === pluginName);
  if (existing) {
    if (existing.Enabled === true) return null; // already enabled
    existing.Enabled = true;
  } else {
    parsed.Plugins.push({ Name: pluginName, Enabled: true });
  }
  return JSON.stringify(parsed, null, '\t');
}
