# UConnect Performance Notes

Target hardware: Intel i5-4670 (4 cores), 15 GiB RAM, CachyOS — the minimum
spec we develop and test against.

## Measured on UConnectProbe + UE 5.9.0

| Metric | Value | Notes |
|---|---|---|
| Env snapshot (project+engine+DB+clangd detect) | ~150–800 ms | Shallow scans only; runs on refresh, not per keystroke |
| clangd process RSS at idle (post-index) | ~3.9 GB | Dominated by in-memory index of engine headers |
| clangd index shards on disk | 2,668 files / 33 MB | Under `.vscode/uconnect/.cache/clangd/index/` |
| First preamble build (UnrealEditor TU) | ~16 s, ~300 MB | Forced-PCH include makes this unavoidable |
| Incremental UBT build (UConnectProbeEditor) | ~7 s | 3 actions, UBA local executor |
| GenerateProjectFiles.sh | ~30–60 s | One-shot, user-initiated only |
| clangd-indexer worker RAM | ~0.75 GB each | Measured on UE 5.9 engine index chunks |
| clangd-indexer CPU | ~0.65 cores/worker | `--execute-concurrency=N` threads inside one process |

## Index worker settings

Two separate knobs — they affect different processes:

| Setting | Process | Flag | Default |
|---|---|---|---|
| `uconnect.clangdIndexWorkers` | clangd (background indexing of open files) | `-j=N` | `3` (wizard suggests per-CPU) |
| `uconnect.engineIndexThreads` | clangd-indexer (one-shot engine index build) | `--execute-concurrency=N` | `0` = auto: `min(8, cores, floor(RAM/2GB))` |

- `clangdIndexWorkers`: higher = faster background indexing, more CPU/RAM.
  `0` disables background indexing entirely.
- `engineIndexThreads`: applies to the *next* index build or resume —
  stop the running build, change it, resume. Oversubscribing cores (e.g. 8
  workers on 4 cores) wastes cycles on context switches; match or slightly
  exceed core count.
- `uconnect.clangdIndexPriority`: `background` (default, idle CPU only) /
  `low` / `normal` — lower priority keeps typing responsive during indexing.

## Design choices for modest hardware

- Background indexing **on** by default. Set
  `uconnect.clangdBackgroundIndex: false` to disable entirely — IntelliSense
  still works, cross-file nav degrades.
- `uconnect.clangdTidy: false` by default — clang-tidy roughly doubles
  per-keystroke analysis cost.
- Environment discovery does **no** recursive filesystem scans: engine search
  is 1 level deep, uproject search is root + 1 level, staleness check caps at
  5,000 files.
- Managed compile DB resync is mtime-based — no regeneration unless the UBT
  source JSON is newer.
- Shared static PCHs are generated once per engine revision and reused across
  projects; stale PCHs regenerate only when inputs actually change.
- clangd index + engine index persist on disk, so restarts reuse them.

## Tuning knobs

| Setting | Effect |
|---|---|
| `uconnect.clangdBackgroundIndex` | false = no persistent index (lower RAM/CPU, weaker nav) |
| `uconnect.clangdIndexWorkers` | clangd `-j=N` background-index workers |
| `uconnect.engineIndexThreads` | clangd-indexer workers for engine index builds |
| `uconnect.clangdIndexPriority` | OS priority for background indexing |
| `uconnect.clangdTidy` | true = clang-tidy diagnostics (slower) |
| `uconnect.clangdStandard` / `clangdExtraFlags` | flags injected into managed compile DB |
| `uconnect.autoGenerateCompilationDatabase` | auto-run GenerateProjectFiles when DB missing |
| `uconnect.buildConfiguration` | Development/Debug/DebugGame/Test/Shipping |

## Known costs (inherent, not bugs)

- ~300 MB preamble per Unreal TU: the UBT response files force-include the
  SharedPCH (~365 include dirs). First open of each .cpp pays this once;
  clangd caches preambles in `.cache/clangd`.
- ~4 GB clangd RSS with full engine index: expected for UE-scale codebases.
  Comparable tools use similar or more RAM. Disable background index if RAM-constrained.
- Engine index build is a one-time ~hours-long batch job per engine install —
  it's chunked and resumable, and runs at low priority so it doesn't block
  editing.
