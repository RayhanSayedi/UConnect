# Installing UConnect

## Prerequisites

- **VS Code 1.90+**
- **Unreal Engine 5.9** installed (other 5.x versions use the same adapter).
  Make sure you've run the engine's project-file generation at least once so
  a `.code-workspace` file exists next to your `.uproject`.
- **Platform:** Linux is developed and tested (glibc ≥ 2.39 for prebuilt
  binaries — Ubuntu 24.04+, Fedora 40+, Arch). Windows and macOS binaries are
  published but less battle-tested.

No separate clangd install is needed — UConnect manages **UClangd**, its own
UE-focused clangd fork.

## Install the extension

**Marketplace:** search **UConnect** by `rayhansayedi` in the Extensions view.

**GitHub Releases:** download `uconnect-<version>.vsix` from
[Releases](https://github.com/RayhanSayedi/UConnect/releases), then:

```bash
code --install-extension uconnect-<version>.vsix
```

**From source:**

```bash
cd /path/to/UConnect
npm install
npm run package           # -> uconnect-<version>.vsix
code --install-extension uconnect-<version>.vsix
```

## First run

1. Open your project's **`.code-workspace`** file (VS Code → File → Open).
2. Run **UConnect: Open Setup** (`Ctrl+Shift+P`). The wizard detects your
   engine, project, and toolchain, then walks you through:
   - **UClangd** — prebuilt download (~200 MB, recommended), source build
     (~30–90 min, needs git/cmake/ninja), or a manual path/archive.
   - **Compilation database** — generated via UBT if missing.
   - **Index workers** — clangd and engine-index thread counts tuned to your
     CPU/RAM.
3. Open a `.cpp`/`.h` file — clangd starts automatically. First parse builds
   the preamble (~15–20 s for UnrealEditor TUs); indexing continues in the
   background with live status in the status bar.
4. Build via the editor title bar, the dashboard, or **UConnect: Build
   Editor** / **Build Game** / **Build & Launch Editor**.

## If your engine is elsewhere

```jsonc
// settings.json
"uconnect.engineSearchPaths": ["/mnt/games/UnrealEngine"]
// or pin one:
"uconnect.preferredEnginePath": "/home/you/UE_5.9"
```

Engine installs are detected by the presence of `Engine/Build` — any directory
layout works as long as the path points at the engine root.

## UClangd install locations

| Method | Location |
|---|---|
| Prebuilt download / source build | `~/.local/share/uclangd` (`bin/clangd`, `bin/clangd-indexer`, `lib/clang`) |
| Custom path | set `uconnect.uclangdPath` to the binary, its `bin/` dir, or an install/extraction root |

A `.uconnect-install.json` stamp inside the install dir records how it was
installed and which upstream commit — the setup wizard uses it for update
checks.
