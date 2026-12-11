/**
 * Integration tests against the real UConnectProbe fixture.
 * Only run when UCONNECT_PROBE=<project dir> is set, e.g.:
 *   UCONNECT_PROBE=/home/rayhan/Projects/UnrealProjects/UConnectProbe npx vitest run test/integration.probe.test.ts
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { findUprojectFiles, parseUproject, projectNameFromUproject } from '../src/unreal/uproject';
import { isEngineRoot, readEngineVersion, resolveUbtLauncher, resolveProjectGenerator, resolveBundledCompiler } from '../src/unreal/engine';
import { discoverBuildTargets } from '../src/unreal/targets';
import { discoverCompileDatabases, selectCompileDatabase } from '../src/compdb/discovery';
import { materializeManagedDb, managedDbPath } from '../src/compdb/managed';
import { findClangdBinary, probeClangdVersion } from '../src/clangd/discovery';
import { getPlatform } from '../src/platform/paths';
import { ProjectInfo } from '../src/core/types';

const PROBE = process.env.UCONNECT_PROBE;
const ENGINE = process.env.UCONNECT_ENGINE ?? '/home/rayhan/Programs/Unreal_Engine_5.9.0';

const describeIf = PROBE ? describe : describe.skip;

describeIf('UConnectProbe integration', () => {
  const projectDir = PROBE!;
  const platform = getPlatform();

  function projectInfo(): ProjectInfo {
    const uprojects = findUprojectFiles(projectDir);
    expect(uprojects.length).toBeGreaterThan(0);
    const uprojectPath = uprojects[0]!;
    const parsed = parseUproject(uprojectPath);
    return {
      uprojectPath,
      projectDir: path.dirname(uprojectPath),
      fileName: path.basename(uprojectPath),
      name: projectNameFromUproject(path.basename(uprojectPath)),
      engineAssociation: parsed.EngineAssociation ?? '',
      hasSourceDir: fs.existsSync(path.join(projectDir, 'Source')),
    };
  }

  it('discovers the .uproject and reads EngineAssociation', () => {
    const p = projectInfo();
    expect(p.name).toBe('UConnectProbe');
    expect(p.engineAssociation).toBe('5.9');
  });

  it('validates the UE 5.9 engine installation', () => {
    expect(isEngineRoot(ENGINE)).toBe(true);
    const v = readEngineVersion(ENGINE);
    expect(v.major).toBe(5);
    expect(v.minor).toBe(9);
    expect(resolveUbtLauncher(ENGINE, platform)).toBeTruthy();
    expect(resolveProjectGenerator(ENGINE, platform)).toBeTruthy();
    expect(resolveBundledCompiler(ENGINE, platform)).toBeTruthy();
  });

  it('discovers build targets including editor and game', () => {
    const targets = discoverBuildTargets(projectDir);
    const names = targets.map((t) => t.name);
    expect(names).toContain('UConnectProbeEditorTarget');
    expect(names).toContain('UConnectProbeTarget');
    expect(targets.find((t) => t.name === 'UConnectProbeEditorTarget')?.kind).toBe('editor');
    expect(targets.find((t) => t.name === 'UConnectProbeTarget')?.kind).toBe('game');
  });

  it('discovers UBT-generated compile databases', () => {
    const p = projectInfo();
    const candidates = discoverCompileDatabases(p);
    expect(candidates.length).toBeGreaterThan(0);
    const best = selectCompileDatabase(candidates)!;
    expect(best.entryCount).toBeGreaterThan(0);
    // entries must reference real files
    const entries = JSON.parse(fs.readFileSync(best.path, 'utf8')) as Array<{ file: string }>;
    for (const e of entries) {
      expect(fs.existsSync(e.file), `missing file: ${e.file}`).toBe(true);
    }
  });

  it('materializes a managed compile DB with -std=c++20', () => {
    const p = projectInfo();
    const candidates = discoverCompileDatabases(p);
    const source = candidates.find((c) => !c.managed)!;
    const result = materializeManagedDb(source.path, projectDir, ['-std=c++20']);
    expect(result.entryCount).toBeGreaterThan(0);
    const dest = managedDbPath(projectDir);
    const entries = JSON.parse(fs.readFileSync(dest, 'utf8')) as Array<{ arguments: string[] }>;
    expect(entries[0]!.arguments).toContain('-std=c++20');
    // cleanup: remove managed dir so we don't leave artifacts? Keep — it's UConnect-owned.
    // Verify the source DB was not modified.
    const srcEntries = JSON.parse(fs.readFileSync(source.path, 'utf8')) as Array<{ arguments: string[] }>;
    expect(srcEntries[0]!.arguments).not.toContain('-std=c++20');
  });

  it('detects system clangd', async () => {
    const bin = findClangdBinary('', platform);
    expect(bin).toBeTruthy();
    const version = await probeClangdVersion(bin!);
    expect(version).toBeTruthy();
  });
});
