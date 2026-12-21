# UConnect

*Developed with AI assistance.*

No lock-in or AI subscription selling scheme.  
Fully open-source, all-in-one extension for Unreal Engine C++ development in VS Code. At its core is UE-specific intelligence: UConnect manages its own clangd fork (UClangd) with Unreal-aware completion, specifier help, and quick fixes that understand `.Build.cs` and `.uproject` — so code intelligence works the moment you open a file, with no clangd config to write.

![UConnect setup wizard and status dashboard](https://raw.githubusercontent.com/RayhanSayedi/UConnect/main/docs/assets/uconnect-setup-tab.png)

## What it does

Open your project's `.code-workspace` file and UConnect takes it from there: it finds the engine, generates the compilation database, builds precompiled headers, and constructs a shared engine index — all behind a minimal UI that keeps the features you need close at hand.

**Builds:** Editor and Game targets are discovered from your `*.Target.cs` files. Build output streams into the dashboard, diagnostics land in the Problems panel, and Build & Launch Editor goes straight from compile to a running editor.

**Code intelligence:** UClangd completes UE specifiers like `UPROPERTY` and `UFUNCTION` with descriptions, resolves engine-wide symbols, and keeps signature help working inside template arguments.

![UE specifier completion in VS Code](https://raw.githubusercontent.com/RayhanSayedi/UConnect/main/docs/assets/uconnect-ue-specifiers.gif)

**Quick fixes:** When clangd reports an unknown type, UConnect suggests the correct `#include` for the declaring header — resolved across your project and the whole engine.

**Class wizard:** Right-click a folder in the dashboard's source tree and pick *Add Class...* for an editor-style generator with a searchable catalog of every UCLASS in the engine.

![Add C++ Class wizard](https://raw.githubusercontent.com/RayhanSayedi/UConnect/main/docs/assets/uconnect-add-class.gif)

**Dashboard:** One sidebar panel for environment status, clangd indexing progress, the source tree, and build controls — everything in a single glanceable place.

**Color schemes:** Twelve bundled editor palettes — Rider, GitHub, One Dark/Light, Monokai, Solarized — switchable from the command palette.

## Requirements

- VS Code 1.90+
- Unreal Engine 5.9 (other 5.x versions use the same adapter)
- Supported platforms: Linux, Windows, macOS. Developed and tested on Linux; Windows and macOS binaries are less battle-tested.

## Install

From the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=rayhansayedi.uconnect) — search **UConnect** by `rayhansayedi` — or download the `.vsix` from [GitHub Releases](https://github.com/RayhanSayedi/UConnect/releases):

```bash
code --install-extension uconnect-<version>.vsix
```

Or in VS Code: Extensions view → `...` → *Install from VSIX…*

## Getting started

1. Open your project's `.code-workspace` file (Generate for Visual Studio Code from Unreal Engine).
2. Run **UConnect: Open Setup** — the wizard detects your engine and project, offers to install UClangd, and generates the compilation database.
3. Open a `.cpp` or `.h` file. clangd starts on its own; the first parse takes a bit while the preamble builds, then indexing runs in the background with live status in the status bar.
4. Build from the editor title bar, the dashboard, or the command palette (**UConnect: Build Editor** / **Build Game** / **Build & Launch Editor**).

## Settings

Everything lives under `uconnect.*`. The setup wizard picks sane defaults for your hardware, but you can tune indexing workers, engine index threads, background indexing, and more in Settings. The full list is in `package.json`.

## License

MIT. UClangd, the clangd backend this extension installs and drives, is a separate project under Apache-2.0 with LLVM Exceptions — see [RayhanSayedi/UClangd](https://github.com/RayhanSayedi/UClangd).
