import * as vscode from 'vscode';
import { ViewState } from './state';
import { HubEntry, StatusHub } from './hub';

/**
 * Bottom-left UConnect status item. All information lives in the StatusHub —
 * this class only (a) translates ViewState into derived hub entries and
 * (b) renders the worst-severity rollup as the status-bar text + tooltip.
 * Subsystems push pinned entries/events directly to the hub.
 */
export class UConnectStatusBar {
  private readonly item: vscode.StatusBarItem;

  constructor(private readonly hub: StatusHub) {
    // Bottom-left status item, immediately right of the Problems
    // error/warning counts (built-in 'status.problems' = LEFT, priority 50;
    // higher priority sits further left, so 49 lands us right beside it).
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
    this.item.name = 'UConnect';
    this.item.command = 'uconnect.showQuickPick';
    this.item.show();
  }

  update(state: ViewState): void {
    this.hub.setDerived(this.deriveEntries(state));
    this.render();
  }

  /** ViewState → derived hub entries (one per system). */
  private deriveEntries(state: ViewState): HubEntry[] {
    const out: HubEntry[] = [];
    const snap = state.snapshot;
    if (!snap) {
      out.push({ id: 'refresh', source: 'env', severity: 'busy', text: 'refreshing environment…' });
      return out;
    }

    // Project / engine
    if (snap.project) {
      out.push({
        id: 'project', source: 'project', severity: 'ok',
        text: `${snap.project.name} · UE ${snap.engine?.version ?? '?'}`,
        detail: `project: ${snap.project.projectDir}${snap.engine ? `\nengine: ${snap.engine.rootPath}` : ''}`,
      });
    } else {
      out.push({
        id: 'project', source: 'project', severity: 'warn',
        text: 'no project detected',
        detail: 'Open a folder containing a .uproject file.',
        command: 'uconnect.refreshEnvironment',
      });
    }

    // UClangd / clangd
    const cd = snap.clangd;
    if (cd) {
      const isUc = cd.kind === 'uclangd';
      const feats = state.uclangdInfo?.features?.length ?? 0;
      const featTxt = isUc && feats ? ` · ${feats} UE features` : '';
      const base = `${isUc ? 'UClangd' : 'clangd'} ${cd.version}${featTxt}`;
      if (state.clangdState === 'running') {
        out.push({
          id: 'clangd', source: 'clangd', severity: 'ok',
          text: `clangd running · ${base}`,
          detail: `path: ${cd.path}\nstate: running${state.uclangdInfo?.features?.length ? `\nfeatures: ${state.uclangdInfo.features.join(', ')}` : ''}`,
          command: 'uconnect.restartClangd',
        });
      } else if (state.clangdState === 'starting') {
        out.push({ id: 'clangd', source: 'clangd', severity: 'busy', text: `clangd starting · ${base}` });
      } else if (state.clangdState === 'error') {
        out.push({
          id: 'clangd', source: 'clangd', severity: 'error',
          text: `clangd error${state.clangdError ? ` — ${state.clangdError}` : ''}`,
          detail: `path: ${cd.path}\nstate: error${state.clangdError ? `\n${state.clangdError}` : ''}`,
          command: 'uconnect.restartClangd',
        });
      } else {
        out.push({
          id: 'clangd', source: 'clangd', severity: 'info',
          text: `clangd stopped · ${base}`,
          command: 'uconnect.restartClangd',
        });
      }
    } else {
      out.push({
        id: 'clangd', source: 'clangd', severity: 'error',
        text: 'UClangd not found',
        detail: 'No UClangd binary — run UConnect: Open Setup to build or locate one.',
        command: 'uconnect.openSetup',
      });
    }

    // Compile DB
    const cdb = snap.compDb;
    out.push({
      id: 'compdb', source: 'compdb',
      severity: cdb ? 'ok' : 'warn',
      text: cdb ? `compile DB · ${cdb.entryCount} TUs` : 'compile DB missing',
      detail: cdb
        ? `source: ${cdb.source}\npath: ${cdb.path}\ndirectory: ${cdb.directory}${cdb.managed ? '\nmanaged: yes' : ''}`
        : 'No compilation database — generate via UBT / UConnect Setup.',
      command: 'uconnect.generateCompilationDatabase',
    });

    // Game index
    const idx = state.index;
    out.push({
      id: 'index', source: 'index',
      severity: idx?.indexing ? 'busy' : idx && idx.fileCount > 0 ? 'ok' : 'warn',
      text: idx
        ? (idx.indexing ? `game index · indexing (${idx.fileCount})` : `game index · ${idx.fileCount} shards`)
        : 'game index · no data',
      detail: idx ? `files: ${idx.fileCount}\nindexing: ${idx.indexing}${idx.lastGrowthAt ? `\nlast growth: ${new Date(idx.lastGrowthAt).toLocaleString()}` : ''}` : undefined,
      command: 'uconnect.rebuildGameIndex',
    });

    // Engine static index — only surfaced once it exists (ready/stale) or is
    // building. 'missing' is optional and stays out of the Hub entirely; the
    // Setup page documents what it unlocks and what it costs.
    const ei = snap.engineIndex;
    if (ei && ei.state !== 'missing') {
      const eiSize = ei.sizeBytes > 0 ? ` (${Math.round(ei.sizeBytes / 1048576)} MB)` : '';
      out.push({
        id: 'engine-index', source: 'engine-index',
        // 'stale' (engine updated since build) still warrants attention.
        severity: ei.state === 'ready' ? 'ok' : 'warn',
        text: `engine index · ${ei.state}${eiSize}`,
        detail: `state: ${ei.state}${eiSize}\npath: ${ei.idxPath}${ei.builtAt ? `\nbuilt: ${new Date(ei.builtAt).toLocaleString()}` : ''}${ei.headerCount ? `\nheaders: ${ei.headerCount}` : ''}`,
        command: 'uconnect.buildEngineIndex',
      });
    }

    const eib = state.engineIndexBuilding;
    if (eib) {
      const pct = eib.total > 0 ? ` ${Math.round((100 * eib.done) / eib.total)}%` : '';
      out.push({
        id: 'engine-index-build', source: 'engine-index', severity: eib.paused ? 'warn' : 'busy',
        text: `engine index build · ${eib.phase === 'merging' ? 'merging · ' : ''}${eib.paused ? 'paused · ' : ''}${eib.done}${eib.total ? `/${eib.total}` : ''}${pct}`,
        detail: 'Resumable chunked clangd-indexer build — survives VS Code restarts.',
      });
    }

    // Generated headers / UHT
    const gh = state.generatedHeaders;
    if (gh) {
      let phase: string | null = null;
      if (gh.uhtRunning) {
        phase = gh.uhtEtaMs !== null
          ? `UHT ~${Math.max(1, Math.ceil(gh.uhtEtaMs / 1000))}s`
          : `UHT ${Math.max(1, Math.ceil(gh.uhtElapsedMs / 1000))}s`;
      } else if (gh.restartInMs !== null) {
        phase = `restart ${Math.max(1, Math.ceil(gh.restartInMs / 1000))}s`;
      } else if (gh.nextAnalyzeInMs !== null) {
        phase = gh.nextAnalyzeInMs < 1000 ? 'UHT soon' : `UHT in ${Math.ceil(gh.nextAnalyzeInMs / 1000)}s`;
      }
      const active = gh.staleCount > 0 || gh.uhtRunning || gh.restartInMs !== null;
      out.push({
        id: 'uht', source: 'uht',
        severity: gh.uhtRunning ? 'busy' : active ? 'warn' : 'ok',
        text: gh.uhtRunning
          ? `generated headers · UHT running (${Math.ceil(gh.uhtElapsedMs / 1000)}s)`
          : `generated headers · ${gh.staleCount} stale / ${gh.trackedCount} tracked${phase ? ` · ${phase}` : ''}`,
        detail: [
          `stale/missing: ${gh.staleCount}`,
          `tracked headers: ${gh.trackedCount}`,
          `uht running: ${gh.uhtRunning}${gh.uhtElapsedMs ? ` (${Math.ceil(gh.uhtElapsedMs / 1000)}s)` : ''}`,
          gh.uhtEtaMs ? `eta: ~${Math.ceil(gh.uhtEtaMs / 1000)}s` : '',
          gh.nextAnalyzeInMs !== null ? `next analyze in ${Math.ceil(gh.nextAnalyzeInMs / 1000)}s` : '',
          gh.restartInMs !== null ? `clangd restart in ${Math.ceil(gh.restartInMs / 1000)}s` : '',
          `last run: ${gh.lastRunAt ? `${new Date(gh.lastRunAt).toLocaleString()}${gh.lastRunOk === false ? ' (FAILED)' : gh.lastRunOk ? ' (ok)' : ''}` : 'never'}`,
        ].filter(Boolean).join('\n'),
        command: 'uconnect.regenerateGeneratedHeaders',
      });
    }

    // Build
    out.push({
      id: 'build', source: 'build',
      severity: state.isBuilding ? 'busy' : state.lastBuildResult ? 'ok' : 'info',
      text: state.isBuilding ? `building ${state.buildingTarget ?? ''}…`.replace('  ', ' ') : `build · ${state.lastBuildResult || 'idle'}`,
      detail: `UnrealBuildTool\n${state.isBuilding ? `building ${state.buildingTarget ?? 'target'}\n` : ''}last: ${state.lastBuildResult || 'no builds yet'}`,
    });

    // Requirements needing attention
    const missingReqs = state.requirements.filter((r) => r.status === 'missing' || r.status === 'warn');
    if (missingReqs.length > 0) {
      out.push({
        id: 'requirements', source: 'requirements', severity: 'warn',
        text: `requirements · ${missingReqs.length} need attention`,
        detail: missingReqs.map((r) => `- ${r.label}: ${r.detail}`).join('\n'),
        command: 'uconnect.openSetup',
      });
    }

    // Environment issues (errors first)
    snap.issues.slice(0, 8).forEach((i, n) => {
      out.push({
        id: `issue-${n}`, source: 'env',
        severity: i.severity === 'error' ? 'error' : 'warn',
        text: i.message.length > 90 ? i.message.slice(0, 87) + '…' : i.message,
        detail: `[${i.area}] ${i.message}`,
        command: i.actionCommand,
      });
    });
    return out;
  }

  /** Status-bar text: headline busy state > problem count > all-clear. */
  private render(): void {
    const entries = this.hub.all().filter((e) => !e.id.startsWith('ev-'));
    const byId = new Map(entries.map((e) => [e.id, e]));

    const build = byId.get('build');
    const eib = byId.get('engine-index-build');
    const idx = byId.get('index');

    // clangd live progress (indexing %/ETA) wins the headline — it's the
    // most informative busy state. Checked before the derived 'index' row,
    // which would otherwise mask it with a bare "indexing".
    const cp = byId.get('clangd-progress');
    if (cp?.severity === 'busy') {
      const short = cp.text.length > 44 ? cp.text.slice(0, 41) + '…' : cp.text;
      this.item.text = `$(sync~spin) UConnect: ${short}`;
      this.item.tooltip = this.hub.tooltipMarkdown();
      return;
    }

    if (build?.severity === 'busy') {
      const t = build.text.replace(/^building\s*/, '').replace(/…$/, '');
      this.item.text = `$(tools) UConnect: building${t ? ' ' + t : ''}`;
    } else if (eib && eib.severity === 'busy') {
      const m = /build · (\d+)(?:\/(\d+))?/.exec(eib.text);
      this.item.text = eib.text.includes('paused')
        ? '$(debug-pause) UConnect: engine index paused'
        : m?.[2]
          ? `$(sync~spin) UConnect: engine index ${m[1]}/${m[2]}`
          : '$(sync~spin) UConnect: engine index';
    } else if (idx?.severity === 'busy') {
      this.item.text = `$(sync~spin) UConnect indexing`;
    } else {
      // Any other busy work (clangd indexing progress, UHT run, …) gets the
      // headline slot so it's visible without opening the Hub.
      const busy = entries.find((e) => e.severity === 'busy' && !e.id.startsWith('ev-') &&
        !['build', 'engine-index-build', 'index'].includes(e.id));
      if (busy) {
        const short = busy.text.length > 44 ? busy.text.slice(0, 41) + '…' : busy.text;
        this.item.text = `$(sync~spin) UConnect: ${short}`;
        this.item.tooltip = this.hub.tooltipMarkdown();
        return;
      }
      const nErr = entries.filter((e) => e.severity === 'error').length;
      const nWarn = entries.filter((e) => e.severity === 'warn').length;
      if (nErr > 0) {
        this.item.text = `$(error) UConnect (${nErr + nWarn})`;
      } else if (nWarn > 0) {
        this.item.text = `$(warning) UConnect (${nWarn})`;
      } else {
        this.item.text = '$(check) UConnect';
      }
    }
    this.item.tooltip = this.hub.tooltipMarkdown();
  }

  dispose(): void {
    this.item.dispose();
  }
}
