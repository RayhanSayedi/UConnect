import * as vscode from 'vscode';
import { ViewState } from './views';
import { createLogger } from '../core/logger';

const log = createLogger('dashboard');

/**
 * Webview dashboard replacing the six tree views. Layout ("A1"):
 *   - Status: compact rows (icon, label, right-aligned value, expandable)
 *   - Indexes: four index rows with progress bars + actions
 *   - Build: action buttons, last result, recent history
 *   - Issues: environment problems with fix buttons
 *   - Logs: output-channel shortcuts
 *
 * The host renders all markup server-side — the webview only needs JS for
 * click handling (commands + row expansion), so content is visible even if
 * scripts are constrained. State refreshes post a fresh HTML fragment.
 */
export class UConnectDashboardProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;

  constructor(private readonly getState: () => ViewState) {}

  refresh(): void {
    if (this.view) {
      try {
        void this.view.webview.postMessage({ type: 'html', html: this.contentHtml() });
      } catch (e) {
        log.error(`state post failed: ${e}`);
      }
    }
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
    });
    view.webview.options = { enableScripts: true };
    try {
      view.webview.html = this.html();
    } catch (e) {
      log.error(`html() failed: ${e}`);
      throw e;
    }
    view.webview.onDidReceiveMessage((msg) => {
      try {
        if (msg?.type === 'ready') {
          void view.webview.postMessage({ type: 'html', html: this.contentHtml() });
        } else if (msg?.type === 'command' && typeof msg.command === 'string') {
          void vscode.commands.executeCommand(msg.command, ...(msg.args ?? []));
        } else if (msg?.type === 'error') {
          log.error(`webview error: ${msg.message}`);
        }
      } catch (e) {
        log.error(`message handling failed: ${e}`);
      }
    });
    try {
      void view.webview.postMessage({ type: 'html', html: this.contentHtml() });
    } catch (e) {
      log.error(`initial html post failed: ${e}`);
    }
  }

  private contentHtml(): string {
    try {
      const m = buildModel(this.getState);
      return [
        section('Status', statusHtml(m)),
        section('Indexes', indexesHtml(m)),
        section('Build', buildHtml(m)),
        issuesHtml(m),
        section('Logs', logsHtml()),
      ].join('\n');
    } catch (e) {
      log.error(`contentHtml failed: ${e}`);
      return '<div class="empty">Dashboard error — see UConnect output.</div>';
    }
  }

  private html(): string {
    const nonce = getNonce();
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background, transparent);
    padding: 8px 10px 16px;
  }
  .uc-section { margin-bottom: 14px; }
  .uc-section > .uc-title {
    font-size: 10.5px; font-weight: 700; letter-spacing: .8px;
    text-transform: uppercase; color: var(--vscode-descriptionForeground);
    margin-bottom: 4px; padding: 0 2px;
    display: flex; justify-content: space-between; align-items: center;
  }
  .uc-row {
    display: flex; align-items: center; gap: 8px;
    padding: 4px 6px; border-radius: 5px; cursor: default;
    font-size: 12.5px;
  }
  .uc-row.clickable { cursor: pointer; }
  .uc-row.clickable:hover { background: var(--vscode-list-hoverBackground); }
  .uc-row .uc-ico { width: 16px; text-align: center; flex: none; font-size: 13px; }
  .uc-row .uc-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .uc-row .uc-value {
    color: var(--vscode-descriptionForeground); font-size: 11.5px;
    max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right;
  }
  .uc-row .uc-detail {
    display: none; padding: 2px 6px 6px 30px;
    font-size: 11.5px; color: var(--vscode-descriptionForeground);
    word-break: break-all; width: 100%;
  }
  .uc-row.expanded .uc-detail { display: block; }
  .uc-row .uc-detail .uc-btnrow { margin-top: 4px; display: flex; gap: 6px; flex-wrap: wrap; }
  .dot-ok { color: var(--vscode-testing-iconPassed, #4ec9b0); }
  .dot-warn { color: var(--vscode-testing-iconFailed, #f48771); }
  .dot-info { color: var(--vscode-textLink-foreground, #3794ff); }
  .dot-muted { color: var(--vscode-disabledForeground); }
  .uc-btn {
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.15));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border: none; border-radius: 4px; padding: 3px 10px;
    font-size: 11.5px; cursor: pointer;
  }
  .uc-btn:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.25)); }
  .uc-btn.primary {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  .uc-btn.primary:hover { background: var(--vscode-button-hoverBackground); }
  .uc-btn:disabled { opacity: .5; cursor: default; }
  .uc-bar { height: 5px; border-radius: 3px; background: var(--vscode-editorWidget-border, rgba(128,128,128,.25)); overflow: hidden; margin: 3px 6px 3px 30px; }
  .uc-bar > div { height: 100%; background: var(--vscode-charts-blue, #3794ff); border-radius: 3px; transition: width .3s; }
  .uc-bar.indeterminate > div { width: 30% !important; animation: uc-slide 1.2s ease-in-out infinite alternate; }
  @keyframes uc-slide { from { margin-left: 0; } to { margin-left: 70%; } }
  .uc-issue {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 5px 6px; border-radius: 5px; font-size: 12px;
  }
  .uc-issue:hover { background: var(--vscode-list-hoverBackground); }
  .uc-issue .uc-ico { flex: none; margin-top: 1px; }
  .uc-issue .uc-msg { flex: 1; }
  .uc-issue .uc-btn { flex: none; }
  .uc-history { font-size: 11.5px; color: var(--vscode-descriptionForeground); padding: 1px 6px; }
  .uc-targets { display: flex; gap: 6px; flex-wrap: wrap; padding: 4px 6px; }
  .uc-target {
    font-size: 11px; padding: 2px 8px; border-radius: 10px;
    background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
  }
  .uc-actions-row { padding: 2px 6px 6px; display: flex; gap: 6px; }
  .uc-sub { padding: 2px 6px 4px 30px; display: flex; gap: 6px; }
  .uc-sub-title { padding: 2px 6px 2px; font-size: 10.5px; font-weight: 700; letter-spacing: .8px; text-transform: uppercase; color: var(--vscode-descriptionForeground); }
  .empty { color: var(--vscode-descriptionForeground); font-size: 12px; padding: 4px 6px; font-style: italic; }
</style>
</head>
<body>
  <div id="uc-app">
${this.contentHtml()}
  </div>
<script nonce="${nonce}">
window.onerror = (m, s, l, c) => {
  try { vscode.postMessage({ type: 'error', message: String(m) + ' @' + String(s) + ':' + l + ':' + c }); } catch (_) {}
};
const vscode = acquireVsCodeApi();
document.addEventListener('click', (ev) => {
  const t = ev.target;
  const btn = t.closest('[data-cmd]');
  if (btn) {
    const args = btn.dataset.args ? JSON.parse(btn.dataset.args) : [];
    vscode.postMessage({ type: 'command', command: btn.dataset.cmd, args });
    return;
  }
  const rowEl = t.closest('.uc-row.clickable');
  if (rowEl && rowEl.dataset.expand === '1') rowEl.classList.toggle('expanded');
});
window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.type === 'html') {
    const app = document.getElementById('uc-app');
    if (app) app.innerHTML = m.html;
  }
});
vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}

// ------------------------------------------------------------------
// HTML fragment helpers (server-side render)
// ------------------------------------------------------------------

function buildModel(getState: () => ViewState) {
  const s = getState();
  const snap = s.snapshot;
  const gh = s.generatedHeaders;
  const ei = snap?.engineIndex ?? null;
  const idx = s.index;
  return {
    project: snap?.project
      ? { name: snap.project.name, dir: snap.project.projectDir, uproject: snap.project.uprojectPath }
      : null,
    engine: snap?.engine
      ? { version: snap.engine.version, root: snap.engine.rootPath, source: snap.engine.source }
      : null,
    compDb: snap?.compDb
      ? { entries: snap.compDb.entryCount, path: snap.compDb.path, source: snap.compDb.source, managed: snap.compDb.managed }
      : null,
    clangd: snap?.clangd
      ? { version: snap.clangd.version, path: snap.clangd.path, kind: snap.clangd.kind ?? 'clangd' }
      : null,
    clangdState: s.clangdState,
    clangdError: s.clangdError,
    uclangd: s.uclangdInfo
      ? { version: s.uclangdInfo.version ?? null, features: s.uclangdInfo.features ?? [] }
      : null,
    requirements: s.requirements.map((r) => ({
      label: r.label, status: r.status, detail: r.detail, fix: r.fixCommand ?? null,
    })),
    issues: snap?.issues.map((i) => ({
      severity: i.severity, message: i.message, fix: i.actionCommand ?? null,
    })) ?? [],
    indexes: {
      game: idx ? { fileCount: idx.fileCount, indexing: idx.indexing } : null,
      engine: {
        state: ei?.state ?? 'missing',
        sizeMb: ei ? ei.sizeBytes / 1024 / 1024 : 0,
        headerCount: ei?.headerCount ?? null,
        builtAt: ei?.builtAt ?? null,
      },
      engineBuilding: s.engineIndexBuilding,
      decl: { count: s.declIndexStats?.count ?? null },
      uht: gh
        ? {
            tracked: gh.trackedCount, stale: gh.staleCount, running: gh.uhtRunning,
            lastRunOk: gh.lastRunOk, lastRunAt: gh.lastRunAt,
          }
        : null,
    },
    build: {
      isBuilding: s.isBuilding,
      lastResult: s.lastBuildResult,
      history: s.buildHistory.slice(0, 5).map((h) => ({
        target: h.target, result: h.result, durationMs: h.durationMs, at: h.at,
      })),
      targets: (snap?.buildTargets ?? []).map((t) => ({
        name: t.name, kind: t.kind, isPrimary: t.isPrimary,
      })),
    },
  };
}

type Model = ReturnType<typeof buildModel>;

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function section(title: string, inner: string): string {
  return `<div class="uc-section"><div class="uc-title">${esc(title)}</div>${inner}</div>`;
}

function row(icon: string, label: string, value: string, detail?: string, btns?: string): string {
  const expandable = Boolean(detail || btns);
  const d = expandable
    ? `<div class="uc-detail">${detail ?? ''}${btns ? `<div class="uc-btnrow">${btns}</div>` : ''}</div>`
    : '';
  return `<div class="uc-row${expandable ? ' clickable' : ''}" data-expand="${expandable ? 1 : 0}"><span class="uc-ico">${icon}</span>` +
    `<span class="uc-label">${esc(label)}</span><span class="uc-value">${esc(value)}</span>${d}</div>`;
}

function dot(cls: 'dot-ok' | 'dot-warn' | 'dot-info' | 'dot-muted'): string {
  return `<span class="${cls}">●</span>`;
}

function btn(cmd: string, label: string, args?: unknown[], primary = false, disabled = false): string {
  const a = args ? ` data-args='${JSON.stringify(args)}'` : '';
  return `<button class="uc-btn${primary ? ' primary' : ''}" data-cmd="${esc(cmd)}"${a}${disabled ? ' disabled' : ''}>${esc(label)}</button>`;
}

function ago(ts: number | null | undefined): string {
  if (!ts) return '';
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${s / 60 | 0}m ago` : `${s / 3600 | 0}h ago`;
}

function fmtBytes(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(0)} MB`;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString();
}

// ---- sections ----

function statusHtml(m: Model): string {
  const rows: string[] = [];
  const p = m.project;
  rows.push(row('📁', 'Project', p ? p.name : 'none',
    p ? `${esc(p.dir)}<br>${esc(p.uproject)}` : 'No Unreal project detected — open a .uproject folder.'));
  const e = m.engine;
  rows.push(row('⚙', 'Engine', e ? `UE ${e.version}` : 'none',
    e ? `${esc(e.root)}<br>source: ${esc(e.source)}` : 'No engine selected.',
    btn('uconnect.selectEngine', 'Select Engine…')));
  const cd = m.clangd;
  const cs = m.clangdState;
  const cDot = cs === 'running' ? 'dot-ok' : cs === 'error' ? 'dot-warn' : 'dot-muted';
  const isUc = cd?.kind === 'uclangd';
  const feat = m.uclangd?.features?.length ? `<br>UE features: ${esc(m.uclangd.features.join(', '))}` : '';
  rows.push(row(dot(cDot as 'dot-ok'), isUc ? 'UClangd' : 'clangd',
    cd ? `${cd.version} · ${cs}` : String(cs),
    `${cd ? esc(cd.path) + '<br>' : ''}${isUc ? 'UE-specialized fork<br>' : ''}${m.clangdError ? 'error: ' + esc(m.clangdError) : ''}${feat}`,
    btn('uconnect.restartClangd', 'Restart') + btn('uconnect.clangdStatus', 'Status')));
  const db = m.compDb;
  rows.push(row('🗄', 'Compilation DB',
    db ? `${db.entries} TUs` : 'missing',
    db ? `${esc(db.path)}<br>source: ${esc(db.source)}${db.managed ? ' · managed' : ''}` : 'No compile_commands.json found.',
    db ? undefined : btn('uconnect.generateCompilationDatabase', 'Generate')));
  const gh = m.indexes.uht;
  rows.push(row('🔄', 'Generated headers (UHT)',
    gh ? (gh.running ? 'refreshing…' : gh.stale > 0 ? `${gh.stale} stale` : 'fresh') : '—',
    gh ? `${gh.tracked} headers tracked${gh.lastRunAt ? ` · last run ${ago(gh.lastRunAt)}${gh.lastRunOk === false ? ' (failed)' : ''}` : ''}` : 'No headers analyzed yet.',
    btn('uconnect.regenerateGeneratedHeaders', 'Regenerate')));
  const badReqs = m.requirements.filter((r) => r.status !== 'ok');
  rows.push(row(badReqs.length ? dot('dot-warn') : dot('dot-ok'),
    'Requirements', badReqs.length ? `${badReqs.length} need attention` : 'all ok',
    badReqs.map((r) => `${esc(r.label)} — ${esc(r.detail || r.status)}`).join('<br>') || 'All toolchain requirements satisfied.',
    badReqs.filter((r) => r.fix).map((r) => btn(r.fix!, `Fix: ${r.label}`)).join('')));
  return rows.join('');
}

function indexesHtml(m: Model): string {
  const ix = m.indexes;
  const out: string[] = [];
  const g = ix.game;
  out.push(`<div class="uc-row"><span class="uc-ico">${g && g.indexing ? '🔄' : '📦'}</span>` +
    `<span class="uc-label">Game index</span><span class="uc-value">${esc(g ? (g.indexing ? 'indexing…' : `${g.fileCount} files`) : 'no shards')}</span></div>` +
    (g ? `<div class="uc-bar${g.indexing ? ' indeterminate' : ''}"><div style="width:${g.indexing ? 30 : 100}%"></div></div>` : ''));
  const e = ix.engine;
  const eb = ix.engineBuilding;
  const eState = eb ? (eb.paused ? 'paused' : `building ${eb.total ? Math.round((eb.done / eb.total) * 100) + '%' : '…'}`)
    : e.state === 'ready' ? 'ready' : e.state === 'stale' ? 'stale' : 'not built';
  const eDetail = e.sizeMb ? `${fmtBytes(e.sizeMb)}${e.headerCount ? ` · ${e.headerCount} headers` : ''}` : '';
  const eBtns = eb
    ? btn(eb.paused ? 'uconnect.resumeEngineIndex' : 'uconnect.pauseEngineIndex', eb.paused ? 'Resume' : 'Pause') +
      btn('uconnect.stopEngineIndex', 'Stop')
    : btn('uconnect.buildEngineIndex', e.state === 'ready' ? 'Rebuild' : 'Build');
  out.push(`<div class="uc-row"><span class="uc-ico">${dot(e.state === 'ready' && !eb ? 'dot-ok' : e.state === 'stale' ? 'dot-warn' : 'dot-muted')}</span>` +
    `<span class="uc-label">Engine index</span><span class="uc-value">${esc(eState + (eDetail ? ' · ' + eDetail : ''))}</span></div>` +
    (eb && eb.total ? `<div class="uc-bar"><div style="width:${Math.round((eb.done / eb.total) * 100)}%"></div></div>` : '') +
    `<div class="uc-sub">${eBtns}</div>`);
  out.push(`<div class="uc-row"><span class="uc-ico">${dot('dot-ok')}</span>` +
    `<span class="uc-label">Declaration index</span><span class="uc-value">${ix.decl.count != null ? ix.decl.count.toLocaleString() + ' symbols' : 'not ready'}</span></div>` +
    `<div class="uc-sub">${btn('uconnect.rebuildDeclIndex', 'Rebuild')}</div>`);
  out.push(`<div class="uc-sub">${btn('uconnect.rebuildGameIndex', 'Rebuild game index')}</div>`);
  return out.join('');
}

function buildHtml(m: Model): string {
  const b = m.build;
  const out: string[] = [];
  out.push(`<div class="uc-actions-row">` +
    btn('uconnect.buildEditor', 'Build Editor', undefined, true, b.isBuilding) +
    btn('uconnect.buildGame', 'Build Game', undefined, false, b.isBuilding) +
    `<button class="uc-btn" data-cmd="uconnect.refreshEnvironment" title="Refresh environment">⟳</button></div>`);
  if (b.lastResult) {
    out.push(`<div class="uc-row"><span class="uc-ico">${dot('dot-ok')}</span><span class="uc-label">Last build</span><span class="uc-value">${esc(b.lastResult)}</span></div>`);
  }
  if (b.history.length) {
    out.push('<div class="uc-sub-title">Recent</div>');
    for (const h of b.history) {
      const ok = h.result === 'success';
      out.push(`<div class="uc-history"><span style="color:${ok ? 'var(--vscode-testing-iconPassed,#4ec9b0)' : 'var(--vscode-testing-iconFailed,#f48771)'}">${ok ? '✓' : '✗'}</span> ` +
        `${esc(h.target)} — ${esc(h.result)} (${(h.durationMs / 1000).toFixed(1)}s) · ${fmtTime(h.at)}</div>`);
    }
  }
  if (b.targets.length) {
    out.push('<div class="uc-targets">' + b.targets.map((t) =>
      `<span class="uc-target" title="${esc(t.kind)}">${esc(t.name)}${t.isPrimary ? ' ★' : ''}</span>`).join('') + '</div>');
  }
  return out.join('');
}

function issuesHtml(m: Model): string {
  const issues = m.issues.concat(
    m.requirements.filter((r) => r.status !== 'ok').map((r) => ({
      severity: r.status === 'missing' ? 'error' : 'warn',
      message: `${r.label}${r.detail ? ' — ' + r.detail : ''}`,
      fix: r.fix,
    })),
  );
  if (!issues.length) return '';
  return section('Issues', issues.map((i) =>
    `<div class="uc-issue"><span class="uc-ico">${dot(i.severity === 'error' ? 'dot-warn' : 'dot-info')}</span>` +
    `<span class="uc-msg">${esc(i.message)}</span>` +
    (i.fix ? btn(i.fix, 'Fix') : '') + '</div>').join(''));
}

function logsHtml(): string {
  const logRow = (channel: string, label: string) =>
    `<div class="uc-row clickable" data-cmd="uconnect.openLogs" data-args='${JSON.stringify([channel])}'>` +
    `<span class="uc-ico">📄</span><span class="uc-label">${esc(label)}</span></div>`;
  return logRow('UConnect', 'UConnect log') +
    logRow('UConnect clangd', 'clangd log') +
    logRow('UConnect Build', 'Build log') +
    `<div class="uc-row clickable" data-cmd="uconnect.showDiagnostics">` +
    `<span class="uc-ico">🩺</span><span class="uc-label">Show Diagnostics</span></div>`;
}

function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}
