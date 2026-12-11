import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { discoverBuildTargets } from '../src/unreal/targets';
import { matchEngineByAssociation, resolveEngineForProject } from '../src/core/environment';
import { EngineInfo } from '../src/core/types';
import { ProjectInfo } from '../src/core/types';

function makeProject(dir: string): ProjectInfo {
  const uproject = path.join(dir, 'Game.uproject');
  fs.writeFileSync(uproject, JSON.stringify({ EngineAssociation: '5.9' }));
  return {
    uprojectPath: uproject,
    projectDir: dir,
    fileName: 'Game.uproject',
    name: 'Game',
    engineAssociation: '5.9',
    hasSourceDir: true,
  };
}

describe('targets', () => {
  it('discovers *Target.cs classes and classifies them', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    makeProject(dir);
    const srcDir = path.join(dir, 'Source', 'Game');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'GameEditor.Target.cs'),
      'public class GameEditorTarget : TargetRules { public GameEditorTarget(TargetInfo Target) {} }');
    fs.writeFileSync(path.join(srcDir, 'Game.Target.cs'),
      'public class GameTarget : TargetRules {}');
    fs.writeFileSync(path.join(srcDir, 'Other.cs'), 'public class Foo {}');

    const targets = discoverBuildTargets(dir);
    // UBT target names come from the filename stem, not the C# class name.
    expect(targets.map((t) => t.name)).toEqual(['GameEditor', 'Game']);
    expect(targets[0]!.kind).toBe('editor');
    expect(targets[1]!.kind).toBe('game');
  });

  it('reads TargetType from file content and scans Source/ root', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    const srcDir = path.join(dir, 'Source');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'Foo.Target.cs'),
      'public class FooTarget : TargetRules { public FooTarget(TargetInfo t) : base(t) { Type = TargetType.Game; } }');
    fs.writeFileSync(path.join(srcDir, 'FooEditor.Target.cs'),
      'public class FooEditorTarget : TargetRules { Type = TargetType.Editor; }');
    const targets = discoverBuildTargets(dir);
    expect(targets.find((t) => t.name === 'Foo')?.kind).toBe('game');
    expect(targets.find((t) => t.name === 'FooEditor')?.kind).toBe('editor');
  });

  it('returns empty when no Source dir', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    const p = makeProject(dir);
    p.hasSourceDir = false;
    expect(discoverBuildTargets(dir)).toEqual([]);
  });
});

describe('engine matching', () => {
  const engines: EngineInfo[] = [
    { rootPath: '/engines/UE_5.8', version: '5.8.2', source: 'search-path' },
    { rootPath: '/engines/UE_5.9', version: '5.9.0', source: 'search-path' },
  ];

  it('matches version association "5.9"', () => {
    expect(matchEngineByAssociation(engines, '5.9')?.rootPath).toBe('/engines/UE_5.9');
    expect(matchEngineByAssociation(engines, '5.8')?.rootPath).toBe('/engines/UE_5.8');
  });

  it('matches absolute path association', () => {
    expect(matchEngineByAssociation(engines, '/engines/UE_5.8')?.version).toBe('5.8.2');
  });

  it('resolveEngineForProject prefers explicit selection', () => {
    const project = makeProject(fs.mkdtempSync(path.join(os.tmpdir(), 'proj-')));
    const { engine } = resolveEngineForProject(project, engines, '/engines/UE_5.8');
    expect(engine?.rootPath).toBe('/engines/UE_5.8');
  });

  it('resolveEngineForProject falls back to EngineAssociation', () => {
    const project = makeProject(fs.mkdtempSync(path.join(os.tmpdir(), 'proj-')));
    project.engineAssociation = '5.9';
    const { engine } = resolveEngineForProject(project, engines, null);
    expect(engine?.version).toBe('5.9.0');
  });

  it('resolveEngineForProject reports error when no engines', () => {
    const { engine, issues } = resolveEngineForProject(null, [], null);
    expect(engine).toBeNull();
    expect(issues.some((i) => i.severity === 'error')).toBe(true);
  });
});
