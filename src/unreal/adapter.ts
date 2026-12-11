import { EngineInfo } from '../core/types';
import {
  resolveUbtLauncher,
  resolveProjectGenerator,
  resolveBundledCompiler,
  readEngineVersion,
} from './engine';
import { PlatformInfo, getPlatform } from '../platform/paths';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Engine adapter: encapsulates per-Unreal-version differences so the core
 * extension stays version-agnostic. New minor versions should be handled by
 * capability detection inside an adapter, not by rewriting core logic.
 */
export interface EngineAdapter {
  readonly id: string;
  /** Whether this adapter can drive the given engine installation. */
  supports(engine: EngineInfo): boolean;
  /** Human-readable capability summary for diagnostics. */
  describeCapabilities(engine: EngineInfo): string[];
  ubtLauncherPath(engine: EngineInfo): string | null;
  projectGeneratorPath(engine: EngineInfo): string | null;
  bundledCompilerPath(engine: EngineInfo): string | null;
  /** Directory (relative to project root) where UBT writes VS Code compile DBs. */
  compileCommandsDir(projectDir: string): string;
  /** File name pattern UBT uses for the project-specific JSON DB. */
  compileCommandsJsonName(projectName: string): string;
}

class Unreal5Adapter implements EngineAdapter {
  readonly id = 'ue5';

  supports(engine: EngineInfo): boolean {
    return (engine.major ?? 0) >= 5;
  }

  describeCapabilities(engine: EngineInfo): string[] {
    const caps: string[] = [];
    caps.push('UBT batch-file launcher');
    caps.push('GenerateProjectFiles.sh -vscode compile DB generation');
    caps.push('compileCommands_<Project>.json layout');
    if ((engine.minor ?? 0) >= 4) caps.push('C++20 language standard');
    return caps;
  }

  ubtLauncherPath(engine: EngineInfo): string | null {
    return resolveUbtLauncher(engine.rootPath, currentPlatform());
  }

  projectGeneratorPath(engine: EngineInfo): string | null {
    return resolveProjectGenerator(engine.rootPath, currentPlatform());
  }

  bundledCompilerPath(engine: EngineInfo): string | null {
    return resolveBundledCompiler(engine.rootPath, currentPlatform());
  }

  compileCommandsDir(projectDir: string): string {
    return path.join(projectDir, '.vscode');
  }

  compileCommandsJsonName(projectName: string): string {
    return `compileCommands_${projectName}.json`;
  }
}

// The platform is process-global; adapters read it lazily so tests can stub getPlatform.
function currentPlatform(): PlatformInfo {
  return getPlatform();
}

const ADAPTERS: EngineAdapter[] = [new Unreal5Adapter()];

/** Select the best adapter for an engine, or null if none supports it. */
export function getEngineAdapter(engine: EngineInfo | null): EngineAdapter | null {
  if (!engine) return null;
  return ADAPTERS.find((a) => a.supports(engine)) ?? null;
}

/** Verify an adapter's expected files actually exist for this engine. */
export function verifyAdapter(engine: EngineInfo, adapter: EngineAdapter): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  const checks: Array<[string | null, string]> = [
    [adapter.ubtLauncherPath(engine), 'UBT launcher'],
    [adapter.projectGeneratorPath(engine), 'project generator'],
    [adapter.bundledCompilerPath(engine), 'bundled compiler'],
  ];
  for (const [p, label] of checks) {
    if (!p || !fs.existsSync(p)) missing.push(label);
  }
  return { ok: missing.length === 0, missing };
}

export { readEngineVersion };
