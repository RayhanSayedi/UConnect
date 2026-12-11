# Installing UConnect on CachyOS

## Prerequisites

```bash
# VS Code (or VSCodium/Code - OSS equivalent)
sudo pacman -S code          # or install from AUR / vendor

# clangd — pick ONE:
sudo pacman -S clang-tools-extra   # provides /usr/bin/clangd (recommended)
# or use UConnect's managed download (see below)

# Unreal Engine 5.9 already installed, e.g.:
#   /home/rayhan/Programs/Unreal_Engine_5.9.0
```

Verify:

```bash
clangd --version        # expect "clangd version 23.x"
ls ~/Programs/Unreal_Engine_5.9.0/Engine/Build/BatchFiles/Linux/Build.sh
```

## Install the extension

```bash
cd /path/to/UConnect
npm install
npm run compile
npm run package           # -> uconnect-<version>.vsix
code --install-extension uconnect-<version>.vsix
```

Or: VS Code → Extensions (`Ctrl+Shift+X`) → `...` → **Install from VSIX…**

## First-run checklist

1. Open your project folder (containing the `.uproject`).
2. Click the **UConnect** icon in the Activity Bar — Overview should show
   project, engine, and compile DB within ~1 s.
3. No compile DB? Run **UConnect: Generate Compilation Database** (~1 min,
   writes only under the project's `.vscode/`).
4. clangd starts automatically ~3 s after activation. First C++ file parse
   takes ~15–20 s (Unreal PCH); background indexing continues afterwards —
   watch the status bar `UConnect indexing (N)`.
5. Build via **UConnect: Build Editor**.

## Optional: managed clangd

If you don't want a system clangd:

1. `UConnect: Install Managed clangd` → Download (~120 MB) → Enable.
2. Or set `"uconnect.clangdManaged": true` after installing once.
3. Revert anytime: set it back to `false` (see Troubleshooting).

## If your engine is elsewhere

```jsonc
// settings.json
"uconnect.engineSearchPaths": ["/mnt/games/UnrealEngine"]
// or pin one:
"uconnect.preferredEnginePath": "/home/you/UE_5.9"
```

Engine installs are detected by the presence of `Engine/Build` — any directory
layout works as long as the path points at the engine root.
