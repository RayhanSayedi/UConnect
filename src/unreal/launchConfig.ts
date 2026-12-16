import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { createLogger } from '../core/logger';

const log = createLogger('launchconfig');

/**
 * Linux launch-config enforcement.
 *
 * UE on Linux does not fully support Wayland — the editor must run with
 * SDL_VIDEODRIVER=x11. And on low-power devices C++ debugging (llvm/lldb
 * via vscode-cpptools) is too heavy, so project launch configs should use
 * noDebug. This module checks the workspace .vscode/launch.json for a
 * cppdbg UnrealEditor configuration carrying both settings, and can add
 * or fix them automatically.
 */

export interface LaunchConfigStatus {
  /** Absolute path of the launch.json that was (or would be) checked. */
  file: string;
  exists: boolean;
  /** Index of the cppdbg config we manage, or -1. */
  configIndex: number;
  noDebug: boolean;
  x11: boolean;
  ok: boolean;
}

interface LaunchJson {
  version?: string;
  configurations?: any[];
  [k: string]: any;
}

/** Strip // line comments and /* *\/ block comments + trailing commas (launch.json is JSONC). */
function stripJsonComments(text: string): string {
  let out = '';
  let i = 0;
  let inStr = false;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') { out += n ?? ''; i += 2; continue; }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function readLaunchJson(file: string): LaunchJson | null {
  try {
    return JSON.parse(stripJsonComments(fs.readFileSync(file, 'utf8'))) as LaunchJson;
  } catch (e) {
    log.warn(`launch.json parse failed: ${file}`, e);
    return null;
  }
}

function writeLaunchJson(file: string, json: LaunchJson): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n');
}

/** Candidate launch.json files: project folder's .vscode first, then other workspace folders. */
export function launchJsonCandidates(projectDir: string | null): string[] {
  const dirs: string[] = [];
  if (projectDir) dirs.push(projectDir);
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    if (!dirs.includes(f.uri.fsPath)) dirs.push(f.uri.fsPath);
  }
  return dirs.map((d) => path.join(d, '.vscode', 'launch.json'));
}

/** Find the cppdbg config we manage: prefer one named like Unreal or Editor, else first cppdbg. */
function pickConfig(json: LaunchJson): number {
  const cfgs = json.configurations ?? [];
  const isCppdbg = (c: any) => c && (c.type === 'cppdbg' || c.type === 'cppvsdbg');
  let idx = cfgs.findIndex((c) => isCppdbg(c) && /unreal|editor/i.test(String(c.name ?? '')));
  if (idx < 0) idx = cfgs.findIndex(isCppdbg);
  return idx;
}

function envHasX11(config: any): boolean {
  const env = config?.environment;
  if (Array.isArray(env)) {
    return env.some((e: any) => e?.name === 'SDL_VIDEODRIVER' && e?.value === 'x11');
  }
  return false;
}

/** Inspect launch.json state without modifying anything. */
export function checkLaunchConfig(projectDir: string | null): LaunchConfigStatus {
  const file = launchJsonCandidates(projectDir)[0] ?? '';
  const json = file ? readLaunchJson(file) : null;
  const idx = json ? pickConfig(json) : -1;
  const config = idx >= 0 ? json!.configurations![idx] : null;
  const noDebug = config?.noDebug === true;
  const x11 = config ? envHasX11(config) : false;
  return {
    file: file || '(no workspace folder)',
    exists: !!json,
    configIndex: idx,
    noDebug,
    x11,
    ok: !!config && noDebug && x11,
  };
}

/**
 * Ensure the managed cppdbg config carries noDebug:true and
 * SDL_VIDEODRIVER=x11 — creating launch.json/config when missing.
 * Returns the file that was written.
 */
export function fixLaunchConfig(projectDir: string | null, engineRoot: string, uprojectPath: string): string {
  const file = launchJsonCandidates(projectDir)[0];
  if (!file) throw new Error('No workspace folder — cannot write launch.json.');

  let json = readLaunchJson(file) ?? { version: '0.2.0', configurations: [] };
  json.version = json.version ?? '0.2.0';
  json.configurations = Array.isArray(json.configurations) ? json.configurations : [];

  const idx = pickConfig(json);
  const editorBin = path.join(engineRoot, 'Engine', 'Binaries', 'Linux', 'UnrealEditor');
  const projectDirAbs = projectDir ?? path.dirname(uprojectPath);

  const base = {
    name: 'UnrealEditor (UConnect)',
    type: 'cppdbg',
    request: 'launch',
    program: editorBin,
    args: [uprojectPath],
    stopAtEntry: false,
    cwd: projectDirAbs,
    environment: [{ name: 'SDL_VIDEODRIVER', value: 'x11' }],
    externalConsole: false,
    MIMode: 'gdb',
    setupCommands: [
      { description: 'Enable pretty-printing', text: '-enable-pretty-printing', ignoreFailures: true },
    ],
  };

  if (idx >= 0) {
    const c = json.configurations[idx];
    // Fill missing fields, never clobber user settings.
    for (const [k, v] of Object.entries(base)) {
      if (c[k] === undefined) c[k] = v;
    }
    c.noDebug = true;
    if (!Array.isArray(c.environment)) c.environment = [];
    const existing = c.environment.find((e: any) => e?.name === 'SDL_VIDEODRIVER');
    if (existing) existing.value = 'x11';
    else c.environment.push({ name: 'SDL_VIDEODRIVER', value: 'x11' });
  } else {
    json.configurations.push({ ...base, noDebug: true });
  }

  writeLaunchJson(file, json);
  log.info(`Wrote launch config -> ${file}`);
  return file;
}

/**
 * Check + prompt + optionally fix. Called before launching on Linux.
 * Returns after the user has been notified; never blocks the launch
 * itself for longer than the prompt.
 */
export async function ensureLinuxLaunchConfig(projectDir: string | null, engineRoot: string, uprojectPath: string): Promise<void> {
  const status = checkLaunchConfig(projectDir);
  if (status.ok) return;

  const missing: string[] = [];
  if (!status.exists || status.configIndex < 0) missing.push('no cppdbg UnrealEditor config found');
  else {
    if (!status.noDebug) missing.push('noDebug is not true');
    if (!status.x11) missing.push('SDL_VIDEODRIVER=x11 is not set');
  }

  const choice = await vscode.window.showWarningMessage(
    `UConnect: Linux launch config needs attention (${missing.join(', ')}).\n\n` +
    'Unreal on Linux requires SDL_VIDEODRIVER=x11 (Wayland unsupported). ' +
    'noDebug avoids the heavy C++ debugger startup.',
    'Add/Fix launch.json',
    'Open Setup',
    'Dismiss',
  );

  if (choice === 'Add/Fix launch.json') {
    try {
      const file = fixLaunchConfig(projectDir, engineRoot, uprojectPath);
      vscode.window.showInformationMessage(`UConnect: launch.json updated — ${file}`);
    } catch (e) {
      vscode.window.showErrorMessage(`UConnect: could not update launch.json: ${e instanceof Error ? e.message : e}`);
    }
  } else if (choice === 'Open Setup') {
    await vscode.commands.executeCommand('uconnect.openSetup');
  }
}
