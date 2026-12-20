# UConnect

Unreal Engine tooling for VS Code. UConnect finds your engine and project, generates the compilation database, runs UBT builds, and manages its own clangd fork (UClangd) so C++ IntelliSense works the way Unreal expects — engine-wide completion, UE specifier help, and quick fixes that know about `.Build.cs` and `.uproject`.

![UConnect setup wizard and status dashboard](https://raw.githubusercontent.com/RayhanSayedi/UConnect/main/docs/assets/uconnect-setup-tab.png)

## What it does

When you open an Unreal project, UConnect detects the `.uproject`, the engine install, and the toolchain, then sets up everything clangd needs: a normalized compilation database, precompiled headers, and a shared engine index. You get working code intelligence on the first file you open — no `.clangd` config, no `compile_commands.json` wrangling, no extra extensions.

**Builds.** Editor and Game targets are discovered from your `*.Target.cs` files. Build output streams into the dashboard, diagnostics land in the Problems panel, and Build & Launch Editor goes straight from compile to running the editor.

**Code intelligence.** UClangd is a clangd fork with Unreal-specific additions: completion for UE specifiers like `UPROPERTY` and `UFUNCTION`, engine-wide symbol lookup, and signature help that survives template arguments.

![UE specifier completion in VS Code](https://raw.githubusercontent.com/RayhanSayedi/UConnect/main/docs/assets/uconnect-ue-specifiers.gif)

**Quick fixes.** When clangd hits an unknown type, UConnect offers fixes stock clangd can't: forward declare it, add the owning module to your `.Build.cs`, enable the owning plugin in your `.uproject`, or jump to the header. Missing `.generated.h` files trigger an automatic UHT run instead of leaving red squiggles.

**Class wizard.** Right-click a folder in the dashboard's source tree and pick *Add Class...* to get an editor-style generator with a searchable catalog of every UCLASS in the engine.

![Add C++ Class wizard](https://raw.githubusercontent.com/RayhanSayedi/UConnect/main/docs/assets/uconnect-add-class.gif)

**Dashboard.** A sidebar panel shows environment status, clangd indexing progress, source tree, and build controls. There's also a native tree-view fallback if you want near-zero overhead.

**Color schemes.** Twelve bundled editor palettes — Rider, GitHub, One Dark/Light, Monokai, Solarized — via *UConnect: Select Editor Color Scheme*.

## Requirements

- VS Code 1.90+
- Unreal Engine 5.9 (other 5.x versions use the same adapter)
- Linux — developed and tested on CachyOS/Ubuntu-family, glibc ≥ 2.39 for the prebuilt binaries. Windows and macOS binaries are published but less battle-tested.
- .NET SDK (comes with the engine; UBT uses it automatically)

## Install

Search for **UConnect** by `rayhansayedi` in the Extensions view, or install the VSIX:

```bash
npm run package   # produces uconnect-<version>.vsix
code --install-extension uconnect-<version>.vsix
```

## Getting started

1. Open your `.uproject` folder.
2. Run **UConnect: Open Setup** — the wizard detects everything, offers to install UClangd, and generates the compilation database.
3. Open a `.cpp` or `.h` file. clangd starts on its own; the first parse takes a bit while the preamble builds, then indexing runs in the background with live status in the status bar.
4. Build from the editor title bar, the dashboard, or the command palette (**UConnect: Build Editor** / **Build Game** / **Build & Launch Editor**).

## Settings

Everything lives under `uconnect.*`. The setup wizard picks sane defaults for your hardware, but you can tune indexing workers, engine index threads, background indexing, and more in Settings. The full list is in `package.json`.

## License

MIT. UClangd, the clangd backend this extension installs and drives, is a separate project under Apache-2.0 with LLVM Exceptions — see [RayhanSayedi/UClangd](https://github.com/RayhanSayedi/UClangd).
