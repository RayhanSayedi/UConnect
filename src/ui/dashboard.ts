import * as vscode from 'vscode';
import * as nodePath from 'path';
import { ViewState } from './state';
import { listSourceDir as listSourceEntries, sourceRoot } from './sourceTree';
import { createLogger } from '../core/logger';

const log = createLogger('dashboard');

/**
 * UConnect side-panel dashboard — the single UI surface. Three sections:
 *   Status — at-a-glance list rows (UClangd, compdb, indexes, UHT, build);
 *            details live in hover tooltips
 *   Source — file explorer rooted at <project>/Source (lazy-loaded)
 *   Tools  — build/index/UHT/setup actions
 *
 * The webview renders client-side from a JSON ViewState pushed by the
 * extension; the only server round-trips are Source directory listings and
 * action messages.
 */
export class UConnectDashboardProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | null = null;
  private pendingState: ViewState | null = null;

  // UI state persisted extension-host-side (webview getState/setState does
  // not survive the WebviewView being disposed on sidebar switches).
  private uiH: { status?: number; source?: number; tools?: number } = {};
  private openDirs = new Set<string>();

  constructor(
    private readonly getState: () => ViewState,
    private readonly storage?: vscode.Memento,
  ) {
    const h = storage?.get<{ status?: number; source?: number; tools?: number }>('uconnect.ui.heights');
    if (h && typeof h === 'object') this.uiH = { ...h };
    const dirs = storage?.get<string[]>('uconnect.ui.openDirs');
    if (Array.isArray(dirs)) this.openDirs = new Set(dirs.filter((d) => typeof d === 'string'));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html();
    view.webview.onDidReceiveMessage((msg) => void this.onMessage(msg));
    view.onDidDispose(() => { this.view = null; });
    // Remember whether the dashboard was open so the next window/project
    // load can re-focus it automatically.
    view.onDidChangeVisibility(() => {
      // Track whether the dashboard is open *now* — on next launch it
      // re-focuses only if it was visible when the window closed.
      void this.storage?.update('uconnect.dashboardWasVisible', view.visible);
    });
    if (this.pendingState) this.push(this.pendingState);
  }

  /** Re-focus the dashboard view in the sidebar (no-op if unavailable). */
  async show(): Promise<void> {
    try {
      await vscode.commands.executeCommand('uconnect.dashboard.focus');
    } catch {
      try { await vscode.commands.executeCommand('workbench.view.extension.uconnect'); }
      catch { /* view container not visible */ }
    }
  }

  /** Tell the webview to drop cached Source listings and re-render. */
  refreshSource(): void {
    try {
      this.view?.webview.postMessage({ type: 'source:refresh' });
    } catch { /* panel gone */ }
  }

  /** Flash newly-created files in the Source tree so they're easy to spot. */
  flashFiles(paths: string[]): void {
    try {
      this.view?.webview.postMessage({ type: 'source:flash', paths });
    } catch { /* panel gone */ }
  }

  /** Push fresh state to the webview (called on every UI refresh). */
  push(state: ViewState): void {
    this.pendingState = state;
    if (!this.view) return;
    try {
      void this.view.webview.postMessage({ type: 'state', state: serializeState(state) });
    } catch (e) {
      log.warn('dashboard state post failed', e);
    }
  }

  private async onMessage(msg: any): Promise<void> {
    try {
      if (msg?.type === 'ready') {
        this.push(this.getState());
        this.postUiState();
        return;
      }
      if (msg?.type === 'ui-state') {
        this.onUiState(msg);
        return;
      }
      if (msg?.type === 'action') {
        const id = String(msg.id ?? '');
        if (id === 'fix-issue') {
          const cmd = String(msg.cmd ?? '');
          if (cmd) await vscode.commands.executeCommand(cmd);
          return;
        }
        await this.runAction(id);
        return;
      }
      if (msg?.type === 'source:list') {
        await this.listSourceDir(String(msg.path ?? ''));
        return;
      }
      if (msg?.type === 'source:open') {
        const p = String(msg.path ?? '');
        if (p) {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(p));
          await vscode.window.showTextDocument(doc, { preview: true });
        }
        return;
      }
      if (msg?.type === 'source:action') {
        await this.sourceAction(String(msg.action ?? ''), String(msg.path ?? ''), String(msg.kind ?? ''));
        return;
      }
    } catch (e) {
      log.error('dashboard message failed', e);
    }
  }

  /** Source tree context-menu actions (dispatched from the in-webview menu). */
  private async sourceAction(action: string, path: string, kind: string): Promise<void> {
    const uri = vscode.Uri.file(path);
    const isDir = kind === 'dir';
    const refresh = () => this.view?.webview.postMessage({ type: 'source:refresh' });
    const validName = (v: string) => (!v.trim() ? 'Name required' : /[\\/]/.test(v) ? 'No path separators' : undefined);

    switch (action) {
      case 'add-class':
        if (!isDir) return;
        await vscode.commands.executeCommand('uconnect.addClass', path);
        return;
      case 'open': {
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, { preview: true });
        return;
      }
      case 'open-side': {
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
        return;
      }
      case 'reveal':
        await vscode.commands.executeCommand('revealFileInOS', uri);
        return;
      case 'refresh':
        refresh();
        return;
      case 'copy-path':
        await vscode.env.clipboard.writeText(path);
        return;
      case 'copy-relative-path': {
        const projectDir = this.getState().snapshot?.project?.projectDir ?? null;
        const root = sourceRoot(projectDir);
        if (!root) {
          vscode.window.showWarningMessage('UConnect: no project resolved.');
          return;
        }
        const rel = nodePath.relative(root, path).split(nodePath.sep).join('/');
        await vscode.env.clipboard.writeText(rel);
        return;
      }
      case 'new-file':
      case 'new-folder': {
        if (!isDir) return;
        const isFile = action === 'new-file';
        const name = await vscode.window.showInputBox({
          prompt: isFile ? 'File name' : 'Folder name',
          placeHolder: isFile ? 'MyClass.h' : 'SubFolder',
          validateInput: validName,
        });
        if (!name) return;
        const target = vscode.Uri.joinPath(uri, name.trim());
        if (isFile) await vscode.workspace.fs.writeFile(target, new Uint8Array(0));
        else await vscode.workspace.fs.createDirectory(target);
        if (isFile) {
          const doc = await vscode.workspace.openTextDocument(target);
          await vscode.window.showTextDocument(doc, { preview: false });
        }
        refresh();
        return;
      }
      case 'rename': {
        const base = path.split(/[\\/]/).pop() ?? '';
        const name = await vscode.window.showInputBox({
          prompt: 'New name', value: base, validateInput: validName,
        });
        if (!name || name.trim() === base) return;
        const target = vscode.Uri.joinPath(vscode.Uri.file(path.split(/[\\/]/).slice(0, -1).join('/')), name.trim());
        await vscode.workspace.fs.rename(uri, target);
        refresh();
        return;
      }
      case 'delete': {
        const yes = await vscode.window.showWarningMessage(
          `Delete '${path.split(/[\\/]/).pop()}'?`, { modal: true }, 'Move to Trash');
        if (yes !== 'Move to Trash') return;
        await vscode.workspace.fs.delete(uri, { recursive: true, useTrash: true });
        refresh();
        return;
      }
    }
  }

  private async runAction(id: string): Promise<void> {
    switch (id) {
      case 'refresh':
        await vscode.commands.executeCommand('uconnect.refreshEnvironment');
        return;
      case 'build-editor':
        await vscode.commands.executeCommand('uconnect.buildEditor');
        return;
      case 'build-game':
        await vscode.commands.executeCommand('uconnect.buildGame');
        return;
      case 'build-launch':
        await vscode.commands.executeCommand('uconnect.buildAndLaunchEditor');
        return;
      case 'launch-editor':
        await vscode.commands.executeCommand('uconnect.launchEditor');
        return;
      case 'regen-uht':
        await vscode.commands.executeCommand('uconnect.regenerateGeneratedHeaders');
        return;
      case 'engine-index-build':
        await vscode.commands.executeCommand('uconnect.buildEngineIndex');
        return;
      case 'engine-index-pause':
        await vscode.commands.executeCommand('uconnect.pauseEngineIndex');
        return;
      case 'engine-index-resume':
        await vscode.commands.executeCommand('uconnect.resumeEngineIndex');
        return;
      case 'engine-index-stop':
        await vscode.commands.executeCommand('uconnect.stopEngineIndex');
        return;
      case 'rebuild-game-index':
        await vscode.commands.executeCommand('uconnect.rebuildGameIndex');
        return;
      case 'open-setup':
        await vscode.commands.executeCommand('uconnect.openSetup');
        return;
      case 'open-logs':
        await vscode.commands.executeCommand('uconnect.openLogs');
        return;
      case 'open-settings':
        await vscode.commands.executeCommand('uconnect.openExtensionSettings');
        return;
      case 'uclangd-update':
        await vscode.commands.executeCommand('uconnect.updateUclangd');
        return;
      case 'uclangd-update-dismiss':
        await vscode.commands.executeCommand('uconnect.dismissUclangdUpdate');
        return;
    }
    log.warn(`unknown dashboard action: ${id}`);
  }

  private async listSourceDir(dirPath: string): Promise<void> {
    const projectDir = this.getState().snapshot?.project?.projectDir ?? null;
    const listing = listSourceEntries(dirPath, projectDir);
    if (!('entries' in listing)) {
      this.postSource(dirPath, { error: listing.error });
      return;
    }
    this.postSource(dirPath, { entries: listing.entries, error: listing.error, root: listing.root });
  }

  private onUiState(msg: any): void {
    const h = msg?.h;
    if (h && typeof h === 'object') {
      for (const k of ['status', 'source', 'tools'] as const) {
        const v = Number(h[k]);
        if (Number.isFinite(v) && v > 0) this.uiH[k] = Math.round(v);
        else delete this.uiH[k];
      }
    }
    if (Array.isArray(msg?.openDirs)) {
      this.openDirs = new Set(msg.openDirs.filter((d: unknown) => typeof d === 'string'));
    }
    void this.storage?.update('uconnect.ui.heights', this.uiH);
    void this.storage?.update('uconnect.ui.openDirs', [...this.openDirs]);
  }

  private postUiState(): void {
    if (!this.view) return;
    try {
      void this.view.webview.postMessage({ type: 'ui-state', h: this.uiH, openDirs: [...this.openDirs] });
    } catch { /* view gone */ }
  }

  private postSource(dirPath: string, payload: object): void {
    if (!this.view) return;
    try {
      void this.view.webview.postMessage({ type: 'source', dir: dirPath, ...payload });
    } catch { /* view gone */ }
  }

  // ------------------------------------------------------------------
  // HTML shell — all dynamic rendering happens client-side.
  // ------------------------------------------------------------------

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
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-sideBar-background, var(--vscode-editor-background)); overflow-x: hidden; }
  .uc { padding: 4px 10px 20px; }

  .uc-section { margin-bottom: 6px; }
  /* Section titles — plain text flush left, hairline rule after */
  .uc-section-title { font-size: 11px; font-weight: 600; color: var(--vscode-foreground); padding: 2px 2px 5px; display: flex; align-items: center; gap: 6px; }
  .uc-section:first-child .uc-section-title { padding-top: 0; }
  .uc-section-title::after { content: ''; flex: 1; height: 1px; background: var(--vscode-panel-border, rgba(128,128,128,.25)); }
  .uc-section-title .uc-title-text { cursor: default; }

  /* Status rows */
  .uc-rows { display: flex; flex-direction: column; gap: 1px; }
  .uc-row { display: flex; align-items: baseline; gap: 7px; padding: 3px 5px; border-radius: 4px; font-size: 11.5px; }
  .uc-row:hover { background: var(--vscode-list-hoverBackground); }
  .uc-row .uc-dot { align-self: center; }
  .uc-row-label { color: var(--vscode-descriptionForeground); flex: none; min-width: 86px; }
  .uc-row-val { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .uc-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: #888; display: inline-block; }
  .uc-dot.ok { background: #4ec9b0; } .uc-dot.warn { background: #d7ba7d; } .uc-dot.err { background: #f48771; } .uc-dot.busy { background: #3794ff; animation: uc-pulse 1s infinite alternate; }
  @keyframes uc-pulse { from { opacity: .4; } to { opacity: 1; } }

  /* Resizable sections — thin divider line under each category title acts
     as the drag handle (ns-resize cursor, highlights on hover/drag) */
  .uc-body { overflow-y: auto; overflow-x: hidden; scrollbar-width: thin; scrollbar-color: transparent transparent; transition: scrollbar-color .2s ease; }
  .uc-body:hover { scrollbar-color: var(--vscode-scrollbarSlider-background, rgba(128,128,128,.4)) transparent; }
  .uc-body::-webkit-scrollbar { width: 8px; }
  .uc-body::-webkit-scrollbar-track { background: transparent; }
  .uc-body::-webkit-scrollbar-thumb { background: transparent; border-radius: 4px; transition: background .2s ease; }
  .uc-body:hover::-webkit-scrollbar-thumb { background: var(--vscode-scrollbarSlider-background, rgba(128,128,128,.4)); }
  .uc-body::-webkit-scrollbar-thumb:hover { background: var(--vscode-scrollbarSlider-hoverBackground, rgba(128,128,128,.65)); }
  .uc-grip { height: 6px; cursor: ns-resize; position: relative; display: flex; align-items: center; margin-top: -2px; }
  .uc-grip::after { content: ''; height: 1px; width: 100%; background: var(--vscode-panel-border, rgba(128,128,128,.3)); opacity: .5; transition: opacity .12s, background .12s; }
  .uc-grip:hover::after, .uc-grip.drag::after { opacity: 1; background: var(--vscode-focusBorder, #007fd4); }

  /* Source tree — hierarchy guide lines + left-side arrows */
  .uc-tree { font-size: 12px; }
  .uc-children { margin-left: 4px; padding-left: 2px; border-left: 1px solid var(--vscode-tree-indentGuidesStroke, rgba(128,128,128,.28)); }
  .uc-node { display: flex; align-items: center; gap: 2px; padding: 1.5px 0; border-radius: 4px; cursor: pointer; white-space: nowrap; }
  .uc-node:hover { background: var(--vscode-list-hoverBackground); }
  .uc-node .codicon { flex: none; }
  .uc-node.dir > .uc-node-label { font-weight: 500; }
  .uc-node .uc-node-label { overflow: hidden; text-overflow: ellipsis; }
  .uc-arrow-slot { width: 9px; flex: none; display: inline-flex; justify-content: center; }
  .uc-arrow { width: 0; height: 0; border-top: 4px solid transparent; border-bottom: 4px solid transparent; border-left: 5px solid var(--vscode-foreground); opacity: .3; transition: transform .12s ease, opacity .12s ease; }
  .uc-node.dir.open .uc-arrow { transform: rotate(90deg); opacity: .55; }
  /* The element whose context menu is open stays highlighted until it closes */
  .uc-node.ctx-active { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  /* Newly created files flash so they're easy to spot after a tree refresh */
  .uc-node.uc-flash { animation: uc-flash 3.2s ease-out 2; }
  @keyframes uc-flash {
    0%, 100% { background: transparent; }
    30% { background: var(--vscode-editorWidget-border, #3794ff); box-shadow: inset 2px 0 0 var(--vscode-textLink-foreground, #3794ff); }
  }
  .uc-loading { font-size: 11px; color: var(--vscode-descriptionForeground); padding: 4px 6px; font-style: italic; }
  .uc-src-empty { font-size: 11.5px; color: var(--vscode-descriptionForeground); padding: 6px 2px; }
  .uc-issue { display: flex; gap: 7px; align-items: flex-start; padding: 4px 6px; border-radius: 5px; font-size: 11.5px; line-height: 1.35; }
  .uc-issue:hover { background: var(--vscode-list-hoverBackground); }
  .uc-issue .codicon { flex: none; margin-top: 1px; }
  .uc-issue.err .codicon { color: #f48771; } .uc-issue.warn .codicon { color: #d7ba7d; }
  .uc-issue .uc-issue-msg { flex: 1; word-break: break-word; }
  .uc-issue .uc-issue-fix { color: var(--vscode-textLink-foreground); cursor: pointer; flex: none; }
  .uc-issue .uc-issue-fix:hover { text-decoration: underline; }

  /* UClangd update banner — single dismissible notification at the top */
  .uc-update { display: flex; align-items: center; gap: 7px; padding: 6px 8px; margin-bottom: 8px; border-radius: 6px; font-size: 11.5px;
    background: color-mix(in srgb, var(--vscode-charts-blue, #3794ff) 13%, transparent);
    border: 1px solid color-mix(in srgb, var(--vscode-charts-blue, #3794ff) 38%, transparent); }
  .uc-update .uc-update-text { flex: 1; min-width: 0; }
  .uc-update code { font-size: 10.5px; }
  .uc-update .uc-btn { padding: 3px 8px; font-size: 11px; flex: none; }
  .uc-update-x { flex: none; background: none; border: none; color: var(--vscode-descriptionForeground); cursor: pointer; padding: 2px 5px; border-radius: 4px; font-size: 13px; line-height: 1; display: inline-flex; }
  .uc-update-x:hover { background: var(--vscode-list-hoverBackground); color: var(--vscode-foreground); }

  .uc-tool-group { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .5px; color: var(--vscode-descriptionForeground); margin: 8px 0 4px; padding-left: 5px; }
  .uc-tools { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .uc-btn { display: flex; align-items: center; gap: 6px; background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.14)); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); border: none; border-radius: 5px; padding: 6px 9px; font-size: 11.5px; cursor: pointer; text-align: left; }
  .uc-btn:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.24)); }
  .uc-btn.danger { color: #f48771; }
  .uc-btn:disabled { opacity: .55; cursor: default; }
  .uc-btn .codicon { flex: none; }
  .uc-btn.uc-btn-ring { box-shadow: inset 0 0 0 1px var(--vscode-focusBorder, #007fd4); }
  .uc-attention { animation: uc-pulse 1.4s ease-in-out infinite; }
  @keyframes uc-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
  .uc-spin { animation: uc-rot .9s linear infinite; display: inline-block; }
  @keyframes uc-rot { to { transform: rotate(360deg); } }
  .uc-ctx { position: fixed; z-index: 9999; min-width: 210px; max-width: 340px; background: var(--vscode-menu-background, var(--vscode-editor-background)); color: var(--vscode-menu-foreground, var(--vscode-foreground)); border: 1px solid var(--vscode-menu-border, rgba(128,128,128,.4)); border-radius: 6px; box-shadow: 0 4px 14px rgba(0,0,0,.35); padding: 4px; font-size: 12px; }
  .uc-ctx-item { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; background: none; border: none; color: inherit; padding: 5px 10px; border-radius: 4px; cursor: pointer; font-family: inherit; font-size: 12px; }
  .uc-ctx-item:hover { background: var(--vscode-menu-selectionBackground, var(--vscode-list-hoverBackground)); color: var(--vscode-menu-selectionForeground, var(--vscode-foreground)); }
  .uc-ctx-item .uc-ctx-desc { margin-left: auto; color: var(--vscode-descriptionForeground); font-size: 10.5px; padding-left: 14px; }
  .uc-ctx-sep { height: 1px; background: var(--vscode-menu-separatorBackground, rgba(128,128,128,.3)); margin: 4px 6px; }
</style>
</head>
<body>
<div class="uc" id="uc-app">
  <div class="uc-src-empty">Loading…</div>
</div>
<script nonce="${nonce}">
${CLIENT_JS}
</script>
</body>
</html>`;
  }
}

// Client-side renderer — runs inside the webview. Kept as a plain string so
// the surrounding HTML template stays readable; uses only DOM APIs.
const CLIENT_JS = String.raw`
const vscode = acquireVsCodeApi();
const app = document.getElementById('uc-app');
let state = null;
const srcCache = new Map();   // dir path -> {entries, error, loading, open}
let srcRoot = null;

// Section heights + expanded Source dirs — persisted extension-host-side
// (seeded via the 'ui-state' message; survives webview disposal when the
// sidebar switches to another view).
const secH = { status: 0, source: 0, tools: 0 };
const openDirs = new Set();
// Paths that should render with the "newly created" flash animation.
const flashSet = new Set();
function saveUi() {
  try { vscode.postMessage({ type: 'ui-state', h: secH, openDirs: [...openDirs] }); } catch (_) {}
}

const icon = (name) => '<span class="codicon codicon-' + name + '"></span>';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function dot(status) { return '<span class="uc-dot ' + status + '"></span>'; }

// Optimistic busy tracking: a clicked action shows its spinner instantly;
// the next 'state' push clears this and the server-side actionBusy/isBuilding
// flags take over until the command actually finishes.
const pendingActions = new Set();
function actionBusy(id) {
  if (pendingActions.has(id)) return true;
  const busy = (state && state.actionBusy) || [];
  if (busy.includes(id)) return true;
  if (state && state.isBuilding && (id === 'build-editor' || id === 'build-game' || id === 'build-launch')) return true;
  return false;
}
function btn(id, iconName, labelHtml, title) {
  const b = actionBusy(id);
  return '<button class="uc-btn" data-action="' + id + '"' + (b ? ' disabled' : '') +
    (title ? ' title="' + esc(title) + '"' : '') + '>' +
    '<span class="codicon codicon-' + (b ? 'sync uc-spin' : iconName) + '"></span> ' +
    labelHtml + (b ? '…' : '') + '</button>';
}

// One status list row: dot + label + short value; full detail in title tooltip.
function row(label, status, value, tooltip) {
  return '<div class="uc-row" title="' + esc(tooltip) + '">' +
    dot(status) +
    '<span class="uc-row-label">' + esc(label) + '</span>' +
    '<span class="uc-row-val">' + value + '</span>' +
  '</div>';
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});
}

function render() {
  if (!state) return;
  const s = state;
  const snap = s.snapshot;
  let html = '';

  // ── UClangd update banner ───────────────────────────────────────
  // Single notification — extension-side state is null unless an update
  // exists and this commit hasn't been dismissed.
  if (s.uclangdUpdate) {
    const u = s.uclangdUpdate;
    html += '<div class="uc-update">' +
      icon('bell') +
      '<span class="uc-update-text">UClangd update available' +
        (u.remoteCommit ? ' — <code>' + esc(u.remoteCommit.slice(0, 8)) + '</code>' : '') +
        (u.remoteAt ? ' · ' + esc(u.remoteAt.slice(0, 10)) : '') + '</span>' +
      btn('uclangd-update', 'cloud-download', 'Update &amp; Install', 'Download and install the latest UClangd prebuilt, then restart clangd') +
      '<button class="uc-update-x" data-action="uclangd-update-dismiss" title="Dismiss">×</button>' +
    '</div>';
  }

  // ── Status ──────────────────────────────────────────────────────
  html += '<div class="uc-section"><div class="uc-section-title"><span class="uc-title-text">Status</span></div>' +
    '<div class="uc-body" id="uc-body-status">';

  html += '<div class="uc-rows">';

  // Project + engine — top row of the status list
  if (snap && snap.project) {
    const projVal = esc(snap.project.name) + ' · UE ' + esc(snap.engine ? snap.engine.version : '?');
    const projTip = 'project: ' + snap.project.projectDir +
      (snap.engine ? '\nengine: ' + snap.engine.rootPath : '');
    html += row('Project', 'ok', projVal, projTip);
  } else {
    html += row('Project', 'warn', 'no project detected', 'Open a folder containing a .uproject file.');
  }

  // UClangd
  const cd = snap && snap.clangd;
  if (cd) {
    const isUc = cd.kind === 'uclangd';
    const status = s.clangdState === 'running' ? 'ok' : s.clangdState === 'error' ? 'err' : 'busy';
    const val = esc(s.clangdState) + ' · ' + esc(cd.version) + (isUc ? '' : ' (not UClangd)');
    const feats = s.uclangdInfo && s.uclangdInfo.features ? s.uclangdInfo.features : [];
    const tip = [
      'path: ' + cd.path,
      'version: ' + cd.version,
      'kind: ' + (isUc ? 'uclangd' : 'clangd (stock — UE features unavailable)'),
      'state: ' + s.clangdState + (s.clangdError ? ' — ' + s.clangdError : ''),
      feats.length ? 'features: ' + feats.join(', ') : 'features: none reported',
    ].join('\n');
    html += row('UClangd', status, val, tip);
  } else {
    html += row('UClangd', 'err', 'not found', 'No UClangd binary — run UConnect: Open Setup to build or locate one.');
  }

  // Compile DB
  const cdb = snap && snap.compDb;
  html += row('Compile DB', cdb ? 'ok' : 'warn',
    cdb ? esc(cdb.entryCount) + ' TUs' : 'missing',
    cdb ? 'source: ' + cdb.source + '\npath: ' + cdb.path + '\ndirectory: ' + cdb.directory + (cdb.managed ? '\nmanaged: yes' : '') : 'No compilation database — generate via UBT / UConnect Setup.');

  // Game index — clangd's live workDone progress (percentage + message)
  // is merged in so indexing shows real progress, not just a shard count.
  const idx = s.index;
  const cp = s.clangdProgress;
  const cpActive = cp && (cp.title || '').toLowerCase().includes('index');
  const cpEta = cp && cp.etaMs !== undefined && cp.etaMs > 0 && cp.etaMs < 3600000
    ? ' ~' + Math.max(1, Math.ceil(cp.etaMs / 1000)) + 's' : '';
  const idxVal = idx
    ? (cpActive && cp.percentage !== undefined
        ? 'indexing ' + Math.round(cp.percentage) + '%' + cpEta
        : idx.indexing ? 'indexing… ' + idx.fileCount : idx.fileCount + ' shards')
    : '—';
  const idxTip = [
    'clangd background index shards',
    idx ? 'files: ' + idx.fileCount + '\nindexing: ' + idx.indexing + (idx.lastGrowthAt ? '\nlast growth: ' + fmtTime(idx.lastGrowthAt) : '') : 'no data',
    cpActive ? 'clangd: ' + (cp.title || '') + (cp.message ? ' — ' + cp.message : '') + (cp.percentage !== undefined ? ' (' + Math.round(cp.percentage) + '%)' : '') : '',
  ].filter(Boolean).join('\n');
  html += row('Game Index', idx && idx.indexing ? 'busy' : (idx && idx.fileCount > 0 ? 'ok' : 'warn'), idxVal, idxTip);

  // Engine static index + build progress in a single row
  const ei = snap && snap.engineIndex;
  const eib = s.engineIndexBuilding;
  const eiSize = ei && ei.sizeBytes > 0 ? ' · ' + Math.round(ei.sizeBytes / 1048576) + ' MB' : '';
  let eiSev, eiVal, eiTip;
  if (eib) {
    const pct = eib.total > 0 ? ' · ' + Math.round(100 * eib.done / eib.total) + '%' : '';
    eiSev = eib.paused ? 'warn' : 'busy';
    eiVal = (eib.phase === 'merging' ? 'merging · ' : '') + (eib.paused ? 'paused · ' : '') +
      esc(eib.done) + (eib.total ? '/' + esc(eib.total) : '') + pct;
    eiTip = 'Resumable chunked clangd-indexer build — survives VS Code restarts and PC reboots.\n' +
      'state: ' + (eib.paused ? 'paused' : 'building') +
      (eib.totalChunks ? '\nchunk: ' + Math.min((eib.doneChunks ?? 0) + 1, eib.totalChunks) + '/' + eib.totalChunks +
        (eib.chunkTotal ? ' (' + (eib.chunkDone ?? 0) + '/' + eib.chunkTotal + ' headers)' : '') +
        (eib.currentChunk ? ' — ' + eib.currentChunk : '') : '') +
      (ei ? '\ninstalled index: ' + ei.state + eiSize : '\nno finished index yet') +
      '\nControls below.';
  } else {
    eiSev = ei ? (ei.state === 'ready' ? 'ok' : ei.state === 'stale' ? 'warn' : 'info') : 'info';
    eiVal = ei ? esc(ei.state) + eiSize : 'not built';
    eiTip = ei
      ? 'state: ' + ei.state + eiSize + '\npath: ' + ei.idxPath + (ei.builtAt ? '\nbuilt: ' + fmtTime(ei.builtAt) : '') + (ei.headerCount ? '\nheaders: ' + ei.headerCount : '')
      : 'Shared engine static index — build via the button below.';
  }
  html += row('Engine Index', eiSev, eiVal, eiTip);

  // Generated headers / UHT
  const gh = s.generatedHeaders;
  let ghVal, ghTip;
  if (gh) {
    ghVal = gh.uhtRunning
      ? 'UHT running… ' + Math.max(1, Math.ceil(gh.uhtElapsedMs / 1000)) + 's'
      : esc(gh.staleCount) + ' stale · ' + esc(gh.trackedCount) + ' tracked';
    const parts = [
      'UnrealHeaderTool staleness tracking',
      'stale/missing: ' + gh.staleCount,
      'tracked headers: ' + gh.trackedCount,
      'uht running: ' + gh.uhtRunning + (gh.uhtElapsedMs ? ' (' + Math.ceil(gh.uhtElapsedMs / 1000) + 's)' : ''),
      gh.uhtEtaMs ? 'eta: ~' + Math.ceil(gh.uhtEtaMs / 1000) + 's' : '',
      gh.nextAnalyzeInMs !== null ? 'next analyze in ' + Math.ceil(gh.nextAnalyzeInMs / 1000) + 's' : '',
      gh.restartInMs !== null ? 'clangd restart in ' + Math.ceil(gh.restartInMs / 1000) + 's' : '',
      'last run: ' + (gh.lastRunAt ? fmtTime(gh.lastRunAt) + (gh.lastRunOk === false ? ' (FAILED)' : gh.lastRunOk ? ' (ok)' : '') : 'never'),
    ];
    ghTip = parts.filter(Boolean).join('\n');
    html += row('Header Info', gh.staleCount > 0 ? 'warn' : 'ok', ghVal, ghTip);
  } else {
    html += row('Header Info', 'warn', '—', 'UHT status unavailable (no project).');
  }

  // Build
  html += row('Build', s.isBuilding ? 'busy' : 'ok',
    esc(s.isBuilding ? 'building…' : (s.lastBuildResult || 'idle')),
    'UnrealBuildTool\n' + (s.lastBuildResult ? 'last: ' + s.lastBuildResult : 'no builds yet'));

  html += '</div>'; // .uc-rows

  // Issues
  const issues = snap && snap.issues ? snap.issues : [];
  if (issues.length) {
    html += '<div style="margin-top:8px">';
    for (const is of issues.slice(0, 8)) {
      const sev = is.severity === 'error' ? 'err' : 'warn';
      const fix = is.actionCommand ? '<span class="uc-issue-fix" data-action="fix-issue" data-cmd="' + esc(is.actionCommand) + '">Fix →</span>' : '';
      html += '<div class="uc-issue ' + sev + '">' + icon(sev === 'err' ? 'error' : 'warning') +
        '<span class="uc-issue-msg">' + esc(is.message) + '</span>' + fix + '</div>';
    }
    if (issues.length > 8) html += '<div class="uc-src-empty">… ' + (issues.length - 8) + ' more issues</div>';
    html += '</div>';
  }
  html += '</div><div class="uc-grip" data-for="status" title="Drag to resize"></div></div>'; // .uc-body + .uc-section

  // ── Source ──────────────────────────────────────────────────────
  srcRoot = snap && snap.project ? snap.project.projectDir + '/Source' : null;
  html += '<div class="uc-section"><div class="uc-section-title">' +
    '<span class="uc-title-text" title="' + esc(srcRoot || 'no project') + '">Source</span></div>' +
    '<div class="uc-body" id="uc-body-source">';
  if (!srcRoot) {
    html += '<div class="uc-src-empty">No project Source directory.</div>';
  } else {
    html += '<div class="uc-tree" id="uc-tree"></div>';
  }
  html += '</div><div class="uc-grip" data-for="source" title="Drag to resize"></div></div>';

  // ── Tools ───────────────────────────────────────────────────────
  // No UClangd backend → pulse the section title + Setup button so the
  // missing piece is impossible to miss.
  const noUclangd = !(snap && snap.clangd && snap.clangd.kind === 'uclangd');
  const attn = noUclangd ? ' uc-attention' : '';
  html += '<div class="uc-section"><div class="uc-section-title"><span class="uc-title-text' + attn + '">Tools</span></div>' +
    '<div class="uc-body" id="uc-body-tools">';
  const buildCfg = (state && state.buildConfiguration) || 'Development';
  const buildTip = (what) => 'UBT ' + what + ' — configuration: ' + buildCfg + ' (change via the build-options dropdown)';
  html += '<div class="uc-tool-group">Build · ' + esc(buildCfg) + '</div><div class="uc-tools">';
  html += btn('build-launch', 'play', 'Build &amp; Launch', buildTip('editor target') + ' — then launches UnrealEditor');
  html += btn('build-editor', 'tools', 'Build Editor', buildTip('editor target'));
  html += btn('build-game', 'package', 'Build Game', buildTip('game target'));
  html += btn('launch-editor', 'run', 'Launch Editor', 'Launch UnrealEditor without building — runs the ' + esc(buildCfg) + ' binaries if present');
  html += '</div>';
  html += '<div class="uc-tool-group">Indexing &amp; Generated Code</div><div class="uc-tools">';
  if (eib) {
    // Pause/resume/rebuild need the clangd-indexer binary — without UClangd
    // (or any indexer) the on-disk build state is resumable-looking but the
    // controls can't do anything, so render them disabled with an explanation.
    if (s.engineIndexerAvailable) {
      html += '<button class="uc-btn uc-btn-ring" data-action="' + (eib.paused ? 'engine-index-resume' : 'engine-index-pause') + '">' +
        icon(eib.paused ? 'debug-continue' : 'debug-pause') + (eib.paused ? 'Resume Engine Index' : 'Pause Engine Index') + '</button>';
      html += '<button class="uc-btn uc-btn-ring danger" data-action="engine-index-stop" title="Stop all clangd-indexer processes — committed chunks are kept for resume. To rebuild from scratch, run command: UConnect: Build Engine Index">' + icon('debug-stop') + 'Stop Engine Index</button>';
    } else {
      const noIdxTip = 'Requires clangd-indexer — install UClangd via Setup first';
      html += '<button class="uc-btn uc-btn-ring" disabled title="' + esc(noIdxTip) + '">' +
        icon(eib.paused ? 'debug-continue' : 'debug-pause') + (eib.paused ? 'Resume Engine Index' : 'Pause Engine Index') + '</button>';
      html += '<button class="uc-btn uc-btn-ring danger" disabled title="' + esc(noIdxTip) + '">' + icon('debug-stop') + 'Stop Engine Index</button>';
    }
  } else {
    html += '<button class="uc-btn" data-action="engine-index-build">' + icon('database') + (ei && ei.state === 'ready' ? 'Rebuild Engine Index' : 'Build Engine Index') + '</button>';
  }
  html += btn('rebuild-game-index', 'refresh', 'Rebuild Game Index');
  html += btn('regen-uht', 'sync', 'Regenerate UHT');
  html += '</div>';
  html += '<div class="uc-tool-group">General</div><div class="uc-tools">';
  html += '<button class="uc-btn" data-action="refresh">' + icon('refresh') + 'Refresh</button>';
  html += '<button class="uc-btn' + (noUclangd ? ' uc-btn-ring uc-attention' : '') + '" data-action="open-setup" title="' + (noUclangd ? 'UClangd not found — open Setup to install it' : 'Open UConnect Setup') + '">' + icon('gear') + 'Setup</button>';
  html += '<button class="uc-btn" data-action="open-logs">' + icon('output') + 'Logs</button>';
  html += '<button class="uc-btn" data-action="open-settings">' + icon('settings-gear') + 'Settings</button>';
  html += '</div></div>'; // last .uc-tools + .uc-body
  html += '<div class="uc-grip" data-for="tools" title="Drag to resize"></div></div>'; // .uc-section

  app.innerHTML = html;
  applySectionHeights();
  renderSourceTree();
}

// Restore persisted pixel heights on the resizable section bodies.
function applySectionHeights() {
  for (const key of ['status', 'source', 'tools']) {
    const body = document.getElementById('uc-body-' + key);
    if (body && secH[key] > 0) body.style.height = secH[key] + 'px';
  }
}

// ── Source tree ────────────────────────────────────────────────────

function fileIcon(name) {
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  if (['h','hh','hpp','hxx','inl','cpp','cc','cxx','c','mm','m'].includes(ext)) return 'symbol-misc';
  if (['cs'].includes(ext)) return 'symbol-class';
  if (name.endsWith('.Build.cs') || name.endsWith('.Target.cs')) return 'file-code';
  if (['uplugin','uproject'].includes(ext)) return 'file-code';
  if (['json'].includes(ext)) return 'json';
  if (['png','jpg','jpeg','svg','tga','exr','hdr','psd'].includes(ext)) return 'file-media';
  if (['fbx','obj','blend'].includes(ext)) return 'file-media';
  if (['wav','ogg','mp3'].includes(ext)) return 'file-media';
  if (['ini','cfg'].includes(ext)) return 'gear';
  if (['uasset','umap'].includes(ext)) return 'database';
  return 'file';
}

function nodeHtml(entry) {
  const isDir = entry.kind === 'dir';
  const cache = srcCache.get(entry.path);
  const loaded = cache && !cache.loading && cache.entries;
  // Open state: explicit cache flag first (set on user toggle), persisted
  // set as fallback. requestSource-created caches have no open field, so
  // restored dirs must fall back to openDirs or they'd collapse on load.
  const open = cache && cache.open !== undefined ? !!cache.open : openDirs.has(entry.path);
  // Left-side arrow: ▸ collapsed → ▾ expanded (CSS triangle rotates).
  // Files get an empty slot of the same width so labels stay aligned.
  const arrow = isDir
    ? '<span class="uc-arrow-slot"><span class="uc-arrow"></span></span>'
    : '<span class="uc-arrow-slot"></span>';
  let html = '<div class="uc-node ' + (isDir ? 'dir' : 'file') + (open ? ' open' : '') + (flashSet.has(entry.path) ? ' uc-flash' : '') + (entry.path === ctxActivePath ? ' ctx-active' : '') + '" data-path="' + esc(entry.path) + '" data-kind="' + entry.kind + '">' +
    arrow +
    icon(isDir ? 'folder' : fileIcon(entry.name)) +
    '<span class="uc-node-label">' + esc(entry.name) + '</span></div>';
  if (isDir && open) {
    html += '<div class="uc-children">';
    if (!loaded) {
      html += '<div class="uc-loading">' + (cache && cache.error ? esc(cache.error) : 'Loading…') + '</div>';
    } else if (!cache.entries.length) {
      html += '<div class="uc-loading">(empty)</div>';
    } else {
      for (const child of cache.entries) html += nodeHtml(child);
    }
    html += '</div>';
  }
  return html;
}

function renderSourceTree() {
  const tree = document.getElementById('uc-tree');
  if (!tree || !srcRoot) return;
  const cache = srcCache.get(srcRoot);
  let html = '';
  if (!cache || cache.loading) {
    html = '<div class="uc-loading">Loading ' + esc(srcRoot) + '…</div>';
    if (!cache) requestSource(srcRoot);
  } else if (cache.error) {
    html = '<div class="uc-src-empty">' + esc(cache.error) + '</div>';
  } else if (!cache.entries || !cache.entries.length) {
    html = '<div class="uc-src-empty">Source directory is empty.</div>';
  } else {
    // Render root's children directly (root itself isn't a clickable node).
    for (const child of cache.entries) html += nodeHtml(child);
  }
  tree.innerHTML = html;
  // Auto-request children for dirs restored as open but not yet loaded.
  tree.querySelectorAll('.uc-node.dir.open').forEach((n) => {
    const p = n.dataset.path;
    const c = srcCache.get(p);
    if (p && (!c || (!c.entries && !c.loading && !c.error))) requestSource(p);
  });
}

function requestSource(dir) {
  if (!srcRoot) return;
  const cache = srcCache.get(dir) || {};
  cache.loading = true;
  srcCache.set(dir, cache);
  vscode.postMessage({ type: 'source:list', path: dir });
}

// ── Messaging ──────────────────────────────────────────────────────

document.addEventListener('click', (ev) => {
  const btnEl = ev.target.closest('[data-action]');
  if (btnEl && !btnEl.disabled) {
    const id = btnEl.dataset.action;
    pendingActions.add(id);
    setTimeout(() => pendingActions.delete(id), 30000); // safety net
    if (id === 'fix-issue') {
      vscode.postMessage({ type: 'action', id, cmd: btnEl.dataset.cmd });
    } else {
      vscode.postMessage({ type: 'action', id });
    }
    render();
    return;
  }
  const node = ev.target.closest('.uc-node');
  if (!node) return;
  const path = node.dataset.path;
  const kind = node.dataset.kind;
  if (kind === 'file') {
    if (path) vscode.postMessage({ type: 'source:open', path });
    return;
  }
  // Directory: toggle + lazy-load children on first expand. Restored dirs
  // may have no explicit cache.open — fall back to the persisted set so the
  // first click collapses instead of re-expanding.
  const cache = srcCache.get(path) || {};
  const wasOpen = cache.open !== undefined ? !!cache.open : openDirs.has(path);
  cache.open = !wasOpen;
  srcCache.set(path, cache);
  if (cache.open) openDirs.add(path); else openDirs.delete(path);
  saveUi();
  if (cache.open && !cache.entries && !cache.loading && !cache.error) requestSource(path);
  renderSourceTree();
});

// ── Source tree context menu (in-webview, anchored at the cursor) ──

let ctxMenuEl = null;
let ctxActiveNode = null;
let ctxActivePath = null;
function closeCtxMenu() {
  if (ctxMenuEl) { ctxMenuEl.remove(); ctxMenuEl = null; }
  if (ctxActiveNode) { ctxActiveNode.classList.remove('ctx-active'); ctxActiveNode = null; }
  ctxActivePath = null;
}

function ctxItem(label, desc, action, path, kind) {
  const b = document.createElement('button');
  b.className = 'uc-ctx-item';
  b.innerHTML = '<span>' + esc(label) + '</span>' + (desc ? '<span class="uc-ctx-desc">' + esc(desc) + '</span>' : '');
  b.addEventListener('click', () => {
    closeCtxMenu();
    vscode.postMessage({ type: 'source:action', action, path, kind });
  });
  return b;
}

function ctxSep() {
  const d = document.createElement('div');
  d.className = 'uc-ctx-sep';
  return d;
}

function showCtxMenu(x, y, path, kind) {
  closeCtxMenu();
  // Keep the clicked element highlighted for as long as its menu is open.
  // The path (not just the element) is tracked because tree re-renders
  // rebuild the DOM and would drop the class from a detached node.
  const nodeEl = document.querySelector('.uc-node[data-path="' + CSS.escape(path) + '"]');
  if (nodeEl) { nodeEl.classList.add('ctx-active'); ctxActiveNode = nodeEl; }
  ctxActivePath = path;
  const isDir = kind === 'dir';
  const menu = document.createElement('div');
  menu.className = 'uc-ctx';
  if (isDir) {
    menu.appendChild(ctxItem('Add Class…', 'UE class wizard', 'add-class', path, kind));
    menu.appendChild(ctxItem('Refresh', '', 'refresh', path, kind));
    menu.appendChild(ctxSep());
    menu.appendChild(ctxItem('New File…', '', 'new-file', path, kind));
    menu.appendChild(ctxItem('New Folder…', '', 'new-folder', path, kind));
    menu.appendChild(ctxSep());
    menu.appendChild(ctxItem('Reveal in File Explorer', '', 'reveal', path, kind));
    menu.appendChild(ctxItem('Copy Path', '', 'copy-path', path, kind));
    menu.appendChild(ctxItem('Copy Relative Path', '', 'copy-relative-path', path, kind));
    menu.appendChild(ctxSep());
    menu.appendChild(ctxItem('Rename…', '', 'rename', path, kind));
    menu.appendChild(ctxItem('Delete', 'move to trash', 'delete', path, kind));
  } else {
    menu.appendChild(ctxItem('Open', '', 'open', path, kind));
    menu.appendChild(ctxItem('Open to the Side', '', 'open-side', path, kind));
    menu.appendChild(ctxSep());
    menu.appendChild(ctxItem('Reveal in File Explorer', '', 'reveal', path, kind));
    menu.appendChild(ctxItem('Copy Path', '', 'copy-path', path, kind));
    menu.appendChild(ctxItem('Copy Relative Path', '', 'copy-relative-path', path, kind));
    menu.appendChild(ctxSep());
    menu.appendChild(ctxItem('Rename…', '', 'rename', path, kind));
    menu.appendChild(ctxItem('Delete', 'move to trash', 'delete', path, kind));
  }
  document.body.appendChild(menu);
  // Clamp inside the webview viewport.
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
  ctxMenuEl = menu;
}

document.addEventListener('contextmenu', (ev) => {
  const node = ev.target.closest('.uc-node');
  if (!node || !node.dataset.path) return;
  ev.preventDefault();
  showCtxMenu(ev.clientX, ev.clientY, node.dataset.path, node.dataset.kind);
});
document.addEventListener('mousedown', (ev) => {
  if (ctxMenuEl && !ctxMenuEl.contains(ev.target)) closeCtxMenu();
});
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeCtxMenu(); });
window.addEventListener('blur', closeCtxMenu);

// ── Section resize grips ───────────────────────────────────────────

document.addEventListener('mousedown', (ev) => {
  const grip = ev.target.closest('.uc-grip');
  if (!grip) return;
  const key = grip.dataset.for;
  const body = document.getElementById('uc-body-' + key);
  if (!body) return;
  ev.preventDefault();
  grip.classList.add('drag');
  const startY = ev.clientY;
  const startH = body.getBoundingClientRect().height;
  const move = (e) => {
    const h = Math.max(48, Math.min(window.innerHeight * 0.7, startH + (e.clientY - startY)));
    body.style.height = h + 'px';
  };
  const up = () => {
    grip.classList.remove('drag');
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
    secH[key] = Math.round(body.getBoundingClientRect().height);
    saveUi();
  };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
});

window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.type === 'state') {
    state = m.state;
    pendingActions.clear(); // server-side actionBusy/isBuilding now authoritative
    render();
  } else if (m.type === 'source:refresh') {
    // A file op mutated the tree — drop cached listings and re-render.
    srcCache.clear();
    renderSourceTree();
  } else if (m.type === 'source:flash') {
    // Highlight newly created files; entries persist across re-renders
    // until the timeout expires so lazy-loaded parents still show them.
    const paths = Array.isArray(m.paths) ? m.paths : [];
    for (const p of paths) {
      if (typeof p !== 'string') continue;
      flashSet.add(p);
      // Expand ancestor folders up to the Source root so the flash is visible.
      let dir = p.replace(/[\\/][^\\/]+$/, '');
      while (srcRoot && dir.length > srcRoot.length &&
             (dir === srcRoot || dir.startsWith(srcRoot + '/') || dir.startsWith(srcRoot + '\\'))) {
        openDirs.add(dir);
        const c = srcCache.get(dir);
        if (c) c.open = true; else srcCache.set(dir, { open: true });
        dir = dir.replace(/[\\/][^\\/]+$/, '');
      }
    }
    renderSourceTree();
    setTimeout(() => {
      for (const p of paths) flashSet.delete(p);
      renderSourceTree();
    }, 7000);
  } else if (m.type === 'source') {
    const cache = srcCache.get(m.dir) || {};
    cache.loading = false;
    cache.entries = m.entries || [];
    cache.error = m.error || null;
    // Keep the node's current open state; root is always "open".
    if (m.dir === srcRoot) cache.open = true;
    srcCache.set(m.dir, cache);
    renderSourceTree();
  } else if (m.type === 'ui-state') {
    if (m.h && typeof m.h === 'object') {
      for (const k of ['status', 'source', 'tools']) {
        const v = Number(m.h[k]);
        if (Number.isFinite(v) && v > 0) secH[k] = v;
      }
    }
    if (Array.isArray(m.openDirs)) {
      openDirs.clear();
      for (const d of m.openDirs) openDirs.add(d);
    }
    applySectionHeights();
    renderSourceTree();
  }
});

vscode.postMessage({ type: 'ready' });
`;

function serializeState(s: ViewState): object {
  // ViewState is already plain JSON-safe data; strip nothing.
  return s as unknown as object;
}

function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}
