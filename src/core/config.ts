import * as vscode from 'vscode';
import { LogLevel } from './logger';
import type { EditorColorScheme } from '../theme/editorColors';

export interface UConnectConfig {
  uclangdPath: string;
  engineSearchPaths: string[];
  preferredEnginePath: string;
  clangdBackgroundIndex: boolean;
  clangdIndexWorkers: number;
  clangdIndexPriority: 'background' | 'low' | 'normal';
  clangdTidy: boolean;
  clangdHeaderInsertion: 'iwyu' | 'never';
  restartClangdAfterBuild: boolean;
  autoBuildOnMissingGeneratedHeader: boolean;
  clangdEngineIncludes: boolean;
  clangdEngineStaticIndex: boolean;
  clangdIndexerPath: string;
  engineIndexThreads: number;
  autoGenerateCompilationDatabase: boolean;
  clangdStandard: string;
  clangdExtraFlags: string[];
  buildConfiguration: string;
  autoRefreshGeneratedHeaders: boolean;
  uhtDebounceMs: number;
  uhtRestartDelayMs: number;
  uhtTimeoutMs: number;
  logLevel: LogLevel;
  editorColorScheme: EditorColorScheme;
}

const SECTION = 'uconnect';

function read<T>(key: string, fallback: T): T {
  const value = vscode.workspace.getConfiguration(SECTION).get<T>(key);
  return value === undefined ? fallback : value;
}

export function getConfig(): UConnectConfig {
  const workers = Math.max(0, Math.min(8, read<number>('clangdIndexWorkers', 1)));
  return {
    uclangdPath: read<string>('uclangdPath', ''),
    engineSearchPaths: read<string[]>('engineSearchPaths', []),
    preferredEnginePath: read<string>('preferredEnginePath', ''),
    clangdBackgroundIndex: read<boolean>('clangdBackgroundIndex', true),
    clangdIndexWorkers: workers,
    clangdIndexPriority: read<'background' | 'low' | 'normal'>('clangdIndexPriority', 'background'),
    clangdTidy: read<boolean>('clangdTidy', false),
    clangdHeaderInsertion: read<'iwyu' | 'never'>('clangdHeaderInsertion', 'never'),
    restartClangdAfterBuild: read<boolean>('restartClangdAfterBuild', true),
    autoBuildOnMissingGeneratedHeader: read<boolean>('autoBuildOnMissingGeneratedHeader', true),
    clangdEngineIncludes: read<boolean>('clangdEngineIncludes', true),
    clangdEngineStaticIndex: read<boolean>('clangdEngineStaticIndex', true),
    clangdIndexerPath: read<string>('clangdIndexerPath', ''),
    engineIndexThreads: Math.max(0, Math.min(16, read<number>('engineIndexThreads', 0))),
    autoGenerateCompilationDatabase: read<boolean>('autoGenerateCompilationDatabase', true),
    clangdStandard: read<string>('clangdStandard', 'c++20'),
    clangdExtraFlags: read<string[]>('clangdExtraFlags', []),
    buildConfiguration: read<string>('buildConfiguration', 'Development'),
    autoRefreshGeneratedHeaders: read<boolean>('autoRefreshGeneratedHeaders', true),
    uhtDebounceMs: Math.max(0, read<number>('uhtDebounceMs', 750)),
    uhtRestartDelayMs: Math.max(0, read<number>('uhtRestartDelayMs', 2500)),
    uhtTimeoutMs: Math.max(1000, read<number>('uhtTimeoutMs', 600000)),
    logLevel: read<LogLevel>('logLevel', 'info'),
    editorColorScheme: read<EditorColorScheme>('editorColorScheme', 'riderDark'),
  };
}

export function onConfigChanged(listener: (e: vscode.ConfigurationChangeEvent) => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration(SECTION)) listener(e);
  });
}
