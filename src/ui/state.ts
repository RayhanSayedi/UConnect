import { EnvSnapshot } from '../core/types';
import { IndexStatus } from '../clangd/indexMonitor';
import type { UclangdServerInfo } from '../clangd/manager';
import { BuildHistoryEntry } from './commands';
import { RequirementCheck } from '../toolchain/requirements';

/** Shared view state passed to UI providers (status bar, future panels). */
export interface ViewState {
  snapshot: EnvSnapshot | null;
  clangdState: 'stopped' | 'starting' | 'running' | 'error';
  clangdError: string | null;
  /** Capabilities advertised by UClangd via uclangd/serverInfo. */
  uclangdInfo?: UclangdServerInfo | null;
  isBuilding: boolean;
  /** UBT configuration used by build/launch actions (uconnect.buildConfiguration). */
  buildConfiguration: string;
  /** Name of the UBT target currently building (for the Hub headline). */
  buildingTarget?: string | null;
  lastBuildResult: string | null;
  index: IndexStatus | null;
  buildHistory: BuildHistoryEntry[];
  requirements: RequirementCheck[];
  engineIndexBuilding: {
    done: number; total: number; paused?: boolean; phase?: string;
    doneChunks?: number; totalChunks?: number;
    currentChunk?: string | null; chunkDone?: number; chunkTotal?: number;
  } | null;
  /** clangd-indexer binary resolvable — engine index controls need it. */
  engineIndexerAvailable: boolean;
  /** Latest clangd workDone progress (indexing etc.) — mirrored into the Hub. */
  clangdProgress: { title?: string; message?: string; percentage?: number; kind: string; etaMs?: number } | null;
  /** Dashboard action ids currently busy (build-editor, launch-editor, …). */
  actionBusy: string[];
  /** Newer UClangd prebuilt available (dashboard banner). Null when up to
      date, not a prebuilt install, or dismissed for this remote commit. */
  uclangdUpdate: { remoteCommit?: string; remoteAt?: string } | null;
  generatedHeaders: {
    staleCount: number;
    trackedCount: number;
    uhtRunning: boolean;
    lastRunAt: number | null;
    lastRunOk: boolean | null;
    uhtElapsedMs: number;
    uhtEtaMs: number | null;
    nextAnalyzeInMs: number | null;
    restartInMs: number | null;
  } | null;
}
