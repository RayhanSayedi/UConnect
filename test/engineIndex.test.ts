import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { engineIndexPaths, sanitizeVersionTag, detectEngineIndex, engineStaticIndexFile } from '../src/index/engineIndex';
import { EngineInfo } from '../src/core/types';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uconnect-engidx-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const engine = (): EngineInfo => ({ rootPath: tmp, version: '5.9.0' }) as EngineInfo;

describe('sanitizeVersionTag', () => {
  it('keeps safe characters', () => {
    expect(sanitizeVersionTag('5.9.0')).toBe('5.9.0');
  });

  it('replaces unsafe characters', () => {
    expect(sanitizeVersionTag('5.9.0-beta+cl/9')).not.toMatch(/[/+]/);
  });

  it('falls back to unknown', () => {
    expect(sanitizeVersionTag('///')).toBe('unknown');
  });
});

describe('engineIndexPaths', () => {
  it('nests under <engine>/.vscode/uconnect', () => {
    const p = engineIndexPaths(engine());
    expect(p.idxPath).toBe(path.join(tmp, '.vscode', 'uconnect', '.cache', 'clangd', 'index', 'unreal_engine_5.9.0.idx'));
    expect(p.dbPath).toContain(path.join('.vscode', 'uconnect', 'indexer'));
    expect(p.metaPath).toBe(`${p.idxPath}.json`);
  });
});

describe('detectEngineIndex', () => {
  it('reports missing when nothing exists', () => {
    expect(detectEngineIndex(engine()).state).toBe('missing');
  });

  it('reports ready when idx+meta exist', () => {
    const p = engineIndexPaths(engine());
    fs.mkdirSync(path.dirname(p.idxPath), { recursive: true });
    fs.writeFileSync(p.idxPath, 'x');
    fs.writeFileSync(p.metaPath, JSON.stringify({
      engineRoot: tmp, engineVersion: '5.9.0', builtAt: 1, indexerVersion: 'v', headerCount: 1, sizeBytes: 1,
    }));
    const s = detectEngineIndex(engine());
    expect(s.state).toBe('ready');
    expect(s.sizeBytes).toBe(1);
  });

  it('reports stale when meta points at a different engine root', () => {
    const p = engineIndexPaths(engine());
    fs.mkdirSync(path.dirname(p.idxPath), { recursive: true });
    fs.writeFileSync(p.idxPath, 'x');
    fs.writeFileSync(p.metaPath, JSON.stringify({
      engineRoot: '/other', engineVersion: '5.9.0', builtAt: 1, indexerVersion: 'v', headerCount: 1, sizeBytes: 1,
    }));
    expect(detectEngineIndex(engine()).state).toBe('stale');
  });
});

describe('engineStaticIndexFile', () => {
  const config = { clangdEngineStaticIndex: true } as never;

  it('returns null when no index exists', () => {
    expect(engineStaticIndexFile(engine(), config)).toBeNull();
  });

  it('returns idx path when ready and enabled', () => {
    const p = engineIndexPaths(engine());
    fs.mkdirSync(path.dirname(p.idxPath), { recursive: true });
    fs.writeFileSync(p.idxPath, 'x');
    fs.writeFileSync(p.metaPath, JSON.stringify({
      engineRoot: tmp, engineVersion: '5.9.0', builtAt: 1, indexerVersion: 'v', headerCount: 1, sizeBytes: 1,
    }));
    expect(engineStaticIndexFile(engine(), config)).toBe(p.idxPath);
    expect(engineStaticIndexFile(engine(), { clangdEngineStaticIndex: false } as never)).toBeNull();
    expect(engineStaticIndexFile(null, config)).toBeNull();
  });
});
