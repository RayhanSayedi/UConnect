# UConnect

A lightweight, Unreal Engine-focused development environment for VS Code —
engine discovery, UnrealBuildTool integration, and managed clangd C++
intelligence. Phase 1 target: fast, reliable Unreal C++ development on Linux.

## Features

- **Unreal project & engine discovery** — finds `.uproject` files, reads
  `EngineAssociation`, discovers engine installs, resolves UBT /
  GenerateProjectFiles / bundled clang++ via a versioned engine adapter.
- **Managed clangd** — UConnect launches and manages its own clangd over LSP
  (no separate clangd extension needed). Auto-start, restart, status, and an
  optional managed clangd download.
- **UConnect-managed compile DB** — normalized copy of UBT's
  `compileCommands_*.json` under `.vscode/uconnect/` with injected flags
  (`-std=c++20` by default). User files are never modified.
- **UBT builds** — Editor/Game target discovery from `*.Target.cs`, streamed
  build output, cancellation, Problems-panel diagnostics, build history.
- **Rider-style UE intelligence** —
  - Type-name completion across the whole engine (~70k symbols, built in
    seconds from a lightweight header scan, persisted to disk).
  - Engine-wide include visibility: all engine `Public`/`Classes` dirs and
    module `*_API` defines are injected into the managed compile DB.
  - Quick fixes on unknown types: forward declare, add the owning module to
    `.Build.cs`, enable the owning plugin in `.uproject`, open the header —
    also surfaced as inline CodeLens links.
  - Missing `.generated.h` detection with auto-build so UHT output appears.
  - Shared static engine index (`clangdEngineStaticIndex` +
    **UConnect: Build Engine Index**) — one `clangd-indexer` pass per engine
    install, shared by every project via `--index-file`.
- **Status dashboard** — Activity Bar sidebar (Overview / Engine / Toolchain /
  Build / Logs), status-bar indicator with live clangd indexing status.

## Install (local VSIX)

```bash
# from the UConnect repo
npm install
npm run compile
npm run package        # produces uconnect-<version>.vsix
code --install-extension uconnect-<version>.vsix
```

Or in VS Code: Extensions view → `...` → *Install from VSIX…*

## Requirements

- VS Code ≥ 1.90, Linux (developed/tested on CachyOS; Windows/macOS paths are
  stubbed behind platform interfaces).
- Unreal Engine 5.9 (first tested adapter; other 5.x versions use the same
  adapter with capability detection).
- clangd — system install preferred (`/usr/bin/clangd`), or use
  *UConnect: Install Managed clangd*.
- .NET SDK bundled with the engine (UBT uses it automatically).

## Quick start

1. Open your `.uproject` folder (or a `.code-workspace` containing it).
2. UConnect auto-detects project, engine, toolchain, and compile DB (~1 s).
3. If no compile DB exists: *UConnect: Generate Compilation Database*.
4. clangd auto-starts when a DB + binary are present (~3 s after activation).
5. Open a `.cpp`/`.h` — first parse builds the preamble (~15–20 s for
   UnrealEditor TUs); indexing continues in the background (status bar shows it).
6. Build: *UConnect: Build Editor* / *UConnect: Build Game*.

## Configuration

All settings live under `uconnect.*` — see `package.json` for the full schema.
Key ones:

| Setting | Default | Purpose |
|---|---|---|
| `engineSearchPaths` | `[]` | Extra dirs to scan for engine installs |
| `preferredEnginePath` | `""` | Pin an engine root |
| `clangdPath` | `""` | Explicit clangd binary |
| `clangdManaged` | `false` | Use UConnect-managed clangd download |
| `clangdBackgroundIndex` | `true` | Persistent index (disable to save RAM) |
| `clangdTidy` | `false` | clang-tidy diagnostics |
| `clangdStandard` | `"c++20"` | Standard injected into managed compile DB |
| `clangdExtraFlags` | `[]` | Extra flags appended to every DB entry |
| `clangdEngineIncludes` | `true` | Engine-wide `-I` dirs + `*_API` defines |
| `clangdEngineStaticIndex` | `true` | Pass `--index-file` when a shared engine index exists (build via **UConnect: Build Engine Index**) |
| `clangdIndexerPath` | `""` | Explicit `clangd-indexer` path (auto-detected otherwise) |
| `engineIndexThreads` | `4` | Worker threads for the engine index build (`0` = half the cores, max 8) |
| `clangdIndexWorkers` | `1` | clangd background-index worker threads |
| `ueQuickFixes` | `true` | Forward-declare / module / plugin quick fixes |
| `autoBuildOnMissingGeneratedHeader` | `true` | Auto-build when `.generated.h` is missing |
| `autoGenerateCompilationDatabase` | `true` | Auto-generate DB when missing |
| `buildConfiguration` | `"Development"` | UBT configuration |
| `logLevel` | `"info"` | UConnect log verbosity |

Project-level generated data lives in `.vscode/uconnect/` (managed compile DB,
clangd index cache). UConnect never modifies `.clangd`, `.clang-tidy`,
`.vscode/settings.json`, `tasks.json`, `launch.json`, or UBT-generated files.

## Documentation

- `docs/ARCHITECTURE.md` — layering and design decisions
- `docs/ROADMAP.md` — milestone status
- `docs/PERFORMANCE.md` — measured numbers and tuning
- `docs/INSTALL.md` — CachyOS install guide
- `docs/TROUBLESHOOTING.md` — troubleshooting guide

## Development

```bash
npm test          # vitest unit + integration tests
npm run typecheck # strict TS check
npm run compile   # esbuild bundle -> dist/extension.js
npm run watch     # rebuild on change
npm run package   # -> *.vsix
```

Integration tests against the real fixture run with:

```bash
UCONNECT_PROBE=/path/to/project npx vitest run
```

## License

MIT — see [LICENSE](LICENSE). UClangd, the clangd backend this extension
installs and drives, is a separate project licensed under Apache-2.0 with
LLVM Exceptions (see the UClangd repository's `LICENSE.TXT`).
