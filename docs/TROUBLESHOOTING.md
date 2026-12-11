# UConnect Troubleshooting

## clangd won't start / "auto-start failed"

Check the **UConnect clangd** output channel first — it contains clangd's own
stderr. Common causes:

- **clangd not installed**: `which clangd` → install `clang-tools-extra`, or use
  *UConnect: Install Managed clangd*.
- **No compile DB**: run *UConnect: Generate Compilation Database*. clangd
  auto-start is skipped without one.
- **Standalone clangd extension conflict**: if the official `clangd` extension
  is enabled, both fight over C/C++ files. Disable it (UConnect warns on
  activation).

## No IntelliSense / "no definition found"

- clangd is probably still **background-indexing** — check the status bar
  (`UConnect indexing (N)`) or count shards:
  `ls .vscode/uconnect/.cache/clangd/index | wc -l`
- If indexing finished and symbols still fail: *UConnect: Restart clangd*,
  then reopen the file.
- Check **UConnect: clangd Status** for state/lastError.

## Build fails

- Read the **UConnect Build** output — UBT errors are streamed there, and
  parser diagnostics also land in the **Problems** panel (`UBT` source).
- "Couldn't find target rules file": target name mismatch — should not happen
  with current discovery; regenerate environment (*UConnect: Refresh
  Environment*).
- UHT error `#include found after .generated.h`: fix include order in the
  header — `.generated.h` must be the last include.
- Exit code non-zero with no obvious error: check
  `~/.config/Epic/UnrealBuildTool/Log.txt` for the full UBT log.

## Compile DB looks stale / wrong

- UConnect prefers `.vscode/uconnect/compile_commands.json` (managed copy).
  Delete it and refresh to force re-materialization from the UBT JSON.
- If sources are newer than the DB, a warning appears under Overview → Issues;
  run *UConnect: Generate Compilation Database* to regenerate.
- The root `compile_commands.json` symlink in the project is user-owned —
  UConnect never touches it.

## Managed clangd issues

- Revert: `"uconnect.clangdManaged": false` in settings, then
  *UConnect: Restart clangd*. Delete
  `~/.config/Code/User/globalStorage/uconnect-dev.uconnect/clangd` to reclaim
  ~120 MB.
- Install fails with HTTP/timeout errors: check network access to
  `github.com` / `objects.githubusercontent.com`.

## Performance on small machines

clangd uses ~4 GB RAM with a full engine index — see
[PERFORMANCE.md](PERFORMANCE.md). To reduce:

```jsonc
"uconnect.clangdBackgroundIndex": false   // weakest nav, lowest RAM
"uconnect.clangdTidy": false              // already default
```

The index persists on disk, so once built it survives restarts.
