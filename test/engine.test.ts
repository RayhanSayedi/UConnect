import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readEngineVersion, isEngineRoot, resolveUbtLauncher, resolveBundledCompiler } from '../src/unreal/engine';
import { getPlatform } from '../src/platform/paths';

function fakeEngine(root: string, version?: object): void {
  fs.mkdirSync(path.join(root, 'Engine', 'Build'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Engine', 'Binaries'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Engine', 'Extras', 'ThirdPartyNotUE', 'SDKs', 'HostLinux', 'Linux_x64', 'v26_clang-test', 'x86_64-unknown-linux-gnu', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Engine', 'Build', 'BatchFiles', 'Linux'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Engine', 'Build', 'Build.version'), JSON.stringify(version ?? { MajorVersion: 5, MinorVersion: 9, PatchVersion: 0, Changelist: 12345 }));
  fs.writeFileSync(path.join(root, 'Engine', 'Build', 'BatchFiles', 'Linux', 'Build.sh'), '#!/bin/bash\n', { flag: 'w' });
  fs.writeFileSync(path.join(root, 'Engine', 'Build', 'BatchFiles', 'Linux', 'GenerateProjectFiles.sh'), '#!/bin/bash\n');
  fs.writeFileSync(path.join(root, 'Engine', 'Extras', 'ThirdPartyNotUE', 'SDKs', 'HostLinux', 'Linux_x64', 'v26_clang-test', 'x86_64-unknown-linux-gnu', 'bin', 'clang++'), '#!/bin/bash\n');
}

describe('engine', () => {
  it('isEngineRoot validates structure', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ue-'));
    expect(isEngineRoot(dir)).toBe(false);
    fakeEngine(dir);
    expect(isEngineRoot(dir)).toBe(true);
  });

  it('readEngineVersion parses Build.version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ue-'));
    fakeEngine(dir, { MajorVersion: 5, MinorVersion: 9, PatchVersion: 2, Changelist: 999 });
    const v = readEngineVersion(dir);
    expect(v.version).toBe('5.9.2');
    expect(v.changelist).toBe(999);
  });

  it('readEngineVersion returns unknown on missing file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ue-'));
    fs.mkdirSync(path.join(dir, 'Engine', 'Build'), { recursive: true });
    expect(readEngineVersion(dir).version).toBe('unknown');
  });

  it('resolveUbtLauncher finds Build.sh on Linux', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ue-'));
    fakeEngine(dir);
    const launcher = resolveUbtLauncher(dir, getPlatform());
    expect(launcher).toBe(path.join(dir, 'Engine', 'Build', 'BatchFiles', 'Linux', 'Build.sh'));
  });

  it('resolveBundledCompiler finds clang++ in SDK dir', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ue-'));
    fakeEngine(dir);
    const compiler = resolveBundledCompiler(dir, getPlatform());
    expect(compiler).toContain('clang++');
    expect(compiler).toContain('v26_clang-test');
  });
});
