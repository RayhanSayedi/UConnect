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

## Milestone 2 — Environment & Unreal discovery (partial → next)
- [x] Basic engine/project/clangd/compdb discovery.
- [ ] Multi-engine registry UI, manual engine registration flow.
- [ ] Engine adapter interface (UE 5.9 adapter first; capability detection).
- [ ] Real integration test pass against UConnectProbe.
- [ ] Detect stale compile DB (mtime vs sources) before regenerating.

## Milestone 3 — Compilation database & clangd (partial → next)
- [x] DB discovery + selection + `--compile-commands-dir` + `--query-driver`.
- [ ] UConnect-managed normalized DB writer (`.vscode/uconnect/compile_commands.json`).
- [ ] clangd managed-install workflow (download pinned release).
- [ ] Real-file validation: open UConnectProbeActor.h/.cpp in Extension Dev Host,
      verify preamble builds, macros parse, diagnostics sane.
- [ ] Investigate `-std=c++20` gap: response files lack it; `.clangd` in fixture
      already adds it — decide whether UConnect needs its own mechanism
      (e.g. `--compile-args` or fragment) without touching user `.clangd`.
- [ ] Performance: measure preamble/index RAM on 4-thread box; tune flags.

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
