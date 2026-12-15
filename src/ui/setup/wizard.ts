import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ViewState } from '../views';
import { createLogger } from '../../core/logger';
import { getConfig, onConfigChanged } from '../../core/config';
import { getPlatform } from '../../platform/paths';
import { whichOnPath } from '../../tools/portable';
import { buildUclangd } from '../../uclangd/build/runner';
import { resolveBundledCompiler } from '../../unreal/engine';
import { isCheckout } from '../../uclangd/source';

const log = createLogger('setup');

export const SETUP_DONE_KEY = 'uconnect.setupDone';

export interface SetupDeps {
  context: vscode.ExtensionContext;
  getState: () => ViewState;
  refresh: () => Promise<void>;
  /** Restart clangd after a new backend is installed/configured. */
  restartClangd: () => Promise<void>;
}

interface WizardState {
  buildRunning: boolean;
  buildLog: string[];
  notice: string | null;
}

/**
 * First-run setup wizard (Full profile): requirements checklist + clangd
 * backend choice. Server-rendered HTML like the dashboard; the webview only
 * posts action ids and appends build-progress lines.
 */
export class SetupWizard {
  private panel: vscode.WebviewPanel | null = null;
  private buildAbort: AbortController | null = null;
  private state: WizardState = { buildRunning: false, buildLog: [], notice: null };
  private configSub: vscode.Disposable | null = null;

  constructor(private readonly deps: SetupDeps) {}

  static isDone(context: vscode.ExtensionContext): boolean {
    return context.globalState.get<boolean>(SETUP_DONE_KEY) === true;
  }

  async markDone(): Promise<void> {
    await this.deps.context.globalState.update(SETUP_DONE_KEY, true);
  }

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      this.postHtml();
      return;
    }
    this.panel = vscode.window.createWebviewPanel(
      'uconnect.setup',
      'UConnect Setup',
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    this.panel.webview.html = this.html();
    this.panel.onDidDispose(() => {
      this.panel = null;
      this.configSub?.dispose();
      this.configSub = null;
      this.buildAbort?.abort();
    });
    this.panel.webview.onDidReceiveMessage((msg) => void this.onMessage(msg));
    this.configSub = onConfigChanged(() => this.postHtml());
  }

  private async onMessage(msg: any): Promise<void> {
    try {
      if (msg?.type === 'ready') { this.postHtml(); return; }
      if (msg?.type === 'action') await this.handleAction(String(msg.id ?? ''));
    } catch (e) {
      log.error('wizard message failed', e);
      this.state.notice = `Error: ${e instanceof Error ? e.message : e}`;
      this.postHtml();
    }
  }

  private async handleAction(id: string): Promise<void> {
    const cfg = getConfig();
    switch (id) {
      case 'build-uclangd':
        void this.startBuild();
        return;
      case 'cancel-build':
        this.buildAbort?.abort();
        return;
      case 'pick-uclangd-path': {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: true, canSelectFolders: true, canSelectMany: false,
          title: 'Select UClangd executable (or its directory)',
        });
        const p = picked?.[0]?.fsPath;
        if (p) {
          await vscode.workspace.getConfiguration('uconnect').update('uclangdPath', p, vscode.ConfigurationTarget.Global);
          this.state.notice = `uclangdPath set to ${p} — refresh to apply.`;
        }
        this.postHtml();
        return;
      }
      case 'use-basic': {
        await vscode.workspace.getConfiguration('uconnect').update('profile', 'basic', vscode.ConfigurationTarget.Global);
        const c = await vscode.window.showInformationMessage(
          'UConnect: switched to Basic profile (stock clangd). Reload to apply.', 'Reload');
        if (c === 'Reload') void vscode.commands.executeCommand('workbench.action.reloadWindow');
        return;
      }
      case 'use-stock-anyway': {
        this.state.notice = 'Full profile will use the detected stock clangd. UClangd features stay off until a UClangd binary is configured.';
        await this.markDone();
        this.postHtml();
        return;
      }
      case 'use-managed': {
        await vscode.commands.executeCommand('uconnect.installManagedClangd');
        await this.markDone();
        await this.deps.refresh();
        await this.deps.restartClangd().catch(() => undefined);
        this.postHtml();
        return;
      }
      case 'skip':
        await this.markDone();
        this.panel?.dispose();
        return;
    }
    log.warn(`unknown wizard action: ${id}`);
  }

  private async startBuild(): Promise<void> {
    if (this.state.buildRunning) return;
    const platform = getPlatform();
    const home = os.homedir();
    const state = this.deps.getState();
    const engineRoot = state.snapshot?.engine?.rootPath ?? null;

    // Prefer an existing checkout (e.g. ~/Programs/UClangd), else the default dir.
    const candidates = [
      path.join(home, 'Programs', 'UClangd'),
      path.join(home, '.local', 'share', 'uconnect', 'uclangd-src'),
    ];
    const existing = candidates.find((d) => isCheckout(d));
    const destDir = existing ?? candidates[1]!;

    // Prefer UE's bundled clang as host compiler when available.
    let cxx: string | undefined;
    if (engineRoot) {
      const bundled = resolveBundledCompiler(engineRoot, platform);
      if (bundled) {
        const dir = path.dirname(bundled);
        const candidate = path.join(dir, `clang++${platform.exeSuffix}`);
        cxx = fs.existsSync(candidate) ? candidate : undefined;
      }
    }

    this.state.buildRunning = true;
    this.state.buildLog = [];
    this.state.notice = null;
    this.buildAbort = new AbortController();
    this.postHtml();

    const push = (m: string) => {
      this.state.buildLog.push(m);
      if (this.state.buildLog.length > 200) this.state.buildLog.shift();
      this.postProgress(m);
    };

    try {
      const result = await buildUclangd(platform, {
        srcDir: existing,
        destDir,
        installDir: path.join(home, '.local', 'share', 'uclangd'),
        cxx,
        signal: this.buildAbort.signal,
      }, push);
      this.state.notice = `UClangd built: ${result.clangdPath}`;
      await this.markDone();
      await this.deps.refresh();
      await this.deps.restartClangd().catch(() => undefined);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.state.notice = msg === 'cancelled' ? 'Build cancelled — re-run to resume.' : `Build failed: ${msg}`;
      log.error('uclangd build failed', e);
    } finally {
      this.state.buildRunning = false;
      this.buildAbort = null;
      this.postHtml();
    }
  }

  private postHtml(): void {
    if (this.panel) {
      try {
        void this.panel.webview.postMessage({ type: 'html', html: this.contentHtml() });
      } catch (e) { log.error('wizard html post failed', e); }
    }
  }

  private postProgress(line: string): void {
    if (this.panel) {
      try {
        void this.panel.webview.postMessage({ type: 'progress', line });
      } catch { /* panel gone */ }
    }
  }

  // ------------------------------------------------------------------
  // Rendering (server-side)
  // ------------------------------------------------------------------

  private contentHtml(): string {
    const s = this.deps.getState();
    const snap = s.snapshot;
    const cfg = getConfig();
    const platform = getPlatform();
    const home = os.homedir();

    const reqs: string[] = [];
    reqs.push(this.reqRow('Unreal project', !!snap?.project, snap?.project?.name ?? 'no .uproject found'));
    reqs.push(this.reqRow('Engine', !!snap?.engine, snap?.engine ? `UE ${snap.engine.version}` : 'none detected'));
    reqs.push(this.reqRow('Compilation DB', !!snap?.compDb, snap?.compDb ? `${snap.compDb.entryCount} TUs` : 'missing — generate via UBT'));
    reqs.push(this.reqRow('System clangd', !!snap?.clangd && snap.clangd.kind !== 'uclangd',
      snap?.clangd ? `${snap.clangd.version}${snap.clangd.kind === 'uclangd' ? ' (UClangd!)' : ''}` : 'none'));

    const tools: string[] = [];
    for (const [label, bin] of [['git', 'git'], ['cmake', 'cmake'], ['ninja', 'ninja'], ['C++ compiler', 'clang++']] as const) {
      const found = whichOnPath(bin) !== null || (bin === 'ninja' && whichOnPath('ninja-build') !== null);
      tools.push(this.reqRow(label, found, found ? whichOnPath(bin) ?? whichOnPath('ninja-build') ?? '' : 'not on PATH — portable download will be used'));
    }
    tools.push(this.reqRow('Disk space', true, 'need ~8 GB free for source + build'));

    const detected = snap?.clangd?.kind === 'uclangd' ? snap.clangd : null;

    const cards: string[] = [];
    // Card 1 — UClangd source build (default)
    cards.push(`<div class="uc-card${detected ? ' done' : ''}">
      <div class="uc-card-head"><span class="uc-card-badge">Recommended</span><strong>UClangd — source build</strong></div>
      <div class="uc-card-desc">UE-specialized clangd ${detected ? `(detected: ${esc(detected.version)})` : 'built from source at the clang 20.1.8 pin matching UE 5.9'}. First build takes ~30–60 min; afterwards ccache makes rebuilds fast. Installs to ~/.local/share/uclangd.</div>
      ${detected ? '<div class="uc-card-status ok">✓ UClangd detected and selected</div>' :
        this.state.buildRunning
          ? `<button class="uc-btn" data-action="cancel-build">Cancel build</button>`
          : `<button class="uc-btn primary" data-action="build-uclangd">Build UClangd</button>`}
    </div>`);

    // Card 2 — custom path
    cards.push(`<div class="uc-card">
      <div class="uc-card-head"><strong>Custom UClangd path</strong></div>
      <div class="uc-card-desc">Point at a UClangd binary you built yourself (any location).</div>
      <div class="uc-card-status">${cfg.uclangdPath ? esc(cfg.uclangdPath) : 'not set'}</div>
      <button class="uc-btn" data-action="pick-uclangd-path">Choose…</button>
    </div>`);

    // Card 3 — official clangd → Basic
    cards.push(`<div class="uc-card">
      <div class="uc-card-head"><strong>Official clangd</strong></div>
      <div class="uc-card-desc">System or downloaded stock clangd. UConnect <strong>Basic</strong> is the profile built for this — frozen, stable, zero UClangd dependency.</div>
      <div class="uc-card-btns">
        <button class="uc-btn" data-action="use-basic">Switch to UConnect Basic</button>
        <button class="uc-btn" data-action="use-stock-anyway">Use stock clangd in Full anyway</button>
      </div>
    </div>`);

    // Card 4 — download managed clangd
    cards.push(`<div class="uc-card">
      <div class="uc-card-head"><strong>Download official clangd</strong></div>
      <div class="uc-card-desc">UConnect-managed clangd + clangd-indexer binaries from the official releases. No build tools needed.</div>
      <button class="uc-btn" data-action="use-managed">Download &amp; use</button>
    </div>`);

    const logHtml = this.state.buildLog.length
      ? `<div class="uc-log">${this.state.buildLog.map((l) => esc(l)).join('<br>')}</div>` : '';

    return `<div class="uc-wrap">
  <h2>UConnect Setup</h2>
  <p class="uc-sub">Choose how UConnect gets its C++ intelligence backend. You can change this later in Settings.</p>
  ${this.state.notice ? `<div class="uc-notice">${esc(this.state.notice)}</div>` : ''}
  <div class="uc-cols">
    <div class="uc-col"><h3>Environment</h3>${reqs.join('')}
      <h3 class="uc-mt">Build tools <span class="uc-hint">(for source build)</span></h3>${tools.join('')}</div>
    <div class="uc-col"><h3>clangd backend</h3>${cards.join('')}</div>
  </div>
  ${logHtml}
  <div class="uc-foot">
    <button class="uc-btn" data-action="skip">Decide later</button>
    <span class="uc-hint">Reopen anytime via "UConnect: Open Setup".</span>
  </div>
</div>`;
  }

  private reqRow(label: string, ok: boolean, detail: string): string {
    return `<div class="uc-req"><span class="uc-dot ${ok ? 'ok' : 'bad'}">●</span><span class="uc-req-label">${esc(label)}</span><span class="uc-req-detail">${esc(detail)}</span></div>`;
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
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 24px; }
  .uc-wrap { max-width: 980px; margin: 0 auto; }
  h2 { font-size: 20px; margin-bottom: 4px; }
  h3 { font-size: 12px; text-transform: uppercase; letter-spacing: .6px; color: var(--vscode-descriptionForeground); margin: 14px 0 6px; }
  .uc-hint { font-weight: 400; text-transform: none; letter-spacing: 0; }
  .uc-mt { margin-top: 18px; }
  .uc-sub { color: var(--vscode-descriptionForeground); margin-bottom: 14px; }
  .uc-notice { background: var(--vscode-inputValidation-infoBackground, rgba(0,150,255,.12)); border: 1px solid var(--vscode-focusBorder); border-radius: 6px; padding: 8px 12px; margin-bottom: 14px; font-size: 12.5px; }
  .uc-cols { display: grid; grid-template-columns: 1fr 1.4fr; gap: 28px; }
  .uc-req { display: flex; gap: 8px; align-items: baseline; padding: 3px 0; font-size: 12.5px; }
  .uc-dot.ok { color: var(--vscode-testing-iconPassed, #4ec9b0); }
  .uc-dot.bad { color: var(--vscode-testing-iconFailed, #f48771); }
  .uc-req-label { font-weight: 600; min-width: 110px; }
  .uc-req-detail { color: var(--vscode-descriptionForeground); font-size: 11.5px; word-break: break-all; }
  .uc-card { border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.3)); border-radius: 8px; padding: 12px 14px; margin-bottom: 12px; }
  .uc-card.done { border-color: var(--vscode-testing-iconPassed, #4ec9b0); }
  .uc-card-head { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
  .uc-card-badge { font-size: 10px; font-weight: 700; text-transform: uppercase; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); padding: 2px 7px; border-radius: 8px; }
  .uc-card-desc { font-size: 12px; color: var(--vscode-descriptionForeground); margin-bottom: 8px; line-height: 1.45; }
  .uc-card-status { font-size: 11.5px; color: var(--vscode-descriptionForeground); margin-bottom: 8px; word-break: break-all; }
  .uc-card-status.ok { color: var(--vscode-testing-iconPassed, #4ec9b0); }
  .uc-card-btns { display: flex; gap: 8px; flex-wrap: wrap; }
  .uc-btn { background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.15)); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); border: none; border-radius: 4px; padding: 5px 14px; font-size: 12px; cursor: pointer; }
  .uc-btn:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.25)); }
  .uc-btn.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .uc-btn.primary:hover { background: var(--vscode-button-hoverBackground); }
  .uc-log { margin-top: 14px; max-height: 180px; overflow-y: auto; background: var(--vscode-textCodeBlock-background, rgba(0,0,0,.15)); border-radius: 6px; padding: 10px 12px; font-family: var(--vscode-editor-font-family); font-size: 11px; color: var(--vscode-descriptionForeground); white-space: pre-wrap; word-break: break-all; }
  .uc-foot { margin-top: 18px; display: flex; align-items: center; gap: 12px; }
</style>
</head>
<body>
<div id="uc-app">
${this.contentHtml()}
</div>
<script nonce="${nonce}">
window.onerror = (m, s, l, c) => { try { vscode.postMessage({ type: 'error', message: String(m) }); } catch (_) {} };
const vscode = acquireVsCodeApi();
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-action]');
  if (b) vscode.postMessage({ type: 'action', id: b.dataset.action });
});
window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.type === 'html') {
    document.getElementById('uc-app').innerHTML = m.html;
  } else if (m.type === 'progress') {
    const log = document.querySelector('.uc-log');
    if (log) { log.innerHTML += (log.innerHTML ? '<br>' : '') + m.line.replace(/&/g,'&amp;').replace(/</g,'&lt;'); log.scrollTop = log.scrollHeight; }
  }
});
vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}

function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
