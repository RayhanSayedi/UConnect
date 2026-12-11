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

## Post-release backlog (future phases)
- Blueprint↔C++ navigation, reflection-aware inspections, asset browser
- Live Coding integration, Editor comms, Output Log integration
- Problem matcher for clangd diagnostics (currently UBT build diagnostics only)
- Per-target build configuration picker, multi-root workspace polish
- Windows/macOS platform implementations (paths are abstracted)
- Marketplace publishing (not planned yet)
