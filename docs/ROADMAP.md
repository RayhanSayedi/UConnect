# UConnect Roadmap

## Milestone 0 — Workspace audit ✅
Empty workspace; fresh scaffold. Fixture + UE 5.9.0 + clangd 23.1.5 confirmed.

## Milestone 1 — Extension foundation ✅
Manifest, Activity Bar, 5 sidebar views, commands, status bar, config, logging,
test foundation. Verified live in editor.

## Milestone 2 — Environment & Unreal discovery ✅
uproject/engine/clangd/compdb/target discovery, engine selection, EngineAdapter
+ UE5 adapter, stale-DB detection. Integration tests vs UConnectProbe.

## Milestone 3 — Compilation database & clangd ✅
Managed normalized DB (`.vscode/uconnect/`, atomic, auto-resync, `-std=c++20`
injection), clangd LSP lifecycle, `--query-driver`, managed clangd installer.
Verified: clangd --check 0 errors; live IntelliSense + F12 in editor.

## Milestone 4 — UBT build integration ✅
Target discovery (filename-stem names, TargetType), Editor/Game builds, output
streaming (ANSI-stripped), cancellation, progress, Problems-panel diagnostics,
build history (last 5). Verified: UConnectProbeEditor builds ~7 s via extension.

## Milestone 5 — Performance & reliability ✅ (documented)
Measured: snapshot ~150–800 ms, clangd ~3.9 GB RSS / 2,668 index shards,
preamble ~16 s/~300 MB, incremental build ~7 s. Conservative defaults + tuning
knobs documented in docs/PERFORMANCE.md. Index activity indicator in status bar.

## Milestone 6 — Local release ✅
README, INSTALL (CachyOS), PERFORMANCE, TROUBLESHOOTING, ARCHITECTURE.
Packaged VSIX; local install verified repeatedly during development.

## Milestone 7 — Generated-header resilience ✅
Problem: new `UCLASS` headers reference `X.generated.h`, which only exists
after UHT runs (UBT build / editor). Until then clangd reports
'file not found' → red squiggles that persist until build + clangd restart.

- [x] Detect `.generated.h` "file not found" diagnostics → actionable prompt
      ("Build Editor Target" / "Dismiss"), once per file.
- [x] Auto-restart clangd after successful UBT build
      (`uconnect.restartClangdAfterBuild`, default true).
- [ ] Consider lightweight UHT-only generation path (UBT -Mode investigation).

## Milestone 8 — Code actions ✅
Problem: clangd's only quick fix for unknown types is `#include`; users want
forward declarations and module-level fixes beyond what stock clangd offers.

- [x] "Forward declare 'X'" code action for unknown-type diagnostics
      (inserts `class X;` after the include block).
- [x] Engine symbol → module resolver (`src/unreal/symbolSearch.ts`):
      lazy basename index of `Engine/Source` + `Engine/Plugins`, derives
      owning module + plugin from UE directory layout.
- [x] Quick fix: add missing module to `.Build.cs`
      (`PublicDependencyModuleNames`, handles AddRange/Add/bare forms).
- [x] Quick fix: enable required plugin in `.uproject` when the module's
      plugin isn't enabled (e.g. GameplayAbilities for GAS types).
- [x] Master toggle `uconnect.ueQuickFixes` (default true).
- [ ] Distinguish "module missing" vs "plugin disabled" vs "type genuinely
      unknown" in the action labels/descriptions (partial: separate actions
      are offered; ordering could be smarter).

## Post-release backlog (future phases)
- Blueprint↔C++ navigation, reflection-aware inspections, asset browser
- Live Coding integration, Editor comms, Output Log integration
- Problem matcher for clangd diagnostics (currently UBT build diagnostics only)
- Per-target build configuration picker, multi-root workspace polish
- Windows/macOS platform implementations (paths are abstracted)
- Marketplace publishing (not planned yet)
