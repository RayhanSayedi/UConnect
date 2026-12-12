import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { headerCandidatesForType, deriveModuleAndPlugin } from '../src/unreal/symbolSearch';
import { addModuleToBuildCs, buildCsDependencies, enablePluginInUproject, findBuildCsPath } from '../src/unreal/projectFiles';
import { headerIncludePath } from '../src/unreal/includePaths';

const ENGINE = '/home/rayhan/Programs/Unreal_Engine_5.9.0';

describe('headerCandidatesForType', () => {
  it('strips UE prefixes', () => {
    expect(headerCandidatesForType('UCameraComponent')).toContain('CameraComponent.h');
    expect(headerCandidatesForType('AActor')).toContain('Actor.h');
    expect(headerCandidatesForType('FVector')).toContain('Vector.h');
    expect(headerCandidatesForType('UCameraComponent')).toContain('UCameraComponent.h');
  });
});

describe('deriveModuleAndPlugin', () => {
  it('derives Engine module for engine classes', () => {
    const p = `${ENGINE}/Engine/Source/Runtime/Engine/Classes/Camera/CameraComponent.h`;
    const r = deriveModuleAndPlugin(p);
    expect(r.moduleName).toBe('Engine');
    expect(r.pluginName).toBeNull();
  });

  it('derives plugin module for plugin headers', () => {
    const p = `${ENGINE}/Engine/Plugins/Runtime/GameplayAbilities/Source/GameplayAbilities/Public/AbilitySystemComponent.h`;
    const r = deriveModuleAndPlugin(p);
    expect(r.moduleName).toBe('GameplayAbilities');
    expect(r.pluginName).toBe('GameplayAbilities');
  });

  it('handles project module layout', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-'));
    const modDir = path.join(dir, 'Source', 'MyModule');
    fs.mkdirSync(path.join(modDir, 'Public'), { recursive: true });
    const p = path.join(modDir, 'Public', 'Foo.h');
    const r = deriveModuleAndPlugin(p);
    expect(r.moduleName).toBe('MyModule');
    expect(r.pluginName).toBeNull();
  });
});

describe('addModuleToBuildCs', () => {
  const base = `public class X : ModuleRules
{
	public X(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;

		PublicDependencyModuleNames.AddRange(new string[] { "Core", "Engine" });
		PrivateDependencyModuleNames.AddRange(new string[] {  });
	}
}`;

  it('appends to end of AddRange list', () => {
    const out = addModuleToBuildCs(base, 'GameplayAbilities', 'Public');
    expect(out).toContain('"Core", "Engine", "GameplayAbilities"');
  });

  it('appends to end of multi-line AddRange list', () => {
    const ml = `public class X : ModuleRules
{
	public X(ReadOnlyTargetRules Target) : base(Target)
	{
		PublicDependencyModuleNames.AddRange(new string[] {
			"Core",
			"Engine"
		});
	}
}`;
    const out = addModuleToBuildCs(ml, 'GameplayAbilities', 'Public');
    expect(out).toContain('"Engine",\n\t\t\t"GameplayAbilities",\n\t\t});');
  });

  it('returns null when module already present', () => {
    expect(addModuleToBuildCs(base.replace('"Core"', '"Core", "GameplayAbilities"'), 'GameplayAbilities', 'Public')).toBeNull();
  });

  it('adds new list after base() when none exists', () => {
    const bare = `public class X : ModuleRules
{
	public X(ReadOnlyTargetRules Target) : base(Target)
	{
	}
}`;
    const out = addModuleToBuildCs(bare, 'Niagara', 'Private');
    expect(out).toContain('PrivateDependencyModuleNames.Add("Niagara");');
  });
});

describe('enablePluginInUproject', () => {
  it('adds and enables a plugin', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up-'));
    const f = path.join(dir, 'P.uproject');
    fs.writeFileSync(f, JSON.stringify({ FileVersion: 3, Plugins: [{ Name: 'A', Enabled: true }] }));
    const out = enablePluginInUproject(f, 'GameplayAbilities');
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!);
    expect(parsed.Plugins).toContainEqual({ Name: 'GameplayAbilities', Enabled: true });
  });

  it('returns null when already enabled', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up-'));
    const f = path.join(dir, 'P.uproject');
    fs.writeFileSync(f, JSON.stringify({ Plugins: [{ Name: 'A', Enabled: true }] }));
    expect(enablePluginInUproject(f, 'A')).toBeNull();
  });
});

describe('findBuildCsPath', () => {
  it('finds project module Build.cs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-'));
    const modDir = path.join(dir, 'Source', 'MyProj');
    fs.mkdirSync(modDir, { recursive: true });
    const f = path.join(modDir, 'MyProj.Build.cs');
    fs.writeFileSync(f, 'x');
    expect(findBuildCsPath(dir, 'MyProj')).toBe(f);
  });
});

describe('buildCsDependencies', () => {
  it('collects modules from AddRange and Add forms', () => {
    const content = `
PublicDependencyModuleNames.AddRange(new string[] {
	"Core",
	"CoreUObject",
	"Engine",
});
PrivateDependencyModuleNames.Add("MyModule");
PrivateDependencyModuleNames.Add("Other");
`;
    const deps = buildCsDependencies(content);
    for (const m of ['Core', 'CoreUObject', 'Engine', 'MyModule', 'Other']) {
      expect(deps.has(m)).toBe(true);
    }
  });

  it('does not leak modules across dependency lists', () => {
    const content = `
PublicDependencyModuleNames.AddRange(new string[] { "Core" });
PrivateDependencyModuleNames.AddRange(new string[] { "PrivateOnly" });
`;
    const deps = buildCsDependencies(content);
    expect(deps.has('Core')).toBe(true);
    expect(deps.has('PrivateOnly')).toBe(true);
  });
});

describe('headerIncludePath', () => {
  it('returns path relative to Public/Classes ancestor', () => {
    expect(headerIncludePath('/e/Engine/Plugins/G/P/Source/M/Public/Sub/Foo.h')).toBe('Sub/Foo.h');
    expect(headerIncludePath('/e/Engine/Source/Runtime/Core/Public/CoreFwd.h')).toBe('CoreFwd.h');
    expect(headerIncludePath('/x/Classes/Bar.h')).toBe('Bar.h');
  });
});
