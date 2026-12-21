# UConnect Architecture

UConnect is a VS Code extension providing an all-in-one Unreal Engine C++
development environment: engine/project discovery, UBT builds, and managed
UClangd-powered C++ intelligence.

## Layering

```
src/
  extension.ts        Activation/deactivation, service wiring
  core/
    types.ts          Domain models (ProjectInfo, EngineInfo, CompDbInfo, ...)
    config.ts         Typed view over `uconnect.*` settings
    logger.ts         Structured logger -> output channel + file
    environment.ts    EnvSnapshot assembly + engine/project resolution
  platform/paths.ts   OS detection, PATH search, ~ expansion (vscode-free)
  unreal/
    uproject.ts       .uproject parsing & discovery (vscode-free)
    engine.ts         Engine validation, version, UBT/generator/compiler paths
    targets.ts        *Target.cs discovery & classification
    classGen.ts       Add-Class code generation from engine templates
    classCatalog.ts   Searchable catalog of every UCLASS in the engine
    quickFix.ts       Code actions: Add #include for unknown types
    uht.ts/uhtRunner.ts  Generated-header staleness detection + UHT runs
    includePaths.ts   Engine-wide -I dirs, *_API defines, header index
    launchConfig.ts   Linux launch.json checks (Wayland/noDebug)
    projectFiles.ts   .Build.cs / .uproject edit helpers
  uclangd/
    discovery.ts      UClangd binary detection (install dirs, PATH, custom path)
    binary.ts         Prebuilt release download + archive install + update check
    source.ts         Sparse git clone / tarball source fetch for builds
    build/runner.ts   Source-build pipeline (cmake/ninja -> install prefix)
    clangdConfig.ts   Managed .clangd config written for clangd
  clangd/
    manager.ts        LanguageClient lifecycle, clangd CLI args
    install.ts        (legacy managed-clangd helpers)
    indexMonitor.ts   Background-index progress tracking
  compdb/
    discovery.ts      compile_commands.json discovery/validation/selection
    managed.ts        Normalized managed DB under .vscode/uconnect/
    generate.ts       GenerateProjectFiles.sh runner
    staleness.ts      Source-vs-DB mtime checks
    pch.ts            Shared static PCH generation (.pch from .gch.rsp)
  index/
    engineIndex.ts    Chunked/resumable clangd-indexer engine static index
    engineIndexTypes.ts
  build/ubt.ts        UnrealBuildTool runner (spawn, streaming, cancel)
  theme/editorColors.ts  Bundled editor color schemes (12 palettes)
  tools/portable.ts   curl/tar/zip helpers, python provisioning
  ui/
    dashboard.ts      Webview dashboard (Status / Source / Tools)
    panel.ts          Native tree-view fallback
    hub.ts            Status-bar info hub
    setup/wizard.ts   Guided first-run setup wizard
    classWizard.ts    Add C++ Class webview panel
    sourceTree.ts     <project>/Source browser backing the dashboard
    statusbar.ts      Status bar indicator
    commands.ts       Command Palette implementations
    state.ts          Shared UI state snapshot
```

Domain modules avoid importing `vscode` where practical so they run under
plain Node + vitest (see `test/vscode-stub.ts` alias).

## Key design decisions

- **UClangd is required.** UConnect drives its own UE-focused clangd fork —
  stock/system clangd is intentionally not a fallback. The setup wizard
  installs it (prebuilt download → source build → manual path/archive, in
  that order of preference) to `~/.local/share/uclangd`.
- **clangd is managed directly** via `vscode-languageclient` (stdio
  transport). UConnect never requires the standalone clangd extension and
  warns if it is active, since both would compete for C/C++ documents.
- **Compilation databases**: UBT's VS Code generator emits
  `.vscode/compileCommands_<Project>.json` plus response files under
  `.vscode/compileCommands_<Project>/`. UConnect discovers candidates,
  prefers a normalized copy at `.vscode/uconnect/compile_commands.json`,
  injects `-std`/extra flags and engine-wide `-I` dirs, and generates shared
  static PCHs that clangd picks up via rewritten `.rsp` files. User-owned
  files (`.clangd`, `compile_commands.json`, `tasks.json`, `launch.json`,
  UBT outputs) are never modified.
- **clangd flags**: `--background-index` (config-gated), `-j=N` from
  `uconnect.clangdIndexWorkers`, `--clang-tidy` (opt-in), `--query-driver`
  for the bundled clang++, `--index-file` for the shared engine index.
- **Engine static index**: one `clangd-indexer --executor=all-TUs` pass per
  engine install, chunked into resumable units with pause/resume/stop that
  survive VS Code restarts and reboots. `engineIndexThreads` controls
  `--execute-concurrency` (0 = auto: `min(8, cores, floor(RAM/2GB))`).
- **UBT builds** spawn `bash Build.sh <Target> <Platform> <Config> <uproject>
  -waitmutex` with argument arrays (no shell interpolation), stream to a
  dedicated output channel, and support cancellation.
- **Performance**: environment snapshot is computed on refresh (not per
  keystroke), filesystem scans are shallow (1 level), engine discovery
  results are computed per refresh.

## Configuration ownership

- `.vscode/uconnect/` — UConnect-managed project data (normalized compile DB,
  clangd index cache, generated PCHs).
- VS Code `globalStorage` — machine-local caches (managed clangd-indexer
  download, engine index registry, logs).
- `~/.local/share/uclangd` — UClangd binaries + `lib/clang` resources.
- UConnect never writes `.clangd`, `.clang-tidy`, `settings.json`,
  `tasks.json`, `launch.json`, or UBT-generated files without explicit user
  approval.

## Testing

- `npm test` — vitest unit tests for domain logic. The `vscode` module is
  aliased to a stub.
- `UCONNECT_PROBE=<project dir> npx vitest run` — integration tests against
  a real Unreal project.
- `npm run typecheck` — strict TS check.
- `npm run compile` — esbuild bundle to `dist/extension.js`.
- `npm run package` — produces `uconnect-<version>.vsix`.
