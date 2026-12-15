import * as fs from 'fs';
import * as path from 'path';
import { EnvSnapshot } from '../core/types';
import { UConnectConfig } from '../core/config';
import { PlatformInfo } from '../platform/paths';
import { resolveBundledCompiler, resolveProjectGenerator, resolveUbtLauncher } from '../unreal/engine';
import { findEngineDefinitionsHeader } from '../unreal/includePaths';
import { detectEngineIndex, findClangdIndexer } from '../index/engineIndex';

export type RequirementStatus = 'ok' | 'missing' | 'warn' | 'info';

export interface RequirementCheck {
  id: string;
  label: string;
  status: RequirementStatus;
  detail: string;
  /** Command to offer as remediation, if any. */
  fixCommand?: string;
}

function fileExists(p: string | null | undefined): boolean {
  if (!p) return false;
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function dirExists(p: string | null | undefined): boolean {
  if (!p) return false;
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/**
 * Verify everything UConnect needs for full functionality and report a
 * per-requirement status row for the Indexing view. Pure/read-only — never
 * installs or mutates anything.
 */
export function checkRequirements(
  snap: EnvSnapshot | null,
  config: UConnectConfig,
  info: PlatformInfo,
  managedIndexerDir: string | null,
): RequirementCheck[] {
  const checks: RequirementCheck[] = [];
  const engine = snap?.engine ?? null;
  const project = snap?.project ?? null;
  const platformDir = info.isWindows ? 'Windows' : info.isMac ? 'Mac' : 'Linux';

  // UClangd — required for all C++ intelligence.
  if (snap?.clangd) {
    checks.push({
      id: 'clangd',
      label: 'UClangd',
      status: snap.clangd.kind === 'uclangd' ? 'ok' : 'warn',
      detail: `${snap.clangd.version}${snap.clangd.kind === 'uclangd' ? ' (UClangd)' : ' (not a UClangd build!)'} — ${snap.clangd.path}`,
      fixCommand: snap.clangd.kind === 'uclangd' ? undefined : 'uconnect.openSetup',
    });
  } else {
    checks.push({
      id: 'clangd',
      label: 'UClangd',
      status: 'missing',
      detail: 'No UClangd binary found. Run UConnect Setup to build or locate one.',
      fixCommand: 'uconnect.openSetup',
    });
  }

  // clangd-indexer — required only for the shared engine static index.
  const indexer = findClangdIndexer(snap?.clangd?.path ?? null, config.clangdIndexerPath, managedIndexerDir, info);
  if (indexer) {
    checks.push({
      id: 'clangd-indexer',
      label: 'clangd-indexer',
      status: 'ok',
      detail: indexer,
    });
  } else {
    checks.push({
      id: 'clangd-indexer',
      label: 'clangd-indexer',
      status: 'warn',
      detail: 'Not found — needed to build the shared engine index (engine-wide Find References).',
      fixCommand: 'uconnect.installClangdIndexer',
    });
  }

  // UE bundled clang++ — clangd uses it via --query-driver for system includes.
  if (engine) {
    const compiler = resolveBundledCompiler(engine.rootPath, info);
    checks.push({
      id: 'bundled-compiler',
      label: 'UE bundled clang++',
      status: fileExists(compiler) ? 'ok' : 'warn',
      detail: compiler ?? 'Not found under Engine/Extras — clangd may miss system headers.',
    });
  }

  // UBT / project file generation.
  if (engine) {
    const generator = resolveProjectGenerator(engine.rootPath, info);
    const launcher = resolveUbtLauncher(engine.rootPath, info);
    checks.push({
      id: 'ubt',
      label: 'UnrealBuildTool',
      status: fileExists(generator) || fileExists(launcher) ? 'ok' : 'warn',
      detail: generator ?? launcher ?? 'Build scripts not found under Engine/Build/BatchFiles.',
      fixCommand: fileExists(generator) || fileExists(launcher) ? undefined : 'uconnect.generateCompilationDatabase',
    });
  }

  // Engine Definitions.h — needed for a clean static-index build.
  if (engine) {
    const defs = findEngineDefinitionsHeader(engine.rootPath, platformDir, project?.projectDir ?? null);
    checks.push({
      id: 'definitions-header',
      label: 'UBT Definitions.h',
      status: defs ? 'ok' : 'warn',
      detail: defs ?? 'Not found — engine index build may produce partial results.',
    });
  }

  // Static engine index itself — informational, not a hard requirement.
  if (engine) {
    const idx = detectEngineIndex(engine);
    const sizeMb = idx.sizeBytes > 0 ? ` (${(idx.sizeBytes / 1024 / 1024).toFixed(0)} MB)` : '';
    checks.push({
      id: 'engine-index',
      label: 'Engine static index',
      status: idx.state === 'ready' ? 'ok' : idx.state === 'stale' ? 'warn' : 'info',
      detail: idx.state === 'ready'
        ? `Ready${sizeMb} — ${idx.idxPath}`
        : idx.state === 'stale'
          ? `Stale (engine changed)${sizeMb} — rebuild recommended`
          : 'Not built — engine-wide Find References unavailable until built.',
      fixCommand: 'uconnect.buildEngineIndex',
    });
  }

  return checks;
}
