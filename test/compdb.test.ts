import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseCompileCommands, countEntries, discoverCompileDatabases, selectCompileDatabase } from '../src/compdb/discovery';
import { ProjectInfo } from '../src/core/types';

function makeProject(dir: string): ProjectInfo {
  const uproject = path.join(dir, 'TestProj.uproject');
  fs.writeFileSync(uproject, '{}');
  return {
    uprojectPath: uproject,
    projectDir: dir,
    fileName: 'TestProj.uproject',
    name: 'TestProj',
    engineAssociation: '',
    hasSourceDir: false,
  };
}

const sampleDb = [
  { file: '/src/a.cpp', arguments: ['clang++', '-c', 'a.cpp'], directory: '/src' },
  { file: '/src/b.cpp', arguments: ['clang++', '-c', 'b.cpp'], directory: '/src' },
];

describe('compdb', () => {
  it('parseCompileCommands returns entries for valid JSON array', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-'));
    const f = path.join(dir, 'compile_commands.json');
    fs.writeFileSync(f, JSON.stringify(sampleDb));
    const entries = parseCompileCommands(f);
    expect(entries).toHaveLength(2);
    expect(countEntries(entries!)).toBe(2);
  });

  it('parseCompileCommands returns null for missing/invalid', () => {
    expect(parseCompileCommands('/nonexistent/file.json')).toBeNull();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-'));
    const f = path.join(dir, 'bad.json');
    fs.writeFileSync(f, '{"not":"array"}');
    expect(parseCompileCommands(f)).toBeNull();
    fs.writeFileSync(f, 'not json at all');
    expect(parseCompileCommands(f)).toBeNull();
  });

  it('discoverCompileDatabases prefers project-specific UBT output', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    const project = makeProject(dir);
    const vscodeDir = path.join(dir, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    // generic one
    fs.writeFileSync(path.join(vscodeDir, 'compile_commands.json'), JSON.stringify(sampleDb));
    // project-specific one with more entries
    const bigger = [...sampleDb, { file: '/src/c.cpp', arguments: [] }];
    fs.writeFileSync(path.join(vscodeDir, 'compileCommands_TestProj.json'), JSON.stringify(bigger));

    const candidates = discoverCompileDatabases(project);
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    const best = selectCompileDatabase(candidates);
    expect(best!.source).toBe('ubt-vscode-json');
    expect(best!.entryCount).toBe(3);
  });

  it('prefers uconnect-managed DB over UBT output', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    const project = makeProject(dir);
    fs.mkdirSync(path.join(dir, '.vscode', 'uconnect'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.vscode', 'uconnect', 'compile_commands.json'), JSON.stringify(sampleDb));
    fs.writeFileSync(path.join(dir, '.vscode', 'compileCommands_TestProj.json'), JSON.stringify([...sampleDb, { file: '/x.cpp', arguments: [] }]));
    const best = selectCompileDatabase(discoverCompileDatabases(project));
    expect(best!.managed).toBe(true);
    expect(best!.source).toBe('vscode-managed');
  });

  it('handles broken root symlink gracefully', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    const project = makeProject(dir);
    fs.symlinkSync('/nonexistent/target.json', path.join(dir, 'compile_commands.json'));
    const candidates = discoverCompileDatabases(project);
    expect(candidates).toHaveLength(0);
  });
});
