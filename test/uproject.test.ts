import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  parseUproject,
  isUprojectFile,
  projectNameFromUproject,
  findUprojectFiles,
  UprojectParseError,
} from '../src/unreal/uproject';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uconnect-test-'));
}

describe('uproject', () => {
  it('detects .uproject files case-insensitively', () => {
    expect(isUprojectFile('Foo.uproject')).toBe(true);
    expect(isUprojectFile('Foo.UPROJECT')).toBe(true);
    expect(isUprojectFile('Foo.cs')).toBe(false);
  });

  it('derives project name from file name', () => {
    expect(projectNameFromUproject('UConnectProbe.uproject')).toBe('UConnectProbe');
  });

  it('parses a valid .uproject', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'Test.uproject');
    fs.writeFileSync(file, JSON.stringify({ FileVersion: 3, EngineAssociation: '5.9', Modules: [] }));
    const parsed = parseUproject(file);
    expect(parsed.EngineAssociation).toBe('5.9');
    expect(parsed.FileVersion).toBe(3);
  });

  it('throws UprojectParseError on invalid JSON', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'Bad.uproject');
    fs.writeFileSync(file, '{not json');
    expect(() => parseUproject(file)).toThrow(UprojectParseError);
  });

  it('finds uproject at root and one level deep', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'Root.uproject'), '{}');
    fs.mkdirSync(path.join(dir, 'Nested'));
    fs.writeFileSync(path.join(dir, 'Nested', 'Inner.uproject'), '{}');
    fs.mkdirSync(path.join(dir, 'Deep', 'Deeper'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Deep', 'Deeper', 'TooDeep.uproject'), '{}');
    const found = findUprojectFiles(dir);
    expect(found).toHaveLength(2);
    expect(found.some((p) => p.endsWith('Root.uproject'))).toBe(true);
    expect(found.some((p) => p.endsWith(path.join('Nested', 'Inner.uproject')))).toBe(true);
  });
});
