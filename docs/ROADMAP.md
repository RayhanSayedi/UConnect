# UConnect Roadmap

## Milestone 0 — Workspace audit ✅
Workspace was empty; fresh scaffold. Fixture project `UConnectProbe` and UE 5.9.0
confirmed present. System clangd 23.1.5 at `/usr/bin/clangd`.

## Milestone 1 — Extension foundation ✅ (this commit)
- Manifest, Activity Bar container "UConnect", 5 sidebar sections.
- Commands: refresh, select engine, generate compilation DB, restart clangd,
  build editor/game, open logs, diagnostics, quick pick.
- Status bar indicator, output channels, typed config, structured logging.
- Discovery: .uproject, engines (version/UBT/generator/bundled clang),
  build targets, clangd binary, compile_commands.json candidates.
- clangd LSP client lifecycle via vscode-languageclient.
- UBT build runner with streaming + cancellation.
- 22 unit tests passing; strict typecheck clean; esbuild bundle; VSIX packaged.

## Milestone 2 — Environment & Unreal discovery (mostly done)
- [x] .uproject, engine, clangd, compdb, target discovery.
- [x] Manual engine selection (QuickPick + globalState persistence).
- [x] EngineAdapter interface + UE5 adapter (capability path resolution).
- [x] Real integration test pass against UConnectProbe (env-gated vitest).
- [x] Stale compile DB detection (mtime heuristic) surfaced as issue.
- [ ] Multi-engine registry beyond search paths + preferred path.

## Milestone 3 — Compilation database & clangd (core done, validation partial)
- [x] DB discovery + selection + `--compile-commands-dir` + `--query-driver`.
- [x] UConnect-managed normalized DB (`.vscode/uconnect/compile_commands.json`),
      atomic writes, auto-resync when UBT source is newer.
- [x] `-std=c++20` injection via `uconnect.clangdStandard` + `clangdExtraFlags`
      (appended after @rsp args so they win; no .clangd modification needed).
- [x] Managed clangd installer (`uconnect.installManagedClangd`, GitHub release
      download, Linux x86_64, explicit user approval).
- [x] Real-file validation: `clangd --check` on UConnectProbeActor.cpp →
      0 errors, preamble ~300 MB / ~16 s (matches prior baseline).
- [ ] In-editor validation: Extension Development Host run with real LSP
      session (completion, hover, navigation, diagnostics).
- [ ] Performance tuning for 4-thread/15 GiB target (index workers, RAM).

## Milestone 4 — UBT build integration
- [x] Basic build runner (editor/game target, Development config, streaming, cancel).
- [ ] Build problem matcher → Diagnostics integration.
- [ ] Build history, per-target config selection, progress parsing.
- [ ] Verify real `UConnectProbeEditor` build end-to-end.

## Milestone 5 — Performance & reliability
- Startup/RAM profiling, duplicate-process guard, DB refresh reliability,
  error recovery, regression suite.

## Milestone 6 — Local release
- README, CachyOS install guide, config guide, known limitations,
  troubleshooting, packaged VSIX + local install instructions.
