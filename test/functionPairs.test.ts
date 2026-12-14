import { describe, expect, it } from 'vitest';
import { analyzeCpp, analyzeHeader, matchPairs } from '../src/unreal/functionPairs';

const HEADER = `
#pragma once
#include "CoreMinimal.h"

UCLASS()
class UCONNECTPROBE_API AUProbeActor : public AActor
{
	GENERATED_BODY()

public:
	AUProbeActor();
	virtual ~AUProbeActor();

	UFUNCTION(BlueprintCallable, Category="Test")
	void DoThing(int32 Count, const FString& Name = TEXT("x"));

	UFUNCTION(BlueprintNativeEvent)
	void OnEvent(float Value) const;

	UFUNCTION(BlueprintImplementableEvent)
	void BpOnly();

	virtual void Pure() = 0;
	virtual void WithDefault() = default;

	void InlineImpl() { int x = 1; }

	static int32 StaticFunc(double D);

	bool operator==(const AUProbeActor& Other) const;

private:
	int32 Helper() const;
};

void FreeFunc(int A);
`;

const CPP = `
#include "UConnectProbeActor.h"

AUProbeActor::AUProbeActor() {}
AUProbeActor::~AUProbeActor() {}

void AUProbeActor::DoThing(int32 Count, const FString& Name) {}

void AUProbeActor::OnEvent_Implementation(float Value) const {}

int32 AUProbeActor::StaticFunc(double D) { return 0; }

bool AUProbeActor::operator==(const AUProbeActor& Other) const { return true; }

int32 AUProbeActor::Helper() const { return 1; }

void FreeFunc(int A) {}
`;

describe('functionPairs', () => {
  it('parses direct base classes', () => {
    const h = analyzeHeader(`
UCLASS()
class PROBE_API AProbeActor : public AActor, public IMyInterface
{
	GENERATED_BODY()
};
struct FPlain { int X; };
`);
    expect(h.classes[0]!.bases).toEqual(['AActor', 'IMyInterface']);
    expect(h.classes[1]!.bases).toEqual([]);
  });

  it('matches all header decls to cpp impls', () => {
    const h = analyzeHeader(HEADER);
    const c = analyzeCpp(CPP);
    const r = matchPairs(h, c);
    expect(r.missingImpl.map((f) => f.name)).toEqual([]);
    expect(r.missingDecl.map((f) => f.name)).toEqual([]);
  });

  it('reports missing impl for unmatched decl', () => {
    const h = analyzeHeader(HEADER);
    const c = analyzeCpp(CPP.replace('void AUProbeActor::DoThing(int32 Count, const FString& Name) {}\n', ''));
    const r = matchPairs(h, c);
    expect(r.missingImpl.map((f) => f.name)).toContain('DoThing');
  });

  it('reports missing decl for unmatched impl', () => {
    const h = analyzeHeader(HEADER);
    const c = analyzeCpp(CPP + '\nvoid AUProbeActor::Undeclared() {}\n');
    const r = matchPairs(h, c);
    expect(r.missingDecl.map((f) => f.name)).toContain('Undeclared');
  });

  it('does not require impl for pure virtual / default / inline / BIE', () => {
    const h = analyzeHeader(HEADER);
    const names = h.functions.filter((f) => !f.needsImpl).map((f) => f.name);
    expect(names).toEqual(expect.arrayContaining(['Pure', 'WithDefault', 'InlineImpl', 'BpOnly']));
  });

  it('matches BlueprintNativeEvent via _Implementation', () => {
    const h = analyzeHeader(HEADER);
    const ev = h.functions.find((f) => f.name === 'OnEvent');
    expect(ev?.isBlueprintNativeEvent).toBe(true);
    const c = analyzeCpp(CPP);
    const impl = c.functions.find((f) => f.name === 'OnEvent_Implementation');
    expect(impl?.className).toBe('AUProbeActor');
  });

  it('distinguishes overloads by signature', () => {
    const h = analyzeHeader(`class A { void F(int); void F(FString); };`);
    const c = analyzeCpp(`void A::F(int) {}\nvoid A::F(FString) {}\n`);
    // class A has no body braces issue — header uses `class A { ... };`
    const r = matchPairs(h, c);
    expect(r.missingImpl).toHaveLength(0);
    expect(r.missingDecl).toHaveLength(0);
  });

  it('flags only the unmatched overload', () => {
    const h = analyzeHeader(`class A { void F(int); void F(FString); };`);
    const c = analyzeCpp(`void A::F(int) {}\n`);
    const r = matchPairs(h, c);
    expect(r.missingImpl.map((f) => f.params)).toHaveLength(1);
    expect(r.missingDecl).toHaveLength(0);
  });

  it('normalizes `Type *Name` and `Type* Name` identically', () => {
    const h = analyzeHeader(`class A { void F(UWorld *World, const FString &Name); };`);
    const c = analyzeCpp(`void A::F(UWorld* World, const FString& Name) {}\n`);
    const r = matchPairs(h, c);
    expect(r.missingImpl).toHaveLength(0);
    expect(r.missingDecl).toHaveLength(0);
  });

  it('BNE decl is NOT satisfied by a plain same-name impl', () => {
    const h = analyzeHeader(`class A { UFUNCTION(BlueprintNativeEvent) void Evt(float V); };`);
    const c = analyzeCpp(`void A::Evt(float V) {}\n`);
    const r = matchPairs(h, c);
    // Plain Evt impl doesn't satisfy BNE — both should be flagged.
    expect(r.missingImpl.map((f) => f.name)).toContain('Evt');
    expect(r.missingDecl.map((f) => f.name)).toContain('Evt');
  });

  it('handles const mismatch as different signature', () => {
    const h = analyzeHeader(`class A { void F() const; };`);
    const c = analyzeCpp(`void A::F() {}\n`);
    const r = matchPairs(h, c);
    // const mismatch → both flagged (they genuinely don't match in C++ either)
    expect(r.missingImpl).toHaveLength(1);
    expect(r.missingDecl).toHaveLength(1);
  });
});
