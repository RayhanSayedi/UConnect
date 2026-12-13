import * as vscode from 'vscode';
import { EnvSnapshot, EnvIssue } from '../core/types';
import { IndexStatus } from '../clangd/indexMonitor';
import { BuildHistoryEntry } from './commands';
import { RequirementCheck, RequirementStatus } from '../toolchain/requirements';

export type UcSection = 'overview' | 'indexing' | 'engine' | 'toolchain' | 'build' | 'logs';

export interface UcTreeItem extends vscode.TreeItem {
  children?: UcTreeItem[];
}

export interface ViewState {
  snapshot: EnvSnapshot | null;
  clangdState: 'stopped' | 'starting' | 'running' | 'error';
  clangdError: string | null;
  isBuilding: boolean;
  lastBuildResult: string | null;
  index: IndexStatus | null;
  buildHistory: BuildHistoryEntry[];
  requirements: RequirementCheck[];
  engineIndexBuilding: { done: number; total: number; paused?: boolean } | null;
  declIndexStats: { count: number } | null;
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

function item(label: string, opts: Partial<UcTreeItem> = {}): UcTreeItem {
  const it = new vscode.TreeItem(
    label,
    opts.collapsibleState ?? vscode.TreeItemCollapsibleState.None,
  ) as UcTreeItem;
  if (opts.children) it.children = opts.children;
  if (opts.command) it.command = opts.command;
  if (opts.description !== undefined) it.description = opts.description;
  if (opts.iconPath) it.iconPath = opts.iconPath;
  if (opts.tooltip !== undefined) it.tooltip = opts.tooltip;
  if (opts.contextValue) it.contextValue = opts.contextValue;
  return it;
}

function section(label: string, children: UcTreeItem[]): UcTreeItem {
  const s = item(label, { collapsibleState: vscode.TreeItemCollapsibleState.Expanded }) as UcTreeItem;
  s.children = children;
  return s;
}

function kv(label: string, value: string | undefined | null, opts: Partial<UcTreeItem> = {}): UcTreeItem | null {
  if (value === undefined || value === null || value === '') return null;
  return item(`${label}: ${value}`, opts);
}

function issueIcon(sev: EnvIssue['severity']): vscode.ThemeIcon {
  switch (sev) {
    case 'error': return new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red'));
    case 'warn': return new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.orange'));
    default: return new vscode.ThemeIcon('info', new vscode.ThemeColor('charts.blue'));
  }
}

export class UConnectTreeProvider implements vscode.TreeDataProvider<UcTreeItem> {
  private readonly emitter = new vscode.EventEmitter<UcTreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(
    private readonly section: UcSection,
    private readonly getState: () => ViewState,
  ) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: UcTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: UcTreeItem): UcTreeItem[] {
    if (element) return element.children ?? [];
    const state = this.getState();
    const snap = state.snapshot;
    switch (this.section) {
      case 'overview': return this.overview(state, snap);
      case 'indexing': return this.indexing(state, snap);
      case 'engine': return this.engine(state, snap);
      case 'toolchain': return this.toolchain(state, snap);
      case 'build': return this.build(state, snap);
      case 'logs': return this.logs(state, snap);
    }
  }

  private overview(state: ViewState, snap: EnvSnapshot | null): UcTreeItem[] {
    if (!snap) return [item('Refreshing environment…')];
    const children: UcTreeItem[] = [];

    const proj = snap.project;
    children.push(section('Project', [
      item(proj ? proj.name : 'No Unreal project detected', {
        description: proj ? proj.projectDir : undefined,
        iconPath: proj ? new vscode.ThemeIcon('folder') : new vscode.ThemeIcon('warning'),
        tooltip: proj?.uprojectPath,
      }),
    ]));

    const eng = snap.engine;
    children.push(section('Unreal Engine', [
      item(eng ? `UE ${eng.version}` : 'No engine selected', {
        description: eng ? eng.rootPath : undefined,
        iconPath: new vscode.ThemeIcon('server'),
        tooltip: eng ? `Source: ${eng.source}` : undefined,
        command: { command: 'uconnect.selectEngine', title: 'Select Engine' },
      }),
    ]));

    const db = snap.compDb;
    children.push(section('Compilation Database', [
      item(db ? `${db.entryCount} translation units` : 'Not found', {
        description: db ? db.path : 'Run Generate Compilation Database',
        iconPath: new vscode.ThemeIcon(db ? 'database' : 'warning'),
        tooltip: db ? `Source: ${db.source}` : undefined,
        command: db ? undefined : { command: 'uconnect.generateCompilationDatabase', title: 'Generate' },
      }),
    ]));

    const issues = snap.issues;
    if (issues.length > 0) {
      children.push(section(`Issues (${issues.length})`, issues.map((iss) => {
        const it = item(iss.message, {
          iconPath: issueIcon(iss.severity),
          tooltip: `${iss.area}: ${iss.message}`,
        });
        if (iss.actionCommand) {
          it.command = { command: iss.actionCommand, title: 'Fix' };
        }
        return it;
      })));
    }

    children.push(item(`Snapshot computed in ${snap.elapsedMs}ms`, {
      iconPath: new vscode.ThemeIcon('watch'),
    }));
    return children;
  }

  private requirementIcon(status: RequirementStatus): vscode.ThemeIcon {
    switch (status) {
      case 'ok': return new vscode.ThemeIcon('check', new vscode.ThemeColor('charts.green'));
      case 'missing': return new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red'));
      case 'warn': return new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.orange'));
      default: return new vscode.ThemeIcon('info', new vscode.ThemeColor('charts.blue'));
    }
  }

  private indexing(state: ViewState, snap: EnvSnapshot | null): UcTreeItem[] {
    const items: UcTreeItem[] = [];

    // ── Requirements ──────────────────────────────────────────────
    items.push(section('Requirements', state.requirements.map((r) => {
      const it = item(r.label, {
        iconPath: this.requirementIcon(r.status),
        description: r.status === 'ok' ? undefined : r.status,
        tooltip: r.detail,
      });
      if (r.fixCommand) {
        it.command = { command: r.fixCommand, title: `Fix: ${r.label}` };
      }
      return it;
    })));

    // ── Game index (clangd background shards) ─────────────────────
    const idx = state.index;
    const gameChildren: UcTreeItem[] = [];
    if (idx && idx.fileCount > 0) {
      gameChildren.push(item(idx.indexing ? 'Indexing…' : 'Idle', {
        description: `${idx.fileCount} files`,
        iconPath: new vscode.ThemeIcon(idx.indexing ? 'sync~spin' : 'check'),
      }));
    } else {
      gameChildren.push(item('No index shards yet', { iconPath: new vscode.ThemeIcon('circle-outline') }));
    }
    gameChildren.push(item('Rebuild Game Index', {
      command: { command: 'uconnect.rebuildGameIndex', title: 'Rebuild' },
      iconPath: new vscode.ThemeIcon('refresh'),
    }));
    items.push(section('Game Index (project)', gameChildren));

    // ── Generated headers (UHT staleness) ─────────────────────────
    const gh = state.generatedHeaders;
    const ghChildren: UcTreeItem[] = [];
    if (gh && gh.trackedCount > 0) {
      const label = gh.uhtRunning ? 'Refreshing…'
        : gh.staleCount > 0 ? `${gh.staleCount} stale`
        : 'Up to date';
      ghChildren.push(item(label, {
        description: `${gh.trackedCount === 1 ? '1 header tracked' : `${gh.trackedCount} headers tracked`}`,
        iconPath: new vscode.ThemeIcon(gh.uhtRunning ? 'sync~spin' : gh.staleCount > 0 ? 'warning' : 'check'),
        tooltip: gh.lastRunAt
          ? `Last UHT run: ${new Date(gh.lastRunAt).toLocaleTimeString()} (${gh.lastRunOk ? 'ok' : 'failed'})`
          : 'No UHT run yet',
      }));
    } else {
      ghChildren.push(item('No headers analyzed yet', { iconPath: new vscode.ThemeIcon('circle-outline') }));
    }
    ghChildren.push(item('Regenerate Generated Headers (UHT)', {
      command: { command: 'uconnect.regenerateGeneratedHeaders', title: 'UHT' },
      iconPath: new vscode.ThemeIcon('tools'),
    }));
    items.push(section('Generated Headers', ghChildren));

    // ── Engine index (shared static .idx via --index-file) ────────
    const ei = snap?.engineIndex ?? null;
    const engChildren: UcTreeItem[] = [];
    if (state.engineIndexBuilding) {
      const b = state.engineIndexBuilding;
      engChildren.push(item(b.paused ? 'Paused…' : 'Building…', {
        description: b.total > 0 ? `${b.done}/${b.total} TUs` : 'starting',
        iconPath: new vscode.ThemeIcon(b.paused ? 'debug-pause' : 'sync~spin'),
      }));
      engChildren.push(item(b.paused ? 'Resume Engine Index' : 'Pause Engine Index', {
        command: { command: b.paused ? 'uconnect.resumeEngineIndex' : 'uconnect.pauseEngineIndex', title: 'Pause/Resume' },
        iconPath: new vscode.ThemeIcon(b.paused ? 'play' : 'debug-pause'),
      }));
      engChildren.push(item('Stop Engine Index', {
        command: { command: 'uconnect.stopEngineIndex', title: 'Stop' },
        iconPath: new vscode.ThemeIcon('debug-stop'),
      }));
    } else if (ei) {
      const stateLabel = ei.state === 'ready' ? 'Ready' : ei.state === 'stale' ? 'Stale' : 'Not built';
      const sizeMb = ei.sizeBytes > 0 ? ` — ${(ei.sizeBytes / 1024 / 1024).toFixed(0)} MB` : '';
      const built = ei.builtAt ? ` — built ${new Date(ei.builtAt).toLocaleDateString()}` : '';
      engChildren.push(item(stateLabel, {
        description: `${ei.headerCount ?? '?'} headers${sizeMb}${built}`,
        iconPath: new vscode.ThemeIcon(ei.state === 'ready' ? 'check' : ei.state === 'stale' ? 'warning' : 'circle-outline'),
        tooltip: ei.idxPath,
      }));
    } else {
      engChildren.push(item('No engine resolved', { iconPath: new vscode.ThemeIcon('warning') }));
    }
    engChildren.push(item(ei?.state === 'ready' ? 'Rebuild Engine Index' : 'Build Engine Index', {
      command: { command: 'uconnect.buildEngineIndex', title: 'Build' },
      iconPath: new vscode.ThemeIcon('database'),
    }));
    if (ei && ei.state !== 'missing') {
      engChildren.push(item('Reveal Index File', {
        command: { command: 'revealFileInOS', title: 'Reveal', arguments: [vscode.Uri.file(ei.idxPath)] },
        iconPath: new vscode.ThemeIcon('folder-opened'),
      }));
    }
    items.push(section('Engine Index (shared static)', engChildren));

    // ── Declaration index (type-name completion) ──────────────────
    const declChildren: UcTreeItem[] = [];
    declChildren.push(item(state.declIndexStats ? `${state.declIndexStats.count} symbols` : 'Not ready', {
      iconPath: new vscode.ThemeIcon('symbol-class'),
      tooltip: 'Lightweight header-declaration index powering type-name completion (engine + project).',
    }));
    declChildren.push(item('Rebuild Declaration Index', {
      command: { command: 'uconnect.rebuildDeclIndex', title: 'Rebuild' },
      iconPath: new vscode.ThemeIcon('refresh'),
    }));
    items.push(section('Declaration Index', declChildren));

    return items;
  }

  private engine(_state: ViewState, snap: EnvSnapshot | null): UcTreeItem[] {
    if (!snap) return [item('Refreshing…')];
    const eng = snap.engine;
    const items: UcTreeItem[] = [];
    items.push(item('Actions', {
      collapsibleState: vscode.TreeItemCollapsibleState.Expanded,
      children: [
        item('Select Unreal Engine…', { command: { command: 'uconnect.selectEngine', title: 'Select Engine' }, iconPath: new vscode.ThemeIcon('folder-opened') }),
        item('Generate Compilation Database', { command: { command: 'uconnect.generateCompilationDatabase', title: 'Generate' }, iconPath: new vscode.ThemeIcon('database') }),
      ],
    }));
    if (!eng) {
      items.push(item('No engine resolved', { iconPath: new vscode.ThemeIcon('warning') }));
      return items;
    }
    items.push(section('Selected Engine', [
      kv('Root', eng.rootPath, { iconPath: new vscode.ThemeIcon('root-folder') })!,
      kv('Version', eng.version, { iconPath: new vscode.ThemeIcon('tag') })!,
      kv('Discovery source', eng.source),
      kv('Changelist', eng.changelist?.toString()),
    ].filter(Boolean) as UcTreeItem[]));
    // UBT / generator paths aren't in EnvSnapshot yet; show issues related to engine.
    const engineIssues = snap.issues.filter((i) => i.area === 'engine' || i.area === 'ubt');
    if (engineIssues.length) {
      items.push(section('Engine Issues', engineIssues.map((i) => item(i.message, { iconPath: issueIcon(i.severity) }))));
    }
    return items;
  }

  private toolchain(state: ViewState, snap: EnvSnapshot | null): UcTreeItem[] {
    const items: UcTreeItem[] = [];
    const cd = snap?.clangd ?? null;
    items.push(section('clangd', [
      item(cd ? `${cd.version}` : 'Not detected', {
        description: cd?.path,
        iconPath: new vscode.ThemeIcon(state.clangdState === 'running' ? 'pass' : state.clangdState === 'error' ? 'error' : 'circle-outline'),
      }),
      kv('State', state.clangdState),
      state.clangdState === 'error' && state.clangdError ? item(`Last error: ${state.clangdError}`, { iconPath: new vscode.ThemeIcon('error') }) : null,
      item('Restart clangd', { command: { command: 'uconnect.restartClangd', title: 'Restart' }, iconPath: new vscode.ThemeIcon('refresh') }),
      item('clangd Status', { command: { command: 'uconnect.clangdStatus', title: 'Status' }, iconPath: new vscode.ThemeIcon('info') }),
    ].filter(Boolean) as UcTreeItem[]));

    if (snap?.compDb) {
      items.push(section('Compilation Database', [
        kv('Path', snap.compDb.path)!,
        kv('Entries', String(snap.compDb.entryCount)),
        kv('Source', snap.compDb.source),
        kv('Managed', snap.compDb.managed ? 'yes' : 'no'),
      ].filter(Boolean) as UcTreeItem[]));
    }

    const idx = state.index;
    if (idx && idx.fileCount > 0) {
      items.push(section('Project Index (clangd shards)', [
        item(idx.indexing ? 'Indexing…' : 'Idle', {
          description: `${idx.fileCount} files`,
          iconPath: new vscode.ThemeIcon(idx.indexing ? 'sync~spin' : 'check'),
        }),
      ]));
    }
    return items;
  }

  private build(state: ViewState, snap: EnvSnapshot | null): UcTreeItem[] {
    const items: UcTreeItem[] = [];
    items.push(item('Actions', {
      collapsibleState: vscode.TreeItemCollapsibleState.Expanded,
      children: [
        item('Build Editor', {
          command: { command: 'uconnect.buildEditor', title: 'Build Editor' },
          iconPath: new vscode.ThemeIcon('tools'),
          description: state.isBuilding ? 'running…' : undefined,
        }),
        item('Build Game', {
          command: { command: 'uconnect.buildGame', title: 'Build Game' },
          iconPath: new vscode.ThemeIcon('tools'),
        }),
        item('Refresh Targets', { command: { command: 'uconnect.refreshEnvironment', title: 'Refresh' }, iconPath: new vscode.ThemeIcon('refresh') }),
      ],
    }));

    if (state.lastBuildResult) {
      items.push(item(`Last build: ${state.lastBuildResult}`, { iconPath: new vscode.ThemeIcon('check') }));
    }
    if (state.buildHistory.length > 0) {
      items.push(section('Recent Builds', state.buildHistory.map((h) =>
        item(`${h.target} — ${h.result} (${(h.durationMs / 1000).toFixed(1)}s)`, {
          description: new Date(h.at).toLocaleTimeString(),
          iconPath: new vscode.ThemeIcon(h.result === 'success' ? 'check' : h.result === 'cancelled' ? 'debug-disconnect' : 'error'),
        })
      )));
    }

    const targets = snap?.buildTargets ?? [];
    if (targets.length === 0) {
      items.push(item('No build targets discovered', { iconPath: new vscode.ThemeIcon('info') }));
    } else {
      items.push(section(`Targets (${targets.length})`, targets.map((t) =>
        item(t.name, {
          description: t.kind + (t.isPrimary ? ' (primary)' : ''),
          iconPath: new vscode.ThemeIcon(t.kind === 'editor' ? 'edit' : 'package'),
        })
      )));
    }
    return items;
  }

  private logs(_state: ViewState, _snap: EnvSnapshot | null): UcTreeItem[] {
    return [
      item('UConnect (main log)', { command: { command: 'uconnect.openLogs', title: 'Open Logs', arguments: ['UConnect'] }, iconPath: new vscode.ThemeIcon('output') }),
      item('UConnect clangd', { command: { command: 'uconnect.openLogs', title: 'Open Logs', arguments: ['UConnect clangd'] }, iconPath: new vscode.ThemeIcon('output') }),
      item('UConnect Build', { command: { command: 'uconnect.openLogs', title: 'Open Logs', arguments: ['UConnect Build'] }, iconPath: new vscode.ThemeIcon('output') }),
      item('Show Diagnostics', { command: { command: 'uconnect.showDiagnostics', title: 'Diagnostics' }, iconPath: new vscode.ThemeIcon('list-unordered') }),
    ];
  }
}
