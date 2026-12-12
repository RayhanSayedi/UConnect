import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  scanSitesWithOwners,
  parseGeneratedDefines,
  buildThunkAliases,
  buildOverlayEntries,
  writeOverlayFiles,
  uhtOverlayYamlPath,
} from '../src/unreal/uhtOverlay';

const FID = 'FID_Proj_Source_Mod';

/** Generated.h fixture with Begin Class markers like real UHT output.
 *  Define names follow the real scheme: <CURRENT_FILE_ID>_<line>_<suffix>,
 *  with the owning type recovered from the Begin/End comment markers. */
function genH(fileId: string, sections: Array<{ owner: string; defines: Array<[number, string]> }>): string {
  const parts: string[] = ['// Generated', '#include "UObject/ObjectMacros.h"'];
  for (const s of sections) {
    parts.push(`// ********** Begin Class ${s.owner} ****`);
    for (const [line, suffix] of s.defines) {
      parts.push(`#define ${fileId}_${line}_${suffix}`);
    }
    parts.push(`// ********** End Class ${s.owner} ****`);
  }
  parts.push('#undef CURRENT_FILE_ID', `#define CURRENT_FILE_ID ${fileId}`);
  return parts.join('\n') + '\n';
}

function header(text: string): string { return text; }

describe('scanSitesWithOwners', () => {
  it('extracts owner names for UCLASS and GENERATED_BODY', () => {
    const text = [
      'UCLASS()',
      'class UCONNECTPROBE_API AUConnectProbeActor : public AActor',
      '{',
      '\tGENERATED_BODY()',
      '};',
      '',
    ].join('\n');
    const sites = scanSitesWithOwners(text)!;
    expect(sites).toHaveLength(2);
    expect(sites[0]).toMatchObject({ line: 1, macro: 'UCLASS', suffix: 'PROLOG', owner: 'AUConnectProbeActor' });
    expect(sites[1]).toMatchObject({ line: 4, macro: 'GENERATED_BODY', suffix: 'GENERATED_BODY', owner: 'AUConnectProbeActor' });
  });

  it('tracks multiple classes and USTRUCT owners', () => {
    const text = [
      'USTRUCT()',
      'struct PROJ_API FFoo',
      '{',
      '\tGENERATED_USTRUCT_BODY()',
      '};',
      '',
      'UCLASS()',
      'class BAR_API ABar : public AActor',
      '{',
      '\tGENERATED_BODY()',
      '};',
      '',
    ].join('\n');
    const sites = scanSitesWithOwners(text)!;
    const body = sites.find((s) => s.macro === 'GENERATED_USTRUCT_BODY');
    expect(body?.owner).toBe('FFoo');
    expect(body?.suffix).toBe('GENERATED_BODY');
    const uclass = sites.find((s) => s.macro === 'UCLASS');
    expect(uclass?.owner).toBe('ABar');
    const gen = sites.find((s) => s.macro === 'GENERATED_BODY');
    expect(gen?.owner).toBe('ABar');
  });

  it('leaves owner null for body macros before any type marker', () => {
    const text = 'class A { GENERATED_BODY() };\n';
    const sites = scanSitesWithOwners(text)!;
    expect(sites[0]!.owner).toBeNull();
  });
});

describe('parseGeneratedDefines', () => {
  it('attributes defines to owner via Begin markers and parses line keys', () => {
    const fileId = `${FID}_Mod_h`;
    const text = genH(fileId, [
      { owner: 'AActor', defines: [[21, 'PROLOG'], [24, 'GENERATED_BODY']] },
      { owner: 'AWeapon', defines: [[40, 'PROLOG'], [44, 'GENERATED_BODY']] },
    ]);
    const parsed = parseGeneratedDefines(text);
    expect(parsed.fileId).toBe(`${FID}_Mod_h`);
    const defines = parsed.defines;
    const prologs = defines.filter((d) => d.suffix === 'PROLOG');
    expect(prologs).toHaveLength(2);
    expect(prologs[0]).toMatchObject({ owner: 'AActor', lineKey: 21 });
    expect(prologs[1]).toMatchObject({ owner: 'AWeapon', lineKey: 40 });
    // Aux suffixes are excluded.
    expect(defines.every((d) => ['PROLOG', 'VINTERFACES', 'GENERATED_BODY', 'GENERATED_BODY_LEGACY'].includes(d.suffix))).toBe(true);
  });
});

describe('buildThunkAliases', () => {
  const fileId = `${FID}_Mod_h`;

  it('returns no aliases when nothing shifted', () => {
    const h = [
      'UCLASS()',
      'class PROJ_API AActor {',
      '\tGENERATED_BODY()',
      '};',
      '',
    ].join('\n');
    // defines keyed to lines 1 (UCLASS) and 3 (GENERATED_BODY) in this layout
    const g = [
      '// Begin Class AActor',
      `#define ${fileId}_1_PROLOG`,
      `#define ${fileId}_3_GENERATED_BODY`,
      `#define CURRENT_FILE_ID ${fileId}`,
      '',
    ].join('\n');
    const r = buildThunkAliases(h, g);
    expect(r.ambiguous).toBe(false);
    expect(r.aliases).toHaveLength(0);
  });

  it('aliases shifted PROLOG and GENERATED_BODY keys', () => {
    const h = [
      '// comment',
      '',
      'UCLASS()',                       // line 3 now (was 2)
      'class PROJ_API AActor {',
      '',
      '\tGENERATED_BODY()',            // line 6 now (was 3)
      '};',
      '',
    ].join('\n');
    const g = [
      '// Begin Class AActor',
      `#define ${fileId}_2_PROLOG`,
      `#define ${fileId}_3_GENERATED_BODY`,
      `#define CURRENT_FILE_ID ${fileId}`,
      '',
    ].join('\n');
    const r = buildThunkAliases(h, g);
    expect(r.ambiguous).toBe(false);
    expect(r.aliases).toHaveLength(2);
    expect(r.aliases).toContainEqual({ defineName: `${fileId}_3_PROLOG`, targetName: `${fileId}_2_PROLOG` });
    expect(r.aliases).toContainEqual({ defineName: `${fileId}_6_GENERATED_BODY`, targetName: `${fileId}_3_GENERATED_BODY` });
  });

  it('pairs classes by owner, not position (reorder safe)', () => {
    // Header: AWeapon now declared BEFORE AActor; generated.h still has
    // AActor's defines first. Owner matching must not cross-wire them.
    const h = [
      'UCLASS()',
      'class PROJ_API AWeapon {',
      '\tGENERATED_BODY()',
      '};',
      'UCLASS()',
      'class PROJ_API AActor {',
      '\tGENERATED_BODY()',
      '};',
      '',
    ].join('\n');
    const g = [
      '// Begin Class AActor',
      `#define ${fileId}_20_PROLOG`,
      `#define ${fileId}_24_GENERATED_BODY`,
      '// Begin Class AWeapon',
      `#define ${fileId}_30_PROLOG`,
      `#define ${fileId}_34_GENERATED_BODY`,
      `#define CURRENT_FILE_ID ${fileId}`,
      '',
    ].join('\n');
    const r = buildThunkAliases(h, g);
    expect(r.ambiguous).toBe(false);
    // AWeapon site (line 1 PROLOG / 3 body) -> AWeapon defines (30/34)
    expect(r.aliases).toContainEqual({ defineName: `${fileId}_1_PROLOG`, targetName: `${fileId}_30_PROLOG` });
    expect(r.aliases).toContainEqual({ defineName: `${fileId}_3_GENERATED_BODY`, targetName: `${fileId}_34_GENERATED_BODY` });
    // AActor site (line 5 PROLOG / 7 body) -> AActor defines (20/24)
    expect(r.aliases).toContainEqual({ defineName: `${fileId}_5_PROLOG`, targetName: `${fileId}_20_PROLOG` });
    expect(r.aliases).toContainEqual({ defineName: `${fileId}_7_GENERATED_BODY`, targetName: `${fileId}_24_GENERATED_BODY` });
  });

  it('is ambiguous when a class is added (count mismatch)', () => {
    const h = [
      'UCLASS()',
      'class PROJ_API AActor {',
      '\tGENERATED_BODY()',
      '};',
      'UCLASS()',
      'class PROJ_API ANew : public AActor {',
      '\tGENERATED_BODY()',
      '};',
      '',
    ].join('\n');
    const g = [
      '// Begin Class AActor',
      `#define ${fileId}_1_PROLOG`,
      `#define ${fileId}_3_GENERATED_BODY`,
      `#define CURRENT_FILE_ID ${fileId}`,
      '',
    ].join('\n');
    const r = buildThunkAliases(h, g);
    expect(r.ambiguous).toBe(true);
    expect(r.aliases).toHaveLength(0);
  });

  it('is ambiguous when a site has no owner', () => {
    const h = 'GENERATED_BODY()\n';
    const g = `// Begin Class AActor\n#define ${fileId}_1_GENERATED_BODY\n#define CURRENT_FILE_ID ${fileId}\n`;
    const r = buildThunkAliases(h, g);
    expect(r.ambiguous).toBe(true);
  });
});

describe('buildOverlayEntries + writeOverlayFiles', () => {
  let dir: string;
  let projectDir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uhtov-'));
    projectDir = path.join(dir, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes virtual copies with alias block and a valid overlay yaml', () => {
    const fileId = `${FID}_Mod_h`;
    const realGen = path.join(projectDir, 'Intermediate', 'Build', 'Linux', 'T', 'Inc', 'M', 'UHT', 'A.generated.h');
    fs.mkdirSync(path.dirname(realGen), { recursive: true });
    fs.writeFileSync(realGen, [
      '// Begin Class AActor',
      `#define ${fileId}_2_PROLOG`,
      `#define ${fileId}_3_GENERATED_BODY`,
      `#define CURRENT_FILE_ID ${fileId}`,
      '',
    ].join('\n'));

    const h = [
      '',
      'UCLASS()',
      'class PROJ_API AActor {',
      '\tGENERATED_BODY()',
      '};',
      '',
    ].join('\n');
    // UCLASS now line 2 (was... define says 2 — fresh for PROLOG), body line 4 vs define 3 -> stale
    const texts = new Map([['/proj/Source/M/A.h', h]]);
    const { entries, skipped } = buildOverlayEntries(
      projectDir,
      texts,
      () => [{ path: realGen, fileId }],
      (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null),
    );
    expect(skipped).toHaveLength(0);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.virtualContent).toContain(`// UConnect thunk bridge`);
    expect(entries[0]!.virtualContent).toContain(`#define ${fileId}_4_GENERATED_BODY ${fileId}_3_GENERATED_BODY`);
    // PROLOG at line 2 already defined -> no alias for it.
    expect(entries[0]!.virtualContent).not.toContain(`#define ${fileId}_2_PROLOG ${fileId}_2_PROLOG`);

    const yamlPath = writeOverlayFiles(projectDir, entries);
    expect(yamlPath).toBe(uhtOverlayYamlPath(projectDir));
    const yaml = JSON.parse(fs.readFileSync(yamlPath, 'utf8'));
    expect(yaml.version).toBe(0);
    expect(yaml.roots).toHaveLength(1);
    expect(yaml.roots[0].name).toBe(realGen);
    expect(fs.existsSync(yaml.roots[0]['external-contents'])).toBe(true);
    // Virtual copy contains original + aliases.
    const virt = fs.readFileSync(yaml.roots[0]['external-contents'], 'utf8');
    expect(virt).toContain('#define CURRENT_FILE_ID');
    expect(virt).toContain('thunk bridge');
  });

  it('writes empty roots when no entries', () => {
    const yamlPath = writeOverlayFiles(projectDir, []);
    const yaml = JSON.parse(fs.readFileSync(yamlPath, 'utf8'));
    expect(yaml.roots).toHaveLength(0);
  });
});
