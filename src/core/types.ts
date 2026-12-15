/** Shared domain models. Kept free of VS Code API dependencies so they are unit-testable. */

export interface ProjectInfo {
  /** Absolute path to the .uproject file. */
  uprojectPath: string;
  /** Directory containing the .uproject file. */
  projectDir: string;
  /** File name, e.g. "UConnectProbe.uproject". */
  fileName: string;
  /** Project name derived from the file name. */
  name: string;
  /** Engine association string from the .uproject, e.g. "5.9" or an absolute path. */
  engineAssociation: string;
  /** Target names declared by the project ("Editor", "Game", etc. discovered separately). */
  hasSourceDir: boolean;
}

export interface EngineInfo {
  /** Absolute path to the engine installation root (contains Engine/ directory). */
  rootPath: string;
  /** Friendly version string, e.g. "5.9.0" or "5.9". */
  version: string;
  /** Raw version components when available from Build.version. */
  major?: number;
  minor?: number;
  patch?: number;
  changelist?: number;
  /** Where this engine was discovered. */
  source: 'preferred' | 'search-path' | 'manual' | 'detected';
}

export interface ClangdInfo {
  path: string;
  version: string;
  /** Whether this binary is the UConnect-managed download. */
  managed: boolean;
  /** 'uclangd' for the UConnect/UE-specialized fork, 'clangd' for stock. */
  kind?: 'uclangd' | 'clangd';
}

export type CompDbSource =
  | 'vscode-managed'      // .vscode/uconnect/compile_commands.json (UConnect normalized copy)
  | 'ubt-vscode-json'     // .vscode/compileCommands_<Project>.json
  | 'compile-commands'    // a compile_commands.json found in project or .vscode/
  | 'symlink';

export interface CompDbInfo {
  /** Absolute path to the compile_commands.json file clangd should consume. */
  path: string;
  /** Directory clangd should receive via --compile-commands-dir. */
  directory: string;
  source: CompDbSource;
  /** Number of entries parsed. */
  entryCount: number;
  /** True when this DB is the UConnect-managed normalized copy. */
  managed: boolean;
}

export interface BuildTargetInfo {
  /** Target name passed to UBT, e.g. "UConnectProbeEditor". */
  name: string;
  /** Friendly label, e.g. "Editor" / "Game". */
  kind: 'editor' | 'game' | 'server' | 'other';
  /** Whether this is the primary editor target. */
  isPrimary: boolean;
}

export type EnvHealth = 'ok' | 'warn' | 'error';

export interface EnvIssue {
  severity: EnvHealth;
  area: 'project' | 'engine' | 'ubt' | 'clangd' | 'compdb' | 'extension-conflict';
  message: string;
  /** Optional command id the user can run to remediate. */
  actionCommand?: string;
}

export interface EngineIndexInfo {
  /** 'missing' | 'ready' | 'stale' — see src/index/engineIndex.ts */
  state: 'missing' | 'ready' | 'stale';
  idxPath: string;
  sizeBytes: number;
  builtAt: number | null;
  headerCount: number | null;
}

export interface EnvSnapshot {
  project: ProjectInfo | null;
  engine: EngineInfo | null;
  clangd: ClangdInfo | null;
  compDb: CompDbInfo | null;
  buildTargets: BuildTargetInfo[];
  issues: EnvIssue[];
  /** Static engine index status (shared per-engine clangd --index-file). */
  engineIndex?: EngineIndexInfo | null;
  /** Wall-clock ms spent computing the snapshot. */
  elapsedMs: number;
  /** True when the managed compile DB was rewritten during this snapshot. */
  compDbRefreshed?: boolean;
}
