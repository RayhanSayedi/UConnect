# UConnect Performance Notes

Target hardware: Intel i5-4670 (4 threads), 15 GiB RAM, CachyOS.

## Measured on UConnectProbe + UE 5.9.0 (2026-12-12)

| Metric | Value | Notes |
|---|---|---|
| Env snapshot (project+engine+DB+clangd detect) | ~150–800 ms | Shallow scans only; runs on refresh, not per keystroke |
| clangd process RSS at idle (post-index) | ~3.9 GB | Dominated by in-memory index of engine headers |
| clangd index shards on disk | 2,668 files / 33 MB | Under `.vscode/uconnect/.cache/clangd/index/` |
| First preamble build (UnrealEditor TU) | ~16 s, ~300 MB | Forced-PCH include makes this unavoidable |
| Incremental UBT build (UConnectProbeEditor) | ~7 s | 3 actions, UBA local executor |
| GenerateProjectFiles.sh | ~30–60 s | One-shot, user-initiated only |

## Design choices for modest hardware

- Background indexing **on** by default (clangd manages its own worker pool;
  there is no worker-count flag). Set `uconnect.clangdBackgroundIndex: false`
  to disable entirely — IntelliSense still works, cross-file nav degrades.
- `uconnect.clangdTidy: false` by default — clang-tidy roughly doubles
  per-keystroke analysis cost.
- `uconnect.clangdIndexWorkers` is reserved for future clangd versions;
  currently informational only.
- Environment discovery does **no** recursive filesystem scans: engine search
  is 1 level deep, uproject search is root + 1 level, staleness check caps at
  5,000 files.
- Managed compile DB resync is mtime-based — no regeneration unless the UBT
  source JSON is newer.
- clangd index persists on disk (`.cache/clangd/index`), so restarts reuse it.

## Tuning knobs

| Setting | Effect |
|---|---|
| `uconnect.clangdBackgroundIndex` | false = no persistent index (lower RAM/CPU, weaker nav) |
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
