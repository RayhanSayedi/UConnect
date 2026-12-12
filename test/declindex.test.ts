import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DeclarationIndex } from '../src/unreal/declarationIndex';

let root: string;
let engineRoot: string;
let cachePath: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'uconnect-decl-'));
  engineRoot = path.join(root, 'engine');
  const pub = path.join(engineRoot, 'Engine', 'Source', 'FooModule', 'Public');
  fs.mkdirSync(pub, { recursive: true });
  fs.writeFileSync(path.join(pub, 'Foo.h'), `
#include "CoreMinimal.h"
class FOO_API UFooClass : public UObject { GENERATED_BODY() };
struct FOO_API FFooStruct { int32 X; };
enum class EFooEnum : uint8 { One, Two };
class BAR_API UBarOnlyFwdDecl;
`);
  const priv = path.join(engineRoot, 'Engine', 'Source', 'FooModule', 'Private');
  fs.mkdirSync(priv, { recursive: true });
  fs.writeFileSync(path.join(priv, 'Ignored.cpp'), 'not a header');
  cachePath = path.join(root, 'type_index.json');
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('DeclarationIndex', () => {
  it('indexes UE type declarations from engine headers', async () => {
    const idx = new DeclarationIndex(engineRoot, null, cachePath);
    await idx.ensure();
    expect(idx.size()).toBeGreaterThanOrEqual(3);

    const u = idx.prefixSearch('UFoo');
    expect(u.map((s) => s.name)).toContain('UFooClass');
    expect(u[0]!.moduleName).toBe('FooModule');
    expect(u[0]!.engineOwned).toBe(true);

    expect(idx.prefixSearch('FFoo').map((s) => s.name)).toContain('FFooStruct');
    expect(idx.prefixSearch('EFoo').map((s) => s.name)).toContain('EFooEnum');
  });

  it('does not index forward declarations without a body match... actually it does (heuristic)', async () => {
    const idx = new DeclarationIndex(engineRoot, null, cachePath);
    await idx.ensure();
    // UBarOnlyFwdDecl is a `class X;` decl — captured by the heuristic.
    const names = idx.prefixSearch('UBar').map((s) => s.name);
    expect(names).toContain('UBarOnlyFwdDecl');
  });

  it('loads engine symbols from disk cache', async () => {
    const idx1 = new DeclarationIndex(engineRoot, null, cachePath);
    await idx1.ensure();
    expect(fs.existsSync(cachePath)).toBe(true);

    const idx2 = new DeclarationIndex(engineRoot, '/nonexistent-project', cachePath);
    await idx2.ensure();
    expect(idx2.prefixSearch('UFoo').map((s) => s.name)).toContain('UFooClass');
  });

  it('rebuilds when engine root changes', async () => {
    const idx = new DeclarationIndex(path.join(root, 'other-engine'), null, cachePath);
    await idx.ensure();
    expect(idx.prefixSearch('UFoo')).toHaveLength(0);
  });
});
