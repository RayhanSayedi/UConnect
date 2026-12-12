import * as vscode from 'vscode';
import { LogLevel } from './logger';

export interface UConnectConfig {
  engineSearchPaths: string[];
  preferredEnginePath: string;
  clangdPath: string;
  clangdManaged: boolean;
  clangdBackgroundIndex: boolean;
  clangdIndexWorkers: number;
  clangdIndexPriority: 'background' | 'low' | 'normal';
  clangdTidy: boolean;
  clangdHeaderInsertion: 'iwyu' | 'never';
  restartClangdAfterBuild: boolean;
  autoBuildOnMissingGeneratedHeader: boolean;
  clangdEngineIncludes: boolean;
  clangdEngineIndex: boolean;
  clangdEngineStaticIndex: boolean;
  clangdIndexerPath: string;
  engineIndexThreads: number;
  ueQuickFixes: boolean;
  autoGenerateCompilationDatabase: boolean;
  clangdStandard: string;
  clangdExtraFlags: string[];
  buildConfiguration: string;
  logLevel: LogLevel;
}

const SECTION = 'uconnect';

function read<T>(key: string, fallback: T): T {
  const value = vscode.workspace.getConfiguration(SECTION).get<T>(key);
  return value === undefined ? fallback : value;
}

export function getConfig(): UConnectConfig {
  const workers = Math.max(0, Math.min(8, read<number>('clangdIndexWorkers', 1)));
  return {
    engineSearchPaths: read<string[]>('engineSearchPaths', []),
    preferredEnginePath: read<string>('preferredEnginePath', ''),
    clangdPath: read<string>('clangdPath', ''),
    clangdManaged: read<boolean>('clangdManaged', false),
    clangdBackgroundIndex: read<boolean>('clangdBackgroundIndex', true),
    clangdIndexWorkers: workers,
    clangdIndexPriority: read<'background' | 'low' | 'normal'>('clangdIndexPriority', 'background'),
    clangdTidy: read<boolean>('clangdTidy', false),
    clangdHeaderInsertion: read<'iwyu' | 'never'>('clangdHeaderInsertion', 'never'),
    restartClangdAfterBuild: read<boolean>('restartClangdAfterBuild', true),
    autoBuildOnMissingGeneratedHeader: read<boolean>('autoBuildOnMissingGeneratedHeader', true),
    clangdEngineIncludes: read<boolean>('clangdEngineIncludes', true),
    clangdEngineIndex: read<boolean>('clangdEngineIndex', false),
    clangdEngineStaticIndex: read<boolean>('clangdEngineStaticIndex', true),
    clangdIndexerPath: read<string>('clangdIndexerPath', ''),
    engineIndexThreads: Math.max(0, Math.min(16, read<number>('engineIndexThreads', 4))),
    ueQuickFixes: read<boolean>('ueQuickFixes', true),
    autoGenerateCompilationDatabase: read<boolean>('autoGenerateCompilationDatabase', true),
    clangdStandard: read<string>('clangdStandard', 'c++20'),
    clangdExtraFlags: read<string[]>('clangdExtraFlags', []),
    buildConfiguration: read<string>('buildConfiguration', 'Development'),
    logLevel: read<LogLevel>('logLevel', 'info'),
  };
}

export function onConfigChanged(listener: (e: vscode.ConfigurationChangeEvent) => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration(SECTION)) listener(e);
  });
}
