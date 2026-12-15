import * as vscode from 'vscode';
import { EnvSnapshot, EnvIssue } from '../core/types';
import { IndexStatus } from '../clangd/indexMonitor';
import type { UclangdServerInfo } from '../clangd/manager';
import { BuildHistoryEntry } from './commands';
import { RequirementCheck, RequirementStatus } from '../toolchain/requirements';

export interface UcTreeItem extends vscode.TreeItem {
  children?: UcTreeItem[];
}

export interface ViewState {
  snapshot: EnvSnapshot | null;
  clangdState: 'stopped' | 'starting' | 'running' | 'error';
  clangdError: string | null;
  /** Capabilities advertised by UClangd via uclangd/serverInfo （clangd capabilities）. */
  uclangdInfo?: UclangdServerInfo | null;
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

function section(label: string, children: UcTreeItem[], icon?: vscode.ThemeIcon): UcTreeItem {
  const s = item(label, {
    collapsibleState: vscode.TreeItemCollapsibleState.Expanded,
    iconPath: icon,
  }) as UcTreeItem;
  s.children = children;
  return s;
}

function action(label: string, command: string, args?: unknown[], icon?: string): UcTreeItem {
  return item(label, {
    command: { command, title: label, arguments: args },
    iconPath: icon ? new vscode.ThemeIcon(icon) : undefined,
  });
}

function issueIcon(sev: EnvIssue['severity']): vscode.ThemeIcon {
  switch (sev) {
    case 'error': return new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red'));
    case 'warn': return new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.orange'));
    default: return new vscode.ThemeIcon('info', new vscode.ThemeColor('charts.blue'));
  }
}

function statusIcon(status: 'ok' | 'warn' | 'bad' | 'muted'): vscode.ThemeIcon {
  switch (status) {
    case 'ok': return new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('charts.green'));
    case 'warn': return new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('charts.orange'));
    case 'bad': return new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('charts.red'));
    default: return new vscode.ThemeIcon('circle-outline', new vscode.ThemeColor('disabledForeground'));
  }
}

function bar(done: number, total: number, width = 10): string {
  if (total <= 0) return '';
  const filled = Math.round((done / total) * width);
  return '▓'.repeat(filled) + '░'.repeat(width - filled);
}

function fmtBytes(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(0)} MB`;
}

function ago(ts: number | null | undefined): string {
  if (!ts) return '';
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
}

/**
 * Single consolidated tree view — the native (zero-extra-process) panel.
 * Layout: status rows up top (project/engine/clangd/compdb/UHT/requirements),
 * then Indexes / Build / Issues / Logs sections. Actions live as expandable
 * children so rows stay one line each.
 */
export class UConnectTreeProvider implements vscode.TreeDataProvider<UcTreeItem> {
  private readonly emitter = new vscode.EventEmitter<UcTreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly getState: () => ViewState) {}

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
    if (!snap) return [item('Refreshing environment…', { iconPath: new vscode.ThemeIcon('sync~spin') })];
    return [
      ...this.statusRows(state, snap),
      ...this.indexSection(state, snap),
      ...this.buildSection(state, snap),
      ...this.issueSection(state, snap),
      this.logSection(),
    ];
  }

  // ── Status rows (no wrapper section — they ARE the header) ──────

  private statusRows(state: ViewState, snap: EnvSnapshot): UcTreeItem[] {
    const rows: UcTreeItem[] = [];
    const proj = snap.project;
    rows.push(item(proj ? proj.name : 'No Unreal project', {
      description: proj ? 'project' : 'open a .uproject folder',
      iconPath: new vscode.ThemeIcon('root-folder'),
      tooltip: proj ? `${proj.projectDir}\n${proj.uprojectPath}` : undefined,
    }));

    const eng = snap.engine;
    rows.push(item(`Engine — UE ${eng?.version ?? 'none'}`, {
      description: eng?.rootPath,
      iconPath: new vscode.ThemeIcon('settings-gear'),
      tooltip: eng ? `Source: ${eng.source}` : 'No engine selected',
      children: [action('Select Unreal Engine…', 'uconnect.selectEngine', undefined, 'folder-opened')],
      collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
    }));

    const cd = snap.clangd;
    const cs = state.clangdState;
    const cIcon = cs === 'running' ? statusIcon('ok') : cs === 'error' ? statusIcon('bad') : statusIcon('muted');
    const uci = state.uclangdInfo;
    const uFeat = uci?.features?.length ? ` · ${uci.features.length} UE features` : '';
    rows.push(item(`clangd — ${cd?.kind === 'uclangd' ? 'UClangd ' : ''}${cd?.version ?? 'not detected'}`, {
      description: cs + (cd?.kind === 'uclangd' ? ' · UE build' : '') + uFeat + (state.clangdError ? ` · ${state.clangdError}` : ''),
      iconPath: cIcon,
      tooltip: cd?.path,
      children: [
        action('Restart clangd', 'uconnect.restartClangd', undefined, 'refresh'),
        action('clangd Status', 'uconnect.clangdStatus', undefined, 'info'),
        ...(uci ? [item(`UClangd ${uci.version ?? ''} — capabilities`, {
          iconPath: new vscode.ThemeIcon('zap'),
          description: (uci.features ?? []).join(', ') || 'identity only',
          tooltip: JSON.stringify(uci, null, 2),
        })] : []),
      ],
      collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
    }));

    const db = snap.compDb;
    rows.push(item(`Compilation DB — ${db ? `${db.entryCount} TUs` : 'missing'}`, {
      description: db ? db.source + (db.managed ? ' · managed' : '') : 'generate required',
      iconPath: new vscode.ThemeIcon(db ? 'database' : 'warning'),
      tooltip: db?.path,
      children: db ? [] : [action('Generate Compilation Database', 'uconnect.generateCompilationDatabase', undefined, 'database')],
      collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
    }));

    const gh = state.generatedHeaders;
    const ghLabel = !gh || gh.trackedCount === 0 ? 'Generated headers — none'
      : gh.uhtRunning ? 'Generated headers — refreshing…'
      : gh.staleCount > 0 ? `Generated headers — ${gh.staleCount} stale`
      : 'Generated headers — fresh';
    rows.push(item(ghLabel, {
      description: gh ? `${gh.trackedCount} tracked${gh.lastRunAt ? ` · ${ago(gh.lastRunAt)}` : ''}` : undefined,
      iconPath: new vscode.ThemeIcon(gh?.uhtRunning ? 'sync~spin' : gh && gh.staleCount > 0 ? 'warning' : gh && gh.trackedCount > 0 ? 'check' : 'circle-outline'),
      tooltip: gh?.lastRunOk === false ? 'Last UHT run failed' : undefined,
      children: [action('Regenerate Generated Headers (UHT)', 'uconnect.regenerateGeneratedHeaders', undefined, 'tools')],
      collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
    }));

    const badReqs = state.requirements.filter((r) => r.status !== 'ok');
    rows.push(item(`Requirements — ${badReqs.length ? `${badReqs.length} need attention` : 'all ok'}`, {
      iconPath: statusIcon(badReqs.length ? 'warn' : 'ok'),
      children: badReqs.map((r) => {
        const it = item(`${r.label} — ${r.status}`, {
          iconPath: new vscode.ThemeIcon(r.status === 'missing' ? 'error' : 'warning', new vscode.ThemeColor(r.status === 'missing' ? 'charts.red' : 'charts.orange')),
          description: r.detail,
          tooltip: r.detail,
        });
        if (r.fixCommand) it.command = { command: r.fixCommand, title: `Fix: ${r.label}` };
        return it;
      }),
      collapsibleState: badReqs.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    }));
    return rows;
  }

  // ── Indexes ─────────────────────────────────────────────────────

  private indexSection(state: ViewState, snap: EnvSnapshot): UcTreeItem[] {
    const rows: UcTreeItem[] = [];

    const idx = state.index;
    const gDesc = idx
      ? (idx.indexing ? `indexing… ${idx.fileCount} files` : `${idx.fileCount} files`)
      : 'no shards';
    rows.push(item(`Game index — ${gDesc}`, {
      iconPath: new vscode.ThemeIcon(idx?.indexing ? 'sync~spin' : 'package'),
      children: [action('Rebuild Game Index', 'uconnect.rebuildGameIndex', undefined, 'refresh')],
      collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
    }));

    const ei = snap.engineIndex ?? null;
    const eb = state.engineIndexBuilding;
    let eLabel: string;
    let eIcon: vscode.ThemeIcon;
    let eChildren: UcTreeItem[];
    if (eb) {
      const pct = eb.total > 0 ? Math.round((eb.done / eb.total) * 100) : 0;
      eLabel = `Engine index — ${eb.paused ? 'paused' : bar(eb.done, eb.total) + ` ${pct}%`}`;
      eIcon = new vscode.ThemeIcon(eb.paused ? 'debug-pause' : 'sync~spin');
      eChildren = [
        action(eb.paused ? 'Resume Engine Index' : 'Pause Engine Index', eb.paused ? 'uconnect.resumeEngineIndex' : 'uconnect.pauseEngineIndex', undefined, eb.paused ? 'play' : 'debug-pause'),
        action('Stop Engine Index', 'uconnect.stopEngineIndex', undefined, 'debug-stop'),
      ];
    } else if (ei) {
      const st = ei.state === 'ready' ? 'ready' : ei.state === 'stale' ? 'stale' : 'not built';
      const size = ei.sizeBytes > 0 ? ` · ${fmtBytes(ei.sizeBytes / 1024 / 1024)}` : '';
      const hdrs = ei.headerCount != null ? ` · ${ei.headerCount.toLocaleString()} headers` : '';
      eLabel = `Engine index — ${st}${size}${hdrs}`;
      eIcon = statusIcon(ei.state === 'ready' ? 'ok' : ei.state === 'stale' ? 'warn' : 'muted');
      eChildren = [
        action(ei.state === 'ready' ? 'Rebuild Engine Index' : 'Build Engine Index', 'uconnect.buildEngineIndex', undefined, 'database'),
        ...(ei.state !== 'missing' ? [action('Reveal Index File', 'revealFileInOS', [vscode.Uri.file(ei.idxPath)], 'folder-opened')] : []),
      ];
    } else {
      eLabel = 'Engine index — no engine';
      eIcon = statusIcon('muted');
      eChildren = [];
    }
    rows.push(item(eLabel, {
      iconPath: eIcon,
      tooltip: ei?.idxPath,
      children: eChildren,
      collapsibleState: eChildren.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    }));

    rows.push(item(`Declaration index — ${state.declIndexStats ? `${state.declIndexStats.count.toLocaleString()} symbols` : 'not ready'}`, {
      iconPath: new vscode.ThemeIcon('symbol-class'),
      tooltip: 'Header-declaration index powering type-name completion.',
      children: [action('Rebuild Declaration Index', 'uconnect.rebuildDeclIndex', undefined, 'refresh')],
      collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
    }));

    return [section('Indexes', rows, new vscode.ThemeIcon('list-tree'))];
  }

  // ── Build ───────────────────────────────────────────────────────

  private buildSection(state: ViewState, snap: EnvSnapshot): UcTreeItem[] {
    const rows: UcTreeItem[] = [
      action('Build Editor', 'uconnect.buildEditor', undefined, 'tools'),
      action('Build Game', 'uconnect.buildGame', undefined, 'tools'),
      action('Refresh Environment & Targets', 'uconnect.refreshEnvironment', undefined, 'refresh'),
    ];
    if (state.isBuilding) {
      rows[0]!.description = 'running…';
    }
    if (state.lastBuildResult) {
      rows.push(item(`Last build — ${state.lastBuildResult}`, {
        iconPath: new vscode.ThemeIcon('check', new vscode.ThemeColor('charts.green')),
      }));
    }
    if (state.buildHistory.length > 0) {
      rows.push(item('Recent builds', {
        iconPath: new vscode.ThemeIcon('history'),
        children: state.buildHistory.slice(0, 5).map((h) => item(
          `${h.target} — ${h.result} (${(h.durationMs / 1000).toFixed(1)}s)`,
          {
            description: new Date(h.at).toLocaleTimeString(),
            iconPath: new vscode.ThemeIcon(h.result === 'success' ? 'check' : h.result === 'cancelled' ? 'debug-disconnect' : 'error',
              new vscode.ThemeColor(h.result === 'success' ? 'charts.green' : 'charts.red')),
          },
        )),
        collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
      }));
    }
    const targets = snap.buildTargets ?? [];
    if (targets.length > 0) {
      rows.push(item(`Targets (${targets.length})`, {
        iconPath: new vscode.ThemeIcon('symbol-class'),
        children: targets.map((t) => item(t.name, {
          description: t.kind + (t.isPrimary ? ' (primary)' : ''),
          iconPath: new vscode.ThemeIcon(t.kind === 'editor' ? 'edit' : 'package'),
        })),
        collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
      }));
    }
    return [section('Build', rows, new vscode.ThemeIcon('tools'))];
  }

  // ── Issues (only when something's wrong) ────────────────────────

  private issueSection(state: ViewState, snap: EnvSnapshot): UcTreeItem[] {
    const issues: UcTreeItem[] = snap.issues.map((iss) => {
      const it = item(iss.message, {
        iconPath: issueIcon(iss.severity),
        tooltip: `${iss.area}: ${iss.message}`,
      });
      if (iss.actionCommand) it.command = { command: iss.actionCommand, title: 'Fix' };
      return it;
    });
    for (const r of state.requirements.filter((r) => r.status !== 'ok')) {
      const it = item(`Requirement: ${r.label} — ${r.status}`, {
        iconPath: new vscode.ThemeIcon(r.status === 'missing' ? 'error' : 'warning', new vscode.ThemeColor(r.status === 'missing' ? 'charts.red' : 'charts.orange')),
        description: r.detail,
        tooltip: r.detail,
      });
      if (r.fixCommand) it.command = { command: r.fixCommand, title: `Fix: ${r.label}` };
      issues.push(it);
    }
    if (!issues.length) return [];
    return [section(`Issues (${issues.length})`, issues, new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.orange')))];
  }

  // ── Logs ────────────────────────────────────────────────────────

  private logSection(): UcTreeItem {
    return section('Logs', [
      action('UConnect log', 'uconnect.openLogs', ['UConnect'], 'output'),
      action('clangd log', 'uconnect.openLogs', ['UConnect clangd'], 'output'),
      action('Build log', 'uconnect.openLogs', ['UConnect Build'], 'output'),
      action('Show Diagnostics', 'uconnect.showDiagnostics', undefined, 'list-unordered'),
    ], new vscode.ThemeIcon('output'));
  }
}
