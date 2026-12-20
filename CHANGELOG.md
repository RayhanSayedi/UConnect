# Changelog

## 1.0.0 — Initial Marketplace Release

First public release of UConnect.

### Highlights

- Guided setup wizard: engine/project/toolchain detection, UClangd install, compilation database generation, and CPU/RAM-based index worker tuning
- Managed UClangd (UE-focused clangd fork): prebuilt binary download for Windows/macOS/Linux, source-build fallback, update checks
- Managed compilation database under `.vscode/uconnect/` — never modifies user project files
- UBT integration: Editor/Game builds, streamed output, cancellation, Problems-panel diagnostics, Build & Launch Editor
- UE-aware intelligence via UClangd: engine-wide type completion, UE specifier completions, shared static engine index
- Quick fixes: forward declarations, `.Build.cs` module insertion, `.uproject` plugin enabling, auto-build on missing `.generated.h`
- Add C++ Class wizard with full engine parent-class catalog
- Status dashboard (webview or native tree), live clangd index status, source browser
- UHT auto-regeneration when reflection headers go stale
- 12 bundled editor color schemes
