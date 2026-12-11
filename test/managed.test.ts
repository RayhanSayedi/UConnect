import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { materializeManagedDb, syncManagedDb, managedDbPath } from '../src/compdb/managed';
import { isCompileDbStale } from '../src/compdb/staleness';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const sampleDb = [
  { file: '/p/Src/a.cpp', arguments: ['clang++', '-c', '@/p/Src/a.cpp.rsp'], directory: '/p' },
  { file: '/p/Src/b.cpp', arguments: ['clang++', '-c', '@/p/Src/b.cpp.rsp'], directory: '/p' },
];

describe('managed compile DB', () => {
  it('materializeManagedDb appends flags and writes under .vscode/uconnect', () => {
    const src = path.join(dir, 'compile_commands.json');
    fs.writeFileSync(src, JSON.stringify(sampleDb));
    const result = materializeManagedDb(src, dir, ['-std=c++20']);
    expect(result.entryCount).toBe(2);
    const dest = managedDbPath(dir);
    expect(fs.existsSync(dest)).toBe(true);
    const entries = JSON.parse(fs.readFileSync(dest, 'utf8'));
    expect(entries[0].arguments).toEqual(['clang++', '-c', '@/p/Src/a.cpp.rsp', '-std=c++20']);
    // source untouched
    const srcEntries = JSON.parse(fs.readFileSync(src, 'utf8'));
    expect(srcEntries[0].arguments).toHaveLength(3);
  });

  it('syncManagedDb refreshes when source is newer', async () => {
    const src = path.join(dir, 'compile_commands.json');
    fs.writeFileSync(src, JSON.stringify(sampleDb));
    const first = syncManagedDb(dir, src, ['-std=c++20']);
    expect(first?.refreshed).toBe(true);
    // second call: managed is now newer → no refresh
    const second = syncManagedDb(dir, src, ['-std=c++20']);
    expect(second?.refreshed).toBe(false);
    // touch source to future → refresh
    const future = new Date(Date.now() + 10000);
    fs.utimesSync(src, future, future);
    const third = syncManagedDb(dir, src, ['-std=c++20']);
    expect(third?.refreshed).toBe(true);
  });
});

describe('staleness', () => {
  it('reports stale when source newer than DB', () => {
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(path.join(proj, 'Source'), { recursive: true });
    const db = path.join(proj, 'compile_commands.json');
    fs.writeFileSync(db, '[]');
    const srcFile = path.join(proj, 'Source', 'a.cpp');
    fs.writeFileSync(srcFile, 'int x;');
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(srcFile, future, future);
    expect(isCompileDbStale(db, path.join(proj, 'Source'))).toBe(true);
  });

  it('reports fresh when DB newer than sources', () => {
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(path.join(proj, 'Source'), { recursive: true });
    const srcFile = path.join(proj, 'Source', 'a.cpp');
    fs.writeFileSync(srcFile, 'int x;');
    const db = path.join(proj, 'compile_commands.json');
    fs.writeFileSync(db, '[]');
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(db, future, future);
    expect(isCompileDbStale(db, path.join(proj, 'Source'))).toBe(false);
  });
});
