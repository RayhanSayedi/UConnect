# UConnect Troubleshooting

## clangd won't start / "auto-start failed"

Check the **UConnect clangd** output channel first — it contains clangd's own
stderr. Common causes:

- **No UClangd binary**: UConnect requires UClangd (its UE-focused clangd
  fork) — stock clangd is not a fallback. Run **UConnect: Open Setup** and
  use the UClangd card (prebuilt download is fastest).
- **No compile DB**: run *UConnect: Generate Compilation Database* or let the
  setup wizard do it. clangd auto-start is skipped without one.
- **Standalone clangd extension conflict**: if the official `clangd`
  extension is enabled, both fight over C/C++ files. Disable it (UConnect
  warns on activation).

## UClangd install problems

- **Prebuilt download fails / wrong glibc**: Linux prebuilt binaries need
  **glibc ≥ 2.39** (Ubuntu 24.04+, Fedora 40+, Arch). Older distros must use
  the setup wizard's *Build from source* card (~30–90 min, needs git, cmake,
  ninja — Python 3.8+ is auto-provisioned if missing).
- **Source build fails**: check the setup wizard's build log; the pipeline
  fetches `RayhanSayedi/UClangd@uclangd-ue-5.9` via sparse git clone (falls
  back to tarball without git). ~10 GB of source+build cache lands next to
  the install dir — the wizard's clean-all option can reclaim it.
- **Wrong binary picked up**: set `uconnect.uclangdPath` to the exact
  binary, its `bin/` dir, or an install/extraction root containing
  `bin/`+`lib/`.
- **Update available**: the wizard checks the release manifest
  (`latest.json` on the `uclangd-latest` release) and offers to re-download
  when the upstream commit changes.

## No IntelliSense / "no definition found"

- clangd is probably still **background-indexing** — check the status bar or
  the dashboard's indexing row.
- Engine-wide Find References needs the **shared engine index** — build it
  once via **UConnect: Build Engine Index** (chunked, resumable; pause/stop
  controls live in the dashboard while it runs). Without it you still get
  per-project indexing, just not engine-wide.
- If indexing finished and symbols still fail: *UConnect: Restart clangd*,
  then reopen the file.
- Check **UConnect: clangd Status** for state/lastError.

## Engine index build issues

- **Build won't start / no clangd-indexer**: the indexer ships inside the
  UClangd package (`bin/clangd-indexer`). If missing, run
  *UConnect: Install clangd-indexer* or reinstall UClangd.
- **Stuck at 0% after reboot**: builds are chunked and resumable — the
  dashboard offers Resume; interrupted chunks are reconciled automatically.
- **Too slow / RAM pressure**: `uconnect.engineIndexThreads` controls
  `--execute-concurrency` (0 = auto). Each worker is a clang instance using
  ~1 GB RAM. Stop the build, change the setting, then Resume — the new value
  applies without losing committed chunks.
- **clangd typing lag during indexing**: raise `uconnect.clangdIndexWorkers`
  (clangd `-j=N`) or lower `uconnect.clangdIndexPriority`. The setup wizard
  suggests values based on your CPU count.

## Build fails

- Read the **UConnect Build** output — UBT errors are streamed there, and
  parser diagnostics also land in the **Problems** panel (`UBT` source).
- "Couldn't find target rules file": target name mismatch — regenerate
  environment (*UConnect: Refresh Environment*).
- UHT error `#include found after .generated.h`: fix include order in the
  header — `.generated.h` must be the last include.
- Exit code non-zero with no obvious error: check the engine's UBT log.

## Compile DB looks stale / wrong

- UConnect prefers `.vscode/uconnect/compile_commands.json` (managed copy).
  Delete it and refresh to force re-materialization from the UBT JSON.
- If sources are newer than the DB, a warning appears in the dashboard;
  run *UConnect: Generate Compilation Database* to regenerate.
- The root `compile_commands.json` symlink in the project is user-owned —
  UConnect never touches it.

## Performance on small machines

clangd uses ~4 GB RAM with a full engine index — see
[PERFORMANCE.md](PERFORMANCE.md). To reduce:

```jsonc
"uconnect.clangdBackgroundIndex": false   // weakest nav, lowest RAM
"uconnect.clangdTidy": false              // already default
"uconnect.engineIndexThreads": 2          // fewer indexer workers
```

The index persists on disk, so once built it survives restarts.
