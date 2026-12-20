# UConnect Architecture

UConnect is a VS Code extension providing an Unreal Engine-focused development
environment. Phase 1 goal: a fast, reliable Unreal C++ dev environment on Linux
(CachyOS) that can grow into a full UE C++ IDE experience.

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
  clangd/
    discovery.ts      clangd binary detection + version probe
    manager.ts        LanguageClient lifecycle, clangd CLI args
  compdb/
    discovery.ts      compile_commands.json discovery/validation/selection
    generate.ts       GenerateProjectFiles.sh runner
  build/ubt.ts        UnrealBuildTool runner (spawn, streaming, cancel)
  ui/
    views.ts          Sidebar tree providers (5 sections)
    statusbar.ts      Status bar indicator
    commands.ts       Command Palette command implementations
```

Domain modules under `core/`, `platform/`, `unreal/`, `clangd/discovery`,
`compdb/discovery`, `build/ubt`, `compdb/generate` avoid importing `vscode` so
they run under plain Node + vitest (see `test/vscode-stub.ts` alias).

## Key design decisions

- **clangd is managed directly** via `vscode-languageclient` (stdio transport).
  UConnect never requires the standalone clangd extension and warns if it is
  active, since both would compete for C/C++ documents.
- **Compilation databases**: UBT's VS Code generator emits
  `.vscode/compileCommands_<Project>.json` plus response files under
  `.vscode/compileCommands_<Project>/`. UConnect discovers candidates, prefers a
  normalized copy at `.vscode/uconnect/compile_commands.json` when present, and
  passes the containing directory to clangd via `--compile-commands-dir`.
  User-owned files (`.clangd`, `compile_commands.json`, symlinks) are never
  modified.
- **clangd flags**: `--background-index` (config-gated), `--clang-tidy`
  (opt-in), `--query-driver=<bundled clang++>` so clangd can interrogate the
  exact driver recorded in UBT response files.
- **UBT builds** spawn `bash Build.sh <Target> <Platform> <Config> <uproject>
  -waitmutex` with argument arrays (no shell interpolation), stream to a
  dedicated output channel, and support cancellation.
- **Performance**: environment snapshot is computed on refresh (not per
  keystroke), filesystem scans are shallow (1 level), engine discovery results
  are computed per refresh and cheap relative to indexing. clangd defaults:
  background index on with default workers (clangd manages its own pool),
  tidy off.

## Configuration ownership

- `.vscode/uconnect/` — UConnect-managed project data (normalized compile DB).
- VS Code `globalStorage` — machine-local caches (managed clangd download, logs).
- UConnect never writes `.clangd`, `.clang-tidy`, `settings.json`, `tasks.json`,
  `launch.json`, or UBT-generated files without explicit user approval.

## Testing

- `npm test` — vitest unit tests for domain logic (uproject, engine, compdb,
  targets, engine matching). The `vscode` module is aliased to a stub.
- `npm run typecheck` — strict TS check.
- `npm run compile` — esbuild bundle to `dist/extension.js`.
- `npm run package` — produces `uconnect-<version>.vsix`.
