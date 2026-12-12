import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  scanReflectionSites,
  parseGeneratedHeader,
  checkStaleness,
  findGeneratedHeaders,
  analyzeHeader,
  expectedThunkName,
  targetNameFromGeneratedPath,
} from '../src/unreal/uht';

const FID = 'FID_Projects_UnrealProjects_UConnectProbe_Source_UConnectProbe';

function generatedH(fileId: string, defines: Array<[number, string]>): string {
  const lines = defines.map(([line, suffix]) => `#define ${fileId}_${line}_${suffix}`).join('\n');
  return [
    '// Generated code',
    '#include "UObject/ObjectMacros.h"',
    lines,
    '#undef CURRENT_FILE_ID',
    `#define CURRENT_FILE_ID ${fileId}`,
    '',
  ].join('\n');
}

const headerAt = (uclassLine: number, bodyLine: number) => {
  const pad = (n: number) => Array.from({ length: n }, () => '//').join('\n');
  return [
    '#pragma once',
    '',
    pad(uclassLine - 3),
    'UCLASS()',
    'class UCONNECTPROBE_API AUConnectProbeActor : public AActor',
    '{',
    '\tGENERATED_BODY()',
    '};',
    '',
  ].join('\n');
};

describe('scanReflectionSites', () => {
  it('finds UCLASS and GENERATED_BODY with correct lines and suffixes', () => {
    const text = headerAt(21, 24);
    const sites = scanReflectionSites(text);
    expect(sites).toHaveLength(2);
    expect(sites[0]).toMatchObject({ line: 21, macro: 'UCLASS', suffix: 'PROLOG' });
    expect(sites[1]).toMatchObject({ line: 24, macro: 'GENERATED_BODY', suffix: 'GENERATED_BODY' });
  });

  it('maps legacy and struct body macros to correct suffixes', () => {
    const text = [
      'USTRUCT()',
      'struct FFoo',
      '{',
      '\tGENERATED_USTRUCT_BODY()',
      '};',
      '',
      'UCLASS()',
      'class ABar',
      '{',
      '\tGENERATED_UCLASS_BODY()',
      '};',
      '',
      'class IBaz',
      '{',
      '\tGENERATED_IINTERFACE_BODY()',
      '};',
      '',
      'class Qux',
      '{',
      '\tGENERATED_BODY_LEGACY()',
      '};',
      '',
    ].join('\n');
    const sites = scanReflectionSites(text);
    const byMacro = new Map(sites.map((s) => [s.macro, s.suffix]));
    expect(byMacro.get('GENERATED_USTRUCT_BODY')).toBe('GENERATED_BODY');
    expect(byMacro.get('GENERATED_UCLASS_BODY')).toBe('GENERATED_BODY_LEGACY');
    expect(byMacro.get('GENERATED_IINTERFACE_BODY')).toBe('GENERATED_BODY_LEGACY');
    expect(byMacro.get('GENERATED_BODY_LEGACY')).toBe('GENERATED_BODY_LEGACY');
    expect(byMacro.get('UCLASS')).toBe('PROLOG');
  });

  it('maps UINTERFACE and VINTERFACES', () => {
    const text = 'UINTERFACE()\nclass IFoo {};\nUCLASS()\nclass FBar { VINTERFACES() };\n';
    const sites = scanReflectionSites(text);
    expect(sites.find((s) => s.macro === 'UINTERFACE')?.suffix).toBe('PROLOG');
    expect(sites.find((s) => s.macro === 'VINTERFACES')?.suffix).toBe('VINTERFACES');
  });

  it('ignores macros inside comments and strings', () => {
    const text = [
      '// UCLASS() GENERATED_BODY()',
      '/* UCLASS() */',
      'const char* s = "GENERATED_BODY()";',
      "const char c = 'x'; // UCLASS()",
      'UCLASS()',
      'class A { GENERATED_BODY() };',
      '',
    ].join('\n');
    const sites = scanReflectionSites(text);
    expect(sites).toHaveLength(2);
    expect(sites[0]!.line).toBe(5);
    expect(sites[1]!.line).toBe(6);
  });

  it('ignores macros on preprocessor directive lines', () => {
    const text = '#define WRAP() GENERATED_BODY()\nUCLASS()\nclass A { GENERATED_BODY() };\n';
    const sites = scanReflectionSites(text);
    expect(sites).toHaveLength(2);
    expect(sites.every((s) => s.line > 1)).toBe(true);
  });

  it('returns empty for headers without reflection macros', () => {
    expect(scanReflectionSites('#pragma once\nint foo();\n')).toHaveLength(0);
    // UPROPERTY/UFUNCTION/USTRUCT/UENUM are empty macros — no thunk.
    const text = 'USTRUCT()\nstruct F { UPROPERTY() int X; };\nUFUNCTION()\nvoid F();\n';
    expect(scanReflectionSites(text)).toHaveLength(0);
  });
});

describe('parseGeneratedHeader', () => {
  it('extracts CURRENT_FILE_ID and all FID defines', () => {
    const text = generatedH(`${FID}_UConnectProbeActor_h`, [
      [21, 'PROLOG'],
      [24, 'GENERATED_BODY'],
      [24, 'RPC_WRAPPERS_NO_PURE_DECLS'],
    ]);
    const parsed = parseGeneratedHeader(text);
    expect(parsed.fileId).toBe(`${FID}_UConnectProbeActor_h`);
    expect(parsed.defineSet.has(`${FID}_UConnectProbeActor_h_21_PROLOG`)).toBe(true);
    expect(parsed.defineSet.has(`${FID}_UConnectProbeActor_h_24_GENERATED_BODY`)).toBe(true);
    expect(parsed.defineSet.has(`${FID}_UConnectProbeActor_h_24_RPC_WRAPPERS_NO_PURE_DECLS`)).toBe(true);
    expect(parsed.defineNames).toHaveLength(3);
  });
});

describe('checkStaleness', () => {
  const fid = `${FID}_UConnectProbeActor_h`;

  it('fresh when generated defines match current line numbers', () => {
    const header = headerAt(21, 24);
    const gen = generatedH(fid, [[21, 'PROLOG'], [24, 'GENERATED_BODY']]);
    const r = checkStaleness(header, gen);
    expect(r.verdict).toBe('fresh');
    expect(r.staleSites).toHaveLength(0);
  });

  it('stale when lines shifted, with expected keys reported', () => {
    const header = headerAt(23, 26); // two lines added
    const gen = generatedH(fid, [[21, 'PROLOG'], [24, 'GENERATED_BODY']]);
    const r = checkStaleness(header, gen);
    expect(r.verdict).toBe('stale');
    expect(r.staleSites).toHaveLength(2);
    expect(r.staleSites[0]!.expectedKey).toBe(expectedThunkName(fid, 23, 'PROLOG'));
    expect(r.staleSites[1]!.expectedKey).toBe(expectedThunkName(fid, 26, 'GENERATED_BODY'));
  });

  it('missing when no generated header exists', () => {
    const r = checkStaleness(headerAt(21, 24), null);
    expect(r.verdict).toBe('missing');
  });

  it('fresh for headers with no reflection sites even without generated.h', () => {
    const r = checkStaleness('#pragma once\nvoid f();\n', null);
    expect(r.verdict).toBe('fresh');
  });

  it('unverifiable when generated.h has no CURRENT_FILE_ID', () => {
    const r = checkStaleness(headerAt(21, 24), '#define FOO 1\n');
    expect(r.verdict).toBe('unverifiable');
  });
});

describe('findGeneratedHeaders / analyzeHeader', () => {
  let dir: string;
  let projectDir: string;
  let headerPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uht-'));
    projectDir = path.join(dir, 'proj');
    const srcDir = path.join(projectDir, 'Source', 'Proj');
    fs.mkdirSync(srcDir, { recursive: true });
    headerPath = path.join(srcDir, 'Actor.h');
    fs.writeFileSync(headerPath, headerAt(21, 24));
    // UHT output layout: Intermediate/Build/Linux/<Target>/Inc/<Module>/UHT/
    for (const target of ['ProjEditor', 'Proj']) {
      const uhtDir = path.join(projectDir, 'Intermediate', 'Build', 'Linux', target, 'Inc', 'Proj', 'UHT');
      fs.mkdirSync(uhtDir, { recursive: true });
      fs.writeFileSync(
        path.join(uhtDir, 'Actor.generated.h'),
        generatedH(`${FID}_Proj_Source_Proj_Actor_h`, [[21, 'PROLOG'], [24, 'GENERATED_BODY']]),
      );
    }
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finds generated headers across targets and validates FID path', () => {
    const matches = findGeneratedHeaders(headerPath, projectDir, 'Linux');
    expect(matches).toHaveLength(2);
    expect(matches.map((m) => m.targetName).sort()).toEqual(['Proj', 'ProjEditor']);
  });

  it('rejects generated headers whose FID belongs to a different file', () => {
    const uhtDir = path.join(projectDir, 'Intermediate', 'Build', 'Linux', 'ProjEditor', 'Inc', 'Proj', 'UHT');
    fs.writeFileSync(
      path.join(uhtDir, 'Actor.generated.h'),
      generatedH(`${FID}_Other_Source_Proj_Other_h`, [[21, 'PROLOG']]),
    );
    const matches = findGeneratedHeaders(headerPath, projectDir, 'Linux');
    // Only the Proj (game) target copy still validates.
    expect(matches).toHaveLength(1);
    expect(matches[0]!.targetName).toBe('Proj');
  });

  it('analyzeHeader reports fresh when all targets are in sync', () => {
    const headerText = fs.readFileSync(headerPath, 'utf8');
    const matches = findGeneratedHeaders(headerPath, projectDir, 'Linux');
    const r = analyzeHeader(headerText, matches);
    expect(r.verdict).toBe('fresh');
    expect(r.checkedTargets.sort()).toEqual(['Proj', 'ProjEditor']);
  });

  it('analyzeHeader reports stale when one target drifted', () => {
    // Regenerate only the editor copy with old line numbers.
    const uhtDir = path.join(projectDir, 'Intermediate', 'Build', 'Linux', 'ProjEditor', 'Inc', 'Proj', 'UHT');
    fs.writeFileSync(
      path.join(uhtDir, 'Actor.generated.h'),
      generatedH(`${FID}_Proj_Source_Proj_Actor_h`, [[19, 'PROLOG'], [22, 'GENERATED_BODY']]),
    );
    const headerText = fs.readFileSync(headerPath, 'utf8');
    const matches = findGeneratedHeaders(headerPath, projectDir, 'Linux');
    const r = analyzeHeader(headerText, matches);
    expect(r.verdict).toBe('stale');
    expect(r.staleSites.length).toBeGreaterThan(0);
  });

  it('analyzeHeader reports missing with no candidates', () => {
    fs.rmSync(path.join(projectDir, 'Intermediate'), { recursive: true, force: true });
    const r = analyzeHeader(fs.readFileSync(headerPath, 'utf8'), []);
    expect(r.verdict).toBe('missing');
  });
});

describe('targetNameFromGeneratedPath', () => {
  it('extracts target from Intermediate/Build/<plat>/<target>/Inc/... path', () => {
    expect(targetNameFromGeneratedPath('/p/Intermediate/Build/Linux/ProjEditor/Inc/Proj/UHT/A.generated.h')).toBe('ProjEditor');
    expect(targetNameFromGeneratedPath('/p/Intermediate/Build/Windows/Proj/Inc/M/UHT/A.generated.h')).toBe('Proj');
    expect(targetNameFromGeneratedPath('/elsewhere/A.generated.h')).toBeNull();
  });
});
