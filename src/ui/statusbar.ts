import * as vscode from 'vscode';
import { ViewState } from './state';

/** Compact status-bar indicator for UConnect's current state. */
export class UConnectStatusBar {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.name = 'UConnect';
    this.item.command = 'uconnect.showQuickPick';
    this.item.show();
  }

  update(state: ViewState): void {
    const snap = state.snapshot;
    if (!snap) {
      this.item.text = '$(sync~spin) UConnect';
      this.item.tooltip = 'UConnect: refreshing environment…';
      return;
    }

    const errors = snap.issues.filter((i) => i.severity === 'error').length;
    const warns = snap.issues.filter((i) => i.severity === 'warn').length;

    if (state.isBuilding) {
      this.item.text = '$(tools) UConnect: building';
    } else if (state.engineIndexBuilding) {
      const b = state.engineIndexBuilding;
      this.item.text = b.paused
        ? '$(debug-pause) UConnect: engine index paused'
        : b.total > 0
          ? `$(sync~spin) UConnect: engine index ${b.done}/${b.total}`
          : '$(sync~spin) UConnect: engine index';
    } else if (state.index?.indexing) {
      this.item.text = `$(sync~spin) UConnect indexing (${state.index.fileCount})`;
    } else if (state.clangdState === 'running') {
      const gh = state.generatedHeaders;
      const ghActive = gh && (gh.staleCount > 0 || gh.uhtRunning || gh.restartInMs !== null);
      if (ghActive) {
        // Phase-aware countdown: debounce -> UHT run -> idle-gated restart.
        let phase: string;
        if (gh!.uhtRunning) {
          phase = gh!.uhtEtaMs !== null
            ? `UHT ~${Math.max(1, Math.ceil(gh!.uhtEtaMs / 1000))}s`
            : `UHT ${Math.max(1, Math.ceil(gh!.uhtElapsedMs / 1000))}s`;
        } else if (gh!.restartInMs !== null) {
          phase = `restart ${Math.max(1, Math.ceil(gh!.restartInMs / 1000))}s`;
        } else if (gh!.nextAnalyzeInMs !== null) {
          phase = gh!.nextAnalyzeInMs < 1000 ? 'UHT soon' : `UHT in ${Math.ceil(gh!.nextAnalyzeInMs / 1000)}s`;
        } else {
          phase = 'stale';
        }
        const count = gh!.staleCount > 0 ? `${gh!.staleCount} stale gen · ` : '';
        this.item.text = `$(warning) UConnect (${count}${phase})`;
      } else {
        this.item.text = '$(check) UConnect';
      }
    } else if (state.clangdState === 'error') {
      this.item.text = '$(error) UConnect';
    } else if (errors > 0) {
      this.item.text = `$(error) UConnect (${errors})`;
    } else if (warns > 0) {
      this.item.text = `$(warning) UConnect (${warns})`;
    } else {
      this.item.text = '$(check) UConnect';
    }

    const lines: string[] = [];
    lines.push(snap.project ? `Project: ${snap.project.name}` : 'Project: none');
    lines.push(snap.engine ? `Engine: UE ${snap.engine.version}` : 'Engine: none');
    lines.push(`clangd: ${state.clangdState}${snap.clangd ? ` (${snap.clangd.version})` : ''}`);
    lines.push(snap.compDb ? `Compile DB: ${snap.compDb.entryCount} TUs` : 'Compile DB: none');
    if (state.index && state.index.fileCount > 0) {
      lines.push(`Game index: ${state.index.indexing ? 'indexing' : 'idle'} (${state.index.fileCount} files)`);
    }
    const ei = snap.engineIndex;
    if (ei) {
      const sizeMb = ei.sizeBytes > 0 ? ` (${(ei.sizeBytes / 1024 / 1024).toFixed(0)} MB)` : '';
      lines.push(`Engine index: ${ei.state}${sizeMb}`);
    }
    const gh = state.generatedHeaders;
    if (gh && gh.trackedCount > 0) {
      const phase = gh.uhtRunning
        ? (gh.uhtEtaMs !== null ? `UHT ~${Math.max(1, Math.ceil(gh.uhtEtaMs / 1000))}s left` : `UHT running (${Math.ceil(gh.uhtElapsedMs / 1000)}s)`)
        : gh.restartInMs !== null ? `clangd restart in ~${Math.ceil(gh.restartInMs / 1000)}s`
        : gh.nextAnalyzeInMs !== null ? 'UHT pending (debounce)'
        : null;
      lines.push(`Generated headers: ${gh.staleCount} stale / ${gh.trackedCount} tracked${phase ? ` — ${phase}` : ''}`);
    }
    const missingReqs = state.requirements.filter((r) => r.status === 'missing' || r.status === 'warn');
    if (missingReqs.length > 0) {
      lines.push(`Requirements: ${missingReqs.length} need attention`);
    }
    if (state.lastBuildResult) lines.push(`Last build: ${state.lastBuildResult}`);
    if (snap.issues.length) {
      lines.push('');
      lines.push('Issues:');
      for (const i of snap.issues.slice(0, 5)) {
        lines.push(`  [${i.severity}] ${i.message}`);
      }
      if (snap.issues.length > 5) lines.push(`  …and ${snap.issues.length - 5} more`);
    }
    this.item.tooltip = new vscode.MarkdownString(lines.join('\n\n'));
  }

  dispose(): void {
    this.item.dispose();
  }
}
