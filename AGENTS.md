# UConnect — agent notes

## Project layout

- `src/` — extension source (esbuild bundle → `dist/extension.js`)
- `src/ui/` — dashboard webview, native panel, setup wizard, class wizard, commands
- `src/unreal/` — uproject/engine/UBT/UHT/class-gen logic
- `src/uclangd/` — UClangd (UE-focused clangd fork) discovery, download, source build
- `src/index/` — shared engine static index (clangd-indexer, chunked/resumable)
- `src/compdb/` — managed compilation DB + shared PCH generation
- `themes/` — bundled editor color schemes (12 palettes)
- `docs/` — internal docs + `docs/assets/` README media (excluded from vsix)
- `media/` — extension icons (packaged)

## Commands

- `npm run typecheck` — strict TS check
- `npm test` — vitest (65 tests; `UCONNECT_PROBE=<dir>` enables real-engine integration tests)
- `npm run package` — vsce package → `uconnect-<version>.vsix`
- `code --install-extension uconnect-<version>.vsix --force` — local install

## Known limitations / gotchas

- **Opening a `.uproject` file directly is NOT supported yet.** Only opening the
  project's `.code-workspace` file (or its folder) is recognized — project
  discovery runs off `vscode.workspace.workspaceFolders` /
  `workspace.workspaceFile`. TODO: add `.uproject` file-open support.
- Quick fixes: only "Add #include" is wired and verified working. The
  forward-declaration action exists in `src/unreal/quickFix.ts` but is not
  appearing in 1.0.0 — don't advertise it. `addModuleToBuildCs` /
  `enablePluginInUproject` in `src/unreal/projectFiles.ts` are currently
  unwired (no callers).
- Native tree-view panel (`uconnect.panel`) is a stub fallback — webview
  dashboard is the real UI.
- Managed data lives in `.vscode/uconnect/`; UConnect must never modify user
  project files (.clangd, tasks.json, launch.json, UBT outputs).
- Publisher ID is `rayhansayedi` — must match `package.json` `publisher`.
- Releases: tag `v*` triggers `.github/workflows/release.yml` which builds the
  vsix and attaches it to a GitHub release (versioned, not rolling).
