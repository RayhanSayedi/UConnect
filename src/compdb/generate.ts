import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { EngineInfo, ProjectInfo } from '../core/types';
import { resolveProjectGenerator } from '../unreal/engine';
import { Logger } from '../core/logger';
import { getPlatform } from '../platform/paths';
import { stripAnsi } from '../core/ansi';

const log = new Logger('compdb.generate');

export interface GenerateResult {
  success: boolean;
  exitCode: number | null;
}

/**
 * Run Unreal's project file generator to produce .vscode/compileCommands_*.json.
 * Verified UE 5.9 Linux workflow:
 *   Engine/Build/BatchFiles/Linux/GenerateProjectFiles.sh -vscode -project=<uproject>
 */
export async function generateCompilationDatabase(
  engine: EngineInfo,
  project: ProjectInfo,
  output: vscode.OutputChannel,
  token?: vscode.CancellationToken,
): Promise<GenerateResult> {
  const generator = resolveProjectGenerator(engine.rootPath, getPlatform());
  if (!generator) {
    throw new Error(`Project file generator not found for engine ${engine.version} at ${engine.rootPath}`);
  }

  const args = ['-vscode', `-project=${project.uprojectPath}`];
  output.show(true);
  output.appendLine(`$ bash ${generator} ${args.join(' ')}`);

  return new Promise<GenerateResult>((resolve, reject) => {
    const proc = spawn('bash', [generator, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    const forward = (d: Buffer) => output.append(stripAnsi(d.toString('utf8')));
    proc.stdout?.on('data', forward);
    proc.stderr?.on('data', forward);

    token?.onCancellationRequested(() => {
      proc.kill('SIGTERM');
    });

    proc.on('error', (err) => {
      output.appendLine(`Spawn error: ${err.message}`);
      reject(err);
    });

    proc.on('close', (code) => {
      output.appendLine(`=== GenerateProjectFiles exited with code ${code} ===`);
      log.info(`GenerateProjectFiles finished: exit=${code}`);
      resolve({ success: code === 0, exitCode: code });
    });
  });
}
