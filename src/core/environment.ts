import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { EnvSnapshot, EnvIssue, ProjectInfo, EngineInfo } from './types';
import { UConnectConfig } from './config';
import { getPlatform, PlatformInfo } from '../platform/paths';
import { findUprojectFiles, parseUproject, projectNameFromUproject, isUprojectFile } from '../unreal/uproject';
import { discoverEngines, defaultEngineSearchRoots, isEngineRoot, resolveUbtLauncher, resolveBundledCompiler, resolveProjectGenerator } from '../unreal/engine';
import { getEngineAdapter } from '../unreal/adapter';
import { discoverBuildTargets } from '../unreal/targets';
import { detectClangd } from '../clangd/discovery';
import { discoverCompileDatabases, selectCompileDatabase, findRspDirectory } from '../compdb/discovery';
import { engineIncludeInfo, engineUhtDirs, projectUhtDirs, centralApiDefines, includeFlags, engineHeaderFiles } from '../unreal/includePaths';
import { syncManagedDb, MANAGED_DIR, CompileCommandEntry } from '../compdb/managed';
import { detectEngineIndex } from '../index/engineIndex';
import { isCompileDbStale } from '../compdb/staleness';
import { Logger } from './logger';

const log = new Logger('env');
const SELECTED_ENGINE_KEY = 'uconnect.selectedEnginePath';

export interface WorkspaceContext {
  /** Absolute path of the first workspace folder, or null. */
  rootPath: string | null;
  platform: PlatformInfo;
}

export function getWorkspaceContext(): WorkspaceContext {
  const folders = vscode.workspace.workspaceFolders;
  return {
    rootPath: folders && folders.length > 0 ? folders[0]!.uri.fsPath : null,
    platform: getPlatform(),
  };
}

/** Build a ProjectInfo for a .uproject file. */
export function projectInfoFromUproject(uprojectPath: string): ProjectInfo {
  const fileName = path.basename(uprojectPath);
  const projectDir = path.dirname(uprojectPath);
  let engineAssociation = '';
  try {
    const parsed = parseUproject(uprojectPath);
    engineAssociation = parsed.EngineAssociation ?? '';
  } catch (e) {
    log.warn(`Could not parse ${uprojectPath}`, e);
  }
  return {
    uprojectPath,
    projectDir,
    fileName,
    name: projectNameFromUproject(fileName),
    engineAssociation,
    hasSourceDir: fs.existsSync(path.join(projectDir, 'Source')),
  };
}

/** Discover the primary project in the workspace. */
export function discoverProject(rootPath: string | null): ProjectInfo | null {
  if (!rootPath) return null;
  const uprojects = findUprojectFiles(rootPath);
  if (uprojects.length === 0) return null;
  // If multiple, prefer one at workspace root, else first sorted.
  const atRoot = uprojects.filter((p) => path.dirname(p) === rootPath);
  return projectInfoFromUproject(atRoot[0] ?? uprojects[0]!);
}

/** Match an EngineAssociation string (e.g. "5.9" or "/path/to/engine") to a discovered engine. */
export function matchEngineByAssociation(engines: EngineInfo[], association: string): EngineInfo | null {
  if (!association) return null;
  const assoc = association.trim();
  // Absolute path association.
  if (assoc.startsWith('/') || /^[A-Za-z]:[\\/]/.test(assoc)) {
    const resolved = path.resolve(assoc);
    return engines.find((e) => e.rootPath === resolved) ?? null;
  }
  // Version association like "5.9" — match major.minor prefix.
  const m = assoc.match(/(\d+)\.(\d+)/);
  if (m) {
    const prefix = `${m[1]}.${m[2]}`;
    return engines.find((e) => e.version === prefix || e.version.startsWith(`${prefix}.`)) ?? null;
  }
  return null;
}

export function getSelectedEnginePath(context: vscode.ExtensionContext): string | null {
  return context.globalState.get<string>(SELECTED_ENGINE_KEY) ?? null;
}

export async function setSelectedEnginePath(context: vscode.ExtensionContext, enginePath: string | null): Promise<void> {
  if (enginePath === null) {
    await context.globalState.update(SELECTED_ENGINE_KEY, undefined);
  } else {
    await context.globalState.update(SELECTED_ENGINE_KEY, enginePath);
  }
}

export interface EngineResolution {
  engine: EngineInfo | null;
  issues: EnvIssue[];
}

/** Resolve which engine a project should use. */
export function resolveEngineForProject(
  project: ProjectInfo | null,
  engines: EngineInfo[],
  selectedPath: string | null,
): EngineResolution {
  const issues: EnvIssue[] = [];
  if (engines.length === 0) {
    issues.push({
      severity: 'error',
      area: 'engine',
      message: 'No Unreal Engine installations found. Add search paths in UConnect settings or use "UConnect: Select Unreal Engine".',
      actionCommand: 'uconnect.selectEngine',
    });
    return { engine: null, issues };
  }

  // Explicit user selection wins.
  if (selectedPath) {
    const match = engines.find((e) => e.rootPath === path.resolve(selectedPath));
    if (match) return { engine: match, issues };
    issues.push({
      severity: 'warn',
      area: 'engine',
      message: `Selected engine path "${selectedPath}" is not a valid engine root anymore. Falling back to auto-detection.`,
    });
  }

  // EngineAssociation match.
  if (project?.engineAssociation) {
    const match = matchEngineByAssociation(engines, project.engineAssociation);
    if (match) return { engine: match, issues };
    issues.push({
      severity: 'warn',
      area: 'engine',
      message: `Project requests engine "${project.engineAssociation}" but no matching installation was found. Using ${engines[0]!.version} at ${engines[0]!.rootPath}.`,
    });
  }

  return { engine: engines[0]!, issues };
}

/** Flags injected into the managed compile DB: configured standard + extra flags. */
export function managedDbFlags(config: UConnectConfig): string[] {
  const flags: string[] = [];
  const std = config.clangdStandard.trim();
  if (std) flags.push(`-std=${std}`);
  flags.push(...config.clangdExtraFlags.filter((f) => f.trim().length > 0));
  return flags;
}

/** Assemble a full environment snapshot. */
export async function buildEnvSnapshot(
  config: UConnectConfig,
  context: vscode.ExtensionContext,
  workspace: WorkspaceContext,
): Promise<EnvSnapshot> {
  const start = Date.now();
  const issues: EnvIssue[] = [];

  // Project
  const project = discoverProject(workspace.rootPath);
  if (!project) {
    issues.push({
      severity: workspace.rootPath ? 'warn' : 'error',
      area: 'project',
      message: workspace.rootPath
        ? 'No .uproject file found in this workspace.'
        : 'No workspace folder is open.',
    });
  }

  // Engines
  const searchRoots = [...defaultEngineSearchRoots(workspace.platform), ...config.engineSearchPaths];
  if (config.preferredEnginePath) searchRoots.unshift(config.preferredEnginePath);
  const engines = discoverEngines(searchRoots, workspace.platform);
  const selectedPath = getSelectedEnginePath(context);
  const { engine, issues: engineIssues } = resolveEngineForProject(project, engines, selectedPath);
  issues.push(...engineIssues);

  // UBT / generator / compiler resolution for the chosen engine (via adapter)
  let ubtPath: string | null = null;
  let generatorPath: string | null = null;
  let bundledCompiler: string | null = null;
  if (engine) {
    const adapter = getEngineAdapter(engine);
    if (adapter) {
      ubtPath = adapter.ubtLauncherPath(engine);
      generatorPath = adapter.projectGeneratorPath(engine);
      bundledCompiler = adapter.bundledCompilerPath(engine);
    } else {
      ubtPath = resolveUbtLauncher(engine.rootPath, workspace.platform);
      generatorPath = resolveProjectGenerator(engine.rootPath, workspace.platform);
      bundledCompiler = resolveBundledCompiler(engine.rootPath, workspace.platform);
      issues.push({ severity: 'warn', area: 'engine', message: `No engine adapter supports UE ${engine.version}; using generic fallbacks.` });
    }
    if (!ubtPath) {
      issues.push({ severity: 'error', area: 'ubt', message: `UBT launcher not found for engine ${engine.version}.` });
    }
    if (!generatorPath) {
      issues.push({ severity: 'warn', area: 'ubt', message: `Project file generator not found for engine ${engine.version}.` });
    }
  }

  // Build targets
  const buildTargets = project ? discoverBuildTargets(project.projectDir) : [];

  // Compilation database
  let compDb = null;
  let compDbRefreshed = false;
  let rspDir: string | null = null;
  if (project) {
    // Keep the UConnect-managed normalized DB in sync with the best UBT source.
    const candidates = discoverCompileDatabases(project);
    const sourceDb = candidates.find((c) => !c.managed) ?? null;
    let extraEntries: CompileCommandEntry[] = [];
    if (sourceDb) {
      const flags = managedDbFlags(config);
      if (config.clangdEngineIncludes && engine) {
        // Rider-like visibility: resolve headers from engine modules/plugins
        // even when they aren't declared dependencies of the project module.
        const platformDir = workspace.platform.isWindows ? 'Windows'
          : workspace.platform.isMac ? 'Mac' : 'Linux';
        const info = engineIncludeInfo(engine.rootPath, platformDir);
        const dirs = [
          ...info.dirs,
          ...engineUhtDirs(engine.rootPath, platformDir),
          ...projectUhtDirs(project.projectDir, platformDir),
        ];
        flags.push(...includeFlags(dirs));
        // Module API macros (X_API) so non-dependency engine headers parse.
        flags.push(...info.apiDefines);
        flags.push(...centralApiDefines([
          path.join(engine.rootPath, 'Engine', 'Intermediate', 'Build'),
          path.join(project.projectDir, 'Intermediate', 'Build'),
        ], platformDir));

        // A ready static engine index (--index-file) already covers engine
        // headers — skip the expensive per-project TU injection entirely.
        const staticIndexReady = config.clangdEngineStaticIndex && engine
          ? detectEngineIndex(engine).state === 'ready'
          : false;
        if (config.clangdEngineIndex && !staticIndexReady) {
          extraEntries = buildEngineIndexEntries(
            project.projectDir, sourceDb.path, flags,
            engine.rootPath, platformDir,
          );
        } else if (config.clangdEngineIndex && staticIndexReady) {
          log.info('Static engine index present — skipping clangdEngineIndex TU injection');
        }
      }
      const synced = syncManagedDb(project.projectDir, sourceDb.path, flags, extraEntries);
      compDbRefreshed = synced?.refreshed ?? false;
      if (compDbRefreshed) {
        log.info(`Refreshed managed compile DB (${flags.join(' ') || 'no extra flags'})`);
      }
    }
    const refreshed = discoverCompileDatabases(project);
    compDb = selectCompileDatabase(refreshed);
    rspDir = findRspDirectory(project.projectDir, project.name);
    if (!compDb) {
      issues.push({
        severity: 'warn',
        area: 'compdb',
        message: 'No compilation database found. Run "UConnect: Generate Compilation Database" to create one via UnrealBuildTool.',
        actionCommand: 'uconnect.generateCompilationDatabase',
      });
    } else if (compDb.entryCount === 0) {
      issues.push({ severity: 'warn', area: 'compdb', message: 'Compilation database exists but contains no translation units.' });
    }
    if (compDb && compDb.source !== 'vscode-managed' && project.hasSourceDir) {
      if (isCompileDbStale(compDb.path, path.join(project.projectDir, 'Source'))) {
        issues.push({
          severity: 'warn',
          area: 'compdb',
          message: 'Compilation database is older than project sources; consider regenerating it.',
          actionCommand: 'uconnect.generateCompilationDatabase',
        });
      }
    }
    if (rspDir && compDb && !compDb.managed) {
      // fine — response files are supported by clangd via arguments
    }
  }

  // clangd
  let clangd = null;
  try {
    const managedPath = path.join(context.globalStorageUri.fsPath, 'clangd');
    clangd = await detectClangd(config.clangdPath, config.clangdManaged ? managedPath : null, workspace.platform);
  } catch (e) {
    log.warn('clangd detection failed', e);
  }
  if (!clangd) {
    issues.push({
      severity: 'error',
      area: 'clangd',
      message: 'clangd not found. Install clangd or set "uconnect.clangdPath".',
      actionCommand: 'uconnect.showDiagnostics',
    });
  }

  // Standalone clangd extension conflict detection is handled in extension.ts (needs vscode.extensions).

  const engineIndex = engine ? detectEngineIndex(engine) : null;

  const elapsedMs = Date.now() - start;
  log.info(`Environment snapshot built in ${elapsedMs}ms`, {
    project: project?.name,
    engine: engine ? `${engine.version} @ ${engine.rootPath}` : null,
    clangd: clangd ? `${clangd.path} (${clangd.version})` : null,
    compDb: compDb ? `${compDb.path} (${compDb.entryCount} entries)` : null,
    targets: buildTargets.map((t) => t.name),
    issues: issues.length,
  });

  return {
    project,
    engine,
    clangd,
    compDb,
    buildTargets,
    issues,
    elapsedMs,
    compDbRefreshed,
    engineIndex: engineIndex
      ? {
          state: engineIndex.state,
          idxPath: engineIndex.idxPath,
          sizeBytes: engineIndex.sizeBytes,
          builtAt: engineIndex.builtAt,
          headerCount: engineIndex.headerCount,
        }
      : null,
  };
}

/**
 * Build synthetic compile-DB entries for every engine Public/Classes header
 * so clangd's background index covers the whole engine (Rider-style). All
 * shared flags live in one response file to keep the JSON small.
 */
function buildEngineIndexEntries(
  projectDir: string,
  sourceDbPath: string,
  flags: string[],
  engineRoot: string,
  platformDir: string,
): CompileCommandEntry[] {
  try {
    const src = JSON.parse(fs.readFileSync(sourceDbPath, 'utf8')) as Array<{ arguments?: string[] }>;
    const compiler = src[0]?.arguments?.[0] ?? 'clang++';
    const headers = engineHeaderFiles(engineRoot, platformDir);
    if (headers.length === 0) return [];

    const rspPath = path.join(projectDir, MANAGED_DIR, 'engine_headers.rsp');
    fs.mkdirSync(path.dirname(rspPath), { recursive: true });
    fs.writeFileSync(rspPath, flags.join('\n') + '\n');

    const directory = path.join(engineRoot, 'Engine', 'Source');
    const rspRef = `@${rspPath}`;
    log.info(`Engine index: ${headers.length} header TUs via ${rspPath}`);
    return headers.map((file) => ({
      file,
      arguments: [compiler, rspRef],
      directory,
    }));
  } catch (e) {
    log.warn('Failed to build engine index entries', e);
    return [];
  }
}

// Re-export for convenience
export { isEngineRoot, isUprojectFile };
