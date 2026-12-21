import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ViewState } from '../state';
import { createLogger } from '../../core/logger';
import { getConfig, onConfigChanged } from '../../core/config';
import { getPlatform } from '../../platform/paths';
import { whichOnPath, findCacheTool, DownloadProgress } from '../../tools/portable';
import { buildUclangd, uclangdInstallDir, findVcvars64 } from '../../uclangd/build/runner';
import { downloadUclangd, installUclangdArchive, uclangdReleaseAssetName, checkUclangdUpdate, UclangdUpdateInfo } from '../../uclangd/binary';
import { resolveExplicitPath } from '../../uclangd/discovery';
import { resolveBundledCompiler } from '../../unreal/engine';
import { isCheckout } from '../../uclangd/source';

const log = createLogger('setup');

export const SETUP_DONE_KEY = 'uconnect.setupDone';
const WORKERS_SUGGESTED_KEY = 'uconnect.workersSuggested';

export interface SetupDeps {
  context: vscode.ExtensionContext;
  getState: () => ViewState;
  refresh: () => Promise<void>;
  /** Restart clangd after a new backend is installed/configured. */
  restartClangd: () => Promise<void>;
  /** Stop clangd before overwriting its binaries (ETXTBSY/file locks). */
  stopClangd: () => Promise<void>;
}

interface WizardState {
  busy: 'idle' | 'download' | 'build';
  buildLog: string[];
  notice: string | null;
  /** Set after a successful source build — ask whether to keep the build dir. */
  cachePromptBuildDir: string | null;
  /** Set after any successful install — show the restart prompt. */
  ready: boolean;
  /** Live operation progress (download %/ETA, ninja edge count) for the bar. */
  oprog: { pct: number | null; text: string } | null;
  /** Pending "clean all files" confirmation — null when not confirming. */
  cleanItems: CleanItem[] | null;
  /** Prebuilt update check result vs the release manifest. */
  update: UclangdUpdateInfo | null;
  /** Actual size of the build dir after a source build (for the cache prompt). */
  cacheSizeBytes?: number;
  /** Managed source checkout root (source + build dir) eligible for deletion. */
  sourceDir?: string;
  /** Size of sourceDir (source checkout + build objects). */
  sourceDirBytes?: number;
}

interface CleanItem {
  path: string;
  label: string;
  warn?: string;
  sizeBytes?: number;
}

/**
 * First-run setup wizard: requirements checklist + clangd backend choice.
 * Server-rendered HTML like the dashboard; the webview only posts action
 * ids and appends build-progress lines.
 */
export class SetupWizard {
  private panel: vscode.WebviewPanel | null = null;
  private buildAbort: AbortController | null = null;
  private state: WizardState = { busy: 'idle', buildLog: [], notice: null, cachePromptBuildDir: null, ready: false, oprog: null, cleanItems: null, update: null, cacheSizeBytes: undefined, sourceDir: undefined, sourceDirBytes: undefined };
  private configSub: vscode.Disposable | null = null;

  constructor(private readonly deps: SetupDeps) {}

  static isDone(context: vscode.ExtensionContext): boolean {
    return context.globalState.get<boolean>(SETUP_DONE_KEY) === true;
  }

  async markDone(): Promise<void> {
    await this.deps.context.globalState.update(SETUP_DONE_KEY, true);
  }

  show(): void {
    void this.refreshUpdateInfo();
    // Auto-apply the suggested worker count once when the setting is still
    // at the package default (1). Uses globalState to avoid overriding an
    // intentional "1" on subsequent wizard opens.
    const cfg = getConfig();
    const cpus = os.cpus().length;
    const suggested = cpus <= 6 ? Math.max(1, Math.floor(cpus * 0.75))
      : cpus < 12 ? Math.max(1, Math.floor(cpus * 0.65))
      : 8;
    const alreadySuggested = this.deps.context.globalState.get<boolean>(WORKERS_SUGGESTED_KEY) === true;
    if (!alreadySuggested && cfg.clangdIndexWorkers === 1 && suggested !== 1) {
      void vscode.workspace.getConfiguration('uconnect')
        .update('clangdIndexWorkers', suggested, vscode.ConfigurationTarget.Global);
      void this.deps.context.globalState.update(WORKERS_SUGGESTED_KEY, true);
    }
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
      if (msg?.type === 'action') await this.handleAction(String(msg.id ?? ''), msg.sel);
    } catch (e) {
      log.error('wizard message failed', e);
      this.state.notice = `Error: ${e instanceof Error ? e.message : e}`;
      this.postHtml();
    }
  }

  private async handleAction(id: string, sel?: unknown): Promise<void> {
    const cfg = getConfig();
    switch (id) {
      case 'download-uclangd':
        void this.startDownload();
        return;
      case 'build-uclangd':
        void this.startBuild();
        return;
      case 'engine-index-build':
        await vscode.commands.executeCommand('uconnect.buildEngineIndex');
        return;
      case 'cancel-build':
        this.buildAbort?.abort();
        return;
      case 'keep-cache':
      case 'drop-cache':
      case 'drop-source': {
        const buildDir = this.state.cachePromptBuildDir;
        const srcDir = this.state.sourceDir;
        this.state.cachePromptBuildDir = null;
        this.state.sourceDir = undefined;
        if (id === 'drop-source' && srcDir) {
          this.postProgress(`cache: deleting source + build dir ${srcDir}…`);
          fs.rmSync(srcDir, { recursive: true, force: true });
          this.state.notice = 'Source checkout and build cache deleted — the next source build re-fetches and compiles from scratch.';
        } else if (id === 'drop-cache' && buildDir) {
          this.postProgress('cache: deleting build directory…');
          fs.rmSync(buildDir, { recursive: true, force: true });
        } else {
          this.postProgress('cache: keeping build directory for faster rebuilds.');
        }
        // ready is already true after a source build, so finishSetup()
        // won't re-render — post the html ourselves to drop the card.
        this.postHtml();
        if (!this.state.ready) await this.finishSetup();
        return;
      }
      case 'restart-now':
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
        return;
      case 'pick-uclangd-path': {
        // Ask WHAT is being selected first — a single dialog can't offer
        // both files and folders reliably on every platform.
        const kind = await vscode.window.showQuickPick([
          { label: 'Install folder / extraction root', detail: 'Folder containing bin/ and lib/ — e.g. ~/.local/share/uclangd or an unzipped GitHub release', pick: 'dir' },
          { label: 'Release archive', detail: 'Downloaded .zip / .tar.gz — UConnect installs it for you', pick: 'arc' },
        ], { placeHolder: 'What are you pointing UConnect at?' });
        if (!kind) { this.postHtml(); return; }

        const platform = getPlatform();
        let p: string | undefined;
        if (kind.pick === 'dir') {
          p = (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, title: 'Select the UClangd install folder (contains bin/ and lib/)' }))?.[0]?.fsPath;
        } else {
          p = (await vscode.window.showOpenDialog({
            canSelectFiles: true, canSelectFolders: false,
            title: 'Select the downloaded UClangd release archive',
            filters: { 'UClangd archive': ['zip', 'tar.gz', 'tgz'], 'All files': ['*'] },
          }))?.[0]?.fsPath;
        }
        if (!p) { this.postHtml(); return; }

        if (kind.pick === 'arc') {
          // Local release archive — install it like the download flow.
          this.state.busy = 'download';
          this.state.buildLog = [];
          this.state.notice = null;
          this.state.oprog = { pct: null, text: 'extract: archive…' };
          this.postOprog();
          this.postHtml();
          let clangdStopped = false;
          try {
            const res = await installUclangdArchive(p, uclangdInstallDir(platform), platform,
              (m) => { this.state.oprog = { pct: null, text: m }; this.postOprog(); },
              { onBeforeInstall: async () => { clangdStopped = true; await this.deps.stopClangd(); } });
            await vscode.workspace.getConfiguration('uconnect').update('uclangdPath', res.clangdPath, vscode.ConfigurationTarget.Global);
            this.state.notice = `Installed from ${path.basename(p)} → ${homeRel(res.clangdPath)}`;
          } catch (e) {
            this.state.notice = `Archive install failed: ${e instanceof Error ? e.message : e}`;
          } finally {
            if (clangdStopped) await this.deps.restartClangd().catch(() => undefined);
            this.state.busy = 'idle';
            this.state.oprog = null;
            this.postOprog();
          }
        } else {
          // Normalize to the resolved clangd binary when possible so the
          // stored path is unambiguous (binary, bin dir, or install root).
          const resolved = resolveExplicitPath(p, platform);
          await vscode.workspace.getConfiguration('uconnect').update(
            'uclangdPath', resolved ?? p, vscode.ConfigurationTarget.Global);
          this.state.notice = resolved
            ? `uclangdPath set to ${homeRel(resolved)}`
            : `uclangdPath set to ${homeRel(p)} — no clangd binary found there yet.`;
        }
        await this.markDone();
        this.postHtml();
        return;
      }
      case 'clear-uclangd-path':
        await vscode.workspace.getConfiguration('uconnect').update('uclangdPath', '', vscode.ConfigurationTarget.Global);
        this.state.notice = 'Custom UClangd path cleared.';
        this.postHtml();
        return;
      case 'set-index-workers': {
        const n = typeof sel === 'number' ? sel : parseInt(String(sel), 10);
        if (!Number.isFinite(n)) { this.postHtml(); return; }
        const clamped = Math.max(0, Math.round(n));
        await vscode.workspace.getConfiguration('uconnect').update('clangdIndexWorkers', clamped, vscode.ConfigurationTarget.Global);
        this.state.notice = `clangd index workers set to ${clamped}. Restart clangd to apply.`;
        this.postHtml();
        return;
      }
      case 'set-engine-index-threads': {
        const n = typeof sel === 'number' ? sel : parseInt(String(sel), 10);
        if (!Number.isFinite(n)) { this.postHtml(); return; }
        const clamped = Math.max(0, Math.min(8, Math.round(n)));
        await vscode.workspace.getConfiguration('uconnect').update('engineIndexThreads', clamped, vscode.ConfigurationTarget.Global);
        this.state.notice = `engine index threads set to ${clamped === 0 ? 'auto' : clamped}. Applies to the next engine index build.`;
        this.postHtml();
        return;
      }
      case 'open-release':
        await vscode.env.openExternal(vscode.Uri.parse('https://github.com/RayhanSayedi/UClangd'));
        return;
      case 'clean-all':
        this.state.cleanItems = this.collectCleanable();
        this.postHtml();
        return;
      case 'clean-confirm': {
        const all = this.state.cleanItems ?? [];
        const wanted = Array.isArray(sel) ? (sel as unknown[]).filter((p): p is string => typeof p === 'string') : null;
        const items = wanted ? all.filter((it) => wanted.includes(it.path)) : all;
        this.state.cleanItems = null;
        if (!items.length) {
          this.state.notice = 'Nothing selected — nothing deleted.';
          this.postHtml();
          return;
        }
        const failed: string[] = [];
        for (const it of items) {
          this.postProgress(`clean: ${it.path}`);
          try {
            fs.rmSync(it.path, { recursive: true, force: true });
          } catch (e) {
            failed.push(`${it.path}: ${e instanceof Error ? e.message : e}`);
          }
        }
        this.state.notice = failed.length
          ? `Cleaned ${items.length - failed.length} of ${items.length} paths — ${failed.length} failed (see log).`
          : `Cleaned ${items.length} UConnect path${items.length === 1 ? '' : 's'}.`;
        for (const f of failed) this.state.buildLog.push(`clean failed: ${f}`);
        this.postHtml();
        await this.deps.refresh().catch(() => undefined);
        return;
      }
      case 'clean-cancel':
        this.state.cleanItems = null;
        this.postHtml();
        return;
      case 'skip':
        await this.markDone();
        this.panel?.dispose();
        return;
    }
    log.warn(`unknown wizard action: ${id}`);
  }

  /**
   * Everything UConnect owns on this machine: the UClangd install, the
   * shared data dir (portable tools + source checkout/build cache), VS
   * Code global storage for this extension, and per-project generated
   * files under .vscode. Paths are derived from the same helpers the rest
   * of the extension uses, so they resolve correctly on every OS.
   */
  private collectCleanable(): CleanItem[] {
    const platform = getPlatform();
    const home = os.homedir();
    const items: CleanItem[] = [];
    // Dedupe by resolved path — the engine root can coincide with a
    // workspace folder, which would otherwise list the same .vscode
    // artifacts twice and let an unchecked duplicate still get deleted.
    const seen = new Set<string>();
    const add = (p: string, label: string, warn?: string) => {
      const key = path.resolve(p);
      if (seen.has(key)) return;
      seen.add(key);
      try {
        if (fs.existsSync(p)) items.push({ path: p, label, warn, sizeBytes: dirSizeBytes(p) });
      } catch { /* unreadable — skip */ }
    };
    add(
      uclangdInstallDir(platform),
      'UClangd install (clangd, clangd-indexer, resource headers)',
      'Backend removed — must be re-downloaded or rebuilt via Setup.',
    );
    add(
      uconnectDataDir(),
      'UConnect data dir (portable cmake/ninja/python, UClangd source checkout + build cache)',
      'Source builds restart from scratch (hours).',
    );
    add(
      this.deps.context.globalStorageUri.fsPath,
      'Extension global storage (engine-index registry, type index, managed tools)',
    );

    const folders: { root: string; engine?: boolean; version?: string }[] = [];
    const eng = this.deps.getState().snapshot?.engine;
    if (eng) folders.push({ root: eng.rootPath, engine: true, version: eng.version });
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      folders.push({ root: f.uri.fsPath });
    }
    for (const { root, engine, version } of folders) {
      const vsDir = path.join(root, '.vscode');
      const tag = engine ? `engine UE ${version}` : 'project';
      add(
        path.join(vsDir, 'uconnect'),
        `${tag}: compile DB + index caches`,
        engine ? 'Engine static index deleted — rebuilding takes hours.' : undefined,
      );
      add(path.join(vsDir, 'uclangd'), `${tag}: clangd index data`);
      try {
        for (const e of fs.readdirSync(vsDir)) {
          if (e.startsWith('compileCommands_')) {
            add(path.join(vsDir, e), `${tag}: ${e}`);
          }
        }
      } catch { /* no .vscode dir */ }
    }
    return items;
  }

  private async startDownload(): Promise<void> {
    if (this.state.busy !== 'idle') return;
    // A running engine-index build spawns clangd-indexer from the same
    // install dir — updating mid-build could mix indexer versions across
    // shards. Paused builds have no live indexer, so they're safe.
    const eib = this.deps.getState().engineIndexBuilding;
    if (eib && !eib.paused) {
      this.state.notice = 'Engine index build in progress — pause or stop it in the dashboard before updating UClangd.';
      this.postHtml();
      return;
    }
    const platform = getPlatform();
    const installDir = uclangdInstallDir(platform);

    this.state.busy = 'download';
    this.state.buildLog = [];
    this.state.notice = null;
    this.state.ready = false;
    this.state.oprog = { pct: null, text: 'resolving release…' };
    this.postOprog();
    this.buildAbort = new AbortController();
    this.postHtml();

    const push = (m: string) => {
      this.state.buildLog.push(m);
      if (this.state.buildLog.length > 200) this.state.buildLog.shift();
      this.postProgress(m);
      this.setOprogText(m);
    };

    const onDl = (info: DownloadProgress) => {
      const parts = [`${info.pct}%`];
      if (info.total > 0) parts.push(`${fmtBytes(info.got)} / ${fmtBytes(info.total)}`);
      if (info.speedBps > 0) parts.push(`${fmtBytes(info.speedBps)}/s`);
      if (info.etaSec !== null && info.etaSec > 5) parts.push(`ETA ~${fmtDur(info.etaSec)}`);
      this.setOprog(info.pct, parts.join(' · '));
    };

    let clangdStopped = false;
    try {
      const result = await downloadUclangd(platform, installDir, push, onDl, this.buildAbort?.signal,
        { onBeforeInstall: async () => { clangdStopped = true; await this.deps.stopClangd(); } });
      this.state.notice = `UClangd ${result.tag} installed: ${result.clangdPath}`;
      await this.finishSetup();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.state.notice = msg === 'cancelled' ? 'Download cancelled.' : `Download failed: ${msg}`;
      log.error('uclangd download failed', e);
      if (clangdStopped) await this.deps.restartClangd().catch(() => undefined);
    } finally {
      this.state.busy = 'idle';
      this.buildAbort = null;
      this.state.oprog = null;
      this.postHtml();
    }
  }

  private async startBuild(): Promise<void> {
    if (this.state.busy !== 'idle') return;
    const platform = getPlatform();
    const state = this.deps.getState();
    const engineRoot = state.snapshot?.engine?.rootPath ?? null;
    const { existing, destDir } = this.sourceDirInfo();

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

    // Preflight: source fetch + build need real disk — fail fast with a
    // clear message instead of dying mid-clone (ENOSPC kills git packs).
    const freeGb = diskFreeGb('/');
    if (freeGb !== null && freeGb < 8) {
      this.state.notice = `Not enough disk space: ${freeGb.toFixed(0)} GB free — the source build needs ~10 GB. Free space or use the prebuilt download.`;
      this.postHtml();
      return;
    }

    this.state.busy = 'build';
    this.state.buildLog = [];
    this.state.notice = null;
    this.state.ready = false;
    this.state.oprog = { pct: null, text: 'starting…' };
    this.postOprog();
    this.buildAbort = new AbortController();
    this.postHtml();

    // Ninja prints "[done/total] …" — parse it for the bar; estimate ETA
    // from elapsed time since the first edge count appeared.
    let ninjaStart: number | null = null;
    let ninjaDone = 0;
    let ninjaTotal = 0;
    const push = (m: string) => {
      this.state.buildLog.push(m);
      if (this.state.buildLog.length > 200) this.state.buildLog.shift();
      this.postProgress(m);
      const edge = /\[(\d+)\/(\d+)\]/.exec(m);
      if (edge) {
        ninjaDone = Number(edge[1]);
        ninjaTotal = Number(edge[2]);
        ninjaStart ??= Date.now();
        const elapsed = (Date.now() - ninjaStart) / 1000;
        const frac = ninjaTotal > 0 ? ninjaDone / ninjaTotal : 0;
        const etaSec = frac > 0.02 && elapsed > 10 ? (elapsed * (1 - frac)) / frac : null;
        const pct = ninjaTotal > 0 ? Math.min(99, Math.floor(frac * 100)) : null;
        const eta = etaSec !== null && etaSec > 30 ? ` · ETA ~${fmtDur(etaSec)}` : '';
        this.setOprog(pct, `${pct !== null ? pct + '% · ' : ''}${ninjaDone}/${ninjaTotal}${eta} · ${m.replace(/^build:\s*/, '').slice(0, 120)}`);
      } else {
        // git clone/tarball progress arrives as "…: 45% …" — drive the bar.
        const pctMatch = /(\d+)%/.exec(m);
        if (pctMatch) {
          this.setOprog(Math.min(99, Number(pctMatch[1])), m.slice(0, 140));
        } else {
          this.setOprogText(m);
        }
      }
    };

    let clangdStopped = false;
    try {
      const result = await buildUclangd(platform, {
        srcDir: existing,
        destDir,
        installDir: uclangdInstallDir(platform),
        cxx,
        engineRoot,
        signal: this.buildAbort.signal,
        onBeforeInstall: async () => { clangdStopped = true; await this.deps.stopClangd(); },
      }, push);
      this.state.notice = `UClangd built: ${result.clangdPath}`;
      // Ask about the (large) build cache before finishing — deleting it
      // forces a full rebuild next time. Measure it so the prompt shows
      // the real footprint instead of a guess.
      this.state.cachePromptBuildDir = result.buildDir;
      this.state.cacheSizeBytes = dirSizeBytes(result.buildDir);
      // Whole source+build deletion is only offered for the managed
      // checkout under ~/.local/share/uconnect — never a user-owned
      // checkout like ~/Programs/UClangd.
      const managedRoot = path.resolve(uconnectDataDir()) + path.sep;
      if (path.resolve(result.sourceDir).startsWith(managedRoot)) {
        this.state.sourceDir = result.sourceDir;
        this.state.sourceDirBytes = dirSizeBytes(result.sourceDir);
      }
      // A successful build is a completed install — surface the restart
      // prompt now; the cache question renders alongside it.
      await this.finishSetup();
      this.postHtml();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.state.notice = msg === 'cancelled' ? 'Build cancelled — re-run to resume.' : `Build failed: ${msg}`;
      log.error('uclangd build failed', e);
      if (clangdStopped) await this.deps.restartClangd().catch(() => undefined);
    } finally {
      this.state.busy = 'idle';
      this.buildAbort = null;
      this.state.oprog = null;
      this.postHtml();
    }
  }

  /** Resolve where the UClangd source checkout + build dir live. */
  private sourceDirInfo(): { existing: string | undefined; destDir: string } {
    const home = os.homedir();
    const candidates = [
      path.join(home, 'Programs', 'UClangd'),
      path.join(home, '.local', 'share', 'uconnect', 'uclangd-src'),
      path.join(home, '.local', 'share', 'uclangd-src'),
    ];
    const existing = candidates.find((d) => isCheckout(d));
    return { existing, destDir: existing ?? candidates[1]! };
  }

  /** Refresh the prebuilt update check (release manifest vs install stamp). */
  private async refreshUpdateInfo(): Promise<void> {
    try {
      const info = await checkUclangdUpdate(uclangdInstallDir(getPlatform()));
      const changed = JSON.stringify(info) !== JSON.stringify(this.state.update);
      this.state.update = info;
      if (changed && this.panel) this.postHtml();
    } catch { /* manifest fetch is best-effort */ }
  }

  /** Common tail of download/build: refresh snapshot, restart clangd, offer reload. */
  private async finishSetup(): Promise<void> {
    this.state.ready = true;
    await this.markDone();
    void this.refreshUpdateInfo();
    this.postHtml();
    await this.deps.refresh().catch(() => undefined);
    await this.deps.restartClangd().catch(() => undefined);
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

  /** Update the operation progress bar (pct null = indeterminate). */
  private setOprog(pct: number | null, text: string): void {
    this.state.oprog = { pct, text };
    this.postOprog();
  }

  /** Keep the bar text on the latest status line without touching pct. */
  private setOprogText(text: string): void {
    if (this.state.oprog) this.setOprog(this.state.oprog.pct, text);
  }

  private postOprog(): void {
    const o = this.state.oprog;
    if (this.panel && o) {
      try {
        void this.panel.webview.postMessage({ type: 'oprog', pct: o.pct, text: o.text });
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
    reqs.push(this.reqRow('UClangd', snap?.clangd?.kind === 'uclangd',
      snap?.clangd ? `${snap.clangd.version}${snap.clangd.kind === 'uclangd' ? ' (UClangd)' : ''}` : 'not found — download a prebuilt, build from source, or set a custom path'));

    const tools: string[] = [];
    for (const [label, bin, alt] of [['cmake', 'cmake', null], ['ninja', 'ninja', 'ninja-build'], ['Python 3.8+', 'python3', 'python']] as const) {
      const found = whichOnPath(bin) !== null || (alt !== null && whichOnPath(alt) !== null);
      tools.push(this.reqRow(label, true, found ? (whichOnPath(bin) ?? whichOnPath(alt!) ?? '') : 'not on PATH — UE bundled or portable copy will be used'));
    }
    const comp = this.compilerStatus(platform, s.snapshot?.engine?.rootPath ?? null);
    tools.push(this.reqRow('C++ compiler', comp.ok, comp.detail));
    const cacheTool = findCacheTool(platform);
    tools.push(this.reqRow('Compiler cache', true,
      cacheTool ? `${cacheTool} — optional, cuts rebuild time` : 'none found (sccache/ccache) — optional; install for faster rebuilds'));
    const freeGb = diskFreeGb(platform.isWindows ? home : '/');
    tools.push(this.reqRow('Disk space', freeGb === null || freeGb > 10, freeGb === null ? 'need ~10 GB free for source + build' : `${freeGb.toFixed(0)} GB free — need ~10 GB`));

    const detected = snap?.clangd?.kind === 'uclangd' ? snap.clangd : null;
    // Which card actually provides the active backend? A custom path wins
    // precedence in detectUeClangd, so compare the resolved binary paths.
    const customRaw = cfg.uclangdPath.trim();
    const customResolved = customRaw ? resolveExplicitPath(customRaw, platform) : null;
    const customActive = !!(detected && customResolved && detected.path === customResolved);
    const managedActive = !!(detected && !customActive);
    const ei = snap?.engineIndex;
    const eiState = ei ? `${ei.state}${ei.sizeBytes > 0 ? ` · ${Math.round(ei.sizeBytes / 1048576)} MB` : ''}` : 'not built';
    const busy = this.state.busy !== 'idle';
    const dlAsset = uclangdReleaseAssetName(platform);
    const installDir = uclangdInstallDir(platform);
    const { destDir: srcDir } = this.sourceDirInfo();
    const cpus = os.cpus().length;
    const maxWorkers = cpus;
    const suggested = cpus <= 6 ? Math.max(1, Math.floor(cpus * 0.75))
      : cpus < 12 ? Math.max(1, Math.floor(cpus * 0.65))
      : 8;
    const workersDefault = cfg.clangdIndexWorkers;

    // Pending clean-all confirmation — replaces the normal layout until
    // the user confirms or cancels.
    if (this.state.cleanItems) {
      const items = this.state.cleanItems;
      const rows = items.map((it) =>
        `<label class="uc-clean-item"><input type="checkbox" class="uc-clean-check" data-path="${esc(it.path)}" checked> <code>${esc(it.path)}</code><br><span class="uc-hint">${esc(it.label)}${it.sizeBytes ? ` · ${fmtBytes(it.sizeBytes)}` : ''}${it.warn ? ` — ${esc(it.warn)}` : ''}</span></label>`).join('');
      return `<div class="uc-wrap">
  <h2>Clean all UConnect files</h2>
  <p class="uc-sub">Uncheck anything you want to keep. This permanently deletes the selected files:</p>
  <div class="uc-card">
    ${items.length ? `<label class="uc-clean-item uc-clean-all"><input type="checkbox" id="uc-clean-all" checked> <strong>Select all</strong></label>` : ''}
    ${rows || '<div class="uc-card-desc">Nothing to clean — no UConnect files found.</div>'}
    <div class="uc-card-desc" style="margin-top:10px"><strong>Warnings:</strong><br>
      • The engine index takes hours to rebuild — only delete it if you want a fresh start.<br>
      • UClangd must be re-downloaded or rebuilt afterwards.<br>
      • Project compile databases regenerate automatically on the next build / environment refresh.<br>
      • VS Code settings keys (<code>uconnect.*</code>) are kept — they live in editor state, not files.<br>
      • Nothing outside the listed paths is touched: engine installs, Unreal Editor, and your source code are safe.</div>
    <div class="uc-card-btns">
      ${items.length ? '<button class="uc-btn primary" id="uc-clean-del" data-action="clean-confirm">Delete selected files</button>' : ''}
      <button class="uc-btn" data-action="clean-cancel">Cancel</button>
    </div>
  </div>
</div>`;
    }

    const cards: string[] = [];
    // Operation progress widget — rendered inside whichever card is busy.
    const oprogHtml = this.state.oprog
      ? `<div class="uc-oprog" id="uc-oprog"><div class="uc-oprog-bar"><div class="uc-oprog-fill"${this.state.oprog.pct !== null ? ` style="width:${this.state.oprog.pct}%"` : ''}></div></div><div class="uc-oprog-text">${esc(this.state.oprog.text)}</div></div>`
      : '';
    // Card 1 — prebuilt download (recommended: no toolchain needed)
    cards.push(`<div class="uc-card${managedActive ? ' done' : ''}">
      <div class="uc-card-head"><span class="uc-card-badge">Recommended</span><strong>Download prebuilt UClangd</strong></div>
      <div class="uc-card-desc">Prebuilt clangd + clangd-indexer matching UE 5.9 — installs to <code>${esc(homeRel(installDir))}</code>. ${dlAsset ? `Asset: ${esc(dlAsset)}` : 'No compatible prebuilt for this platform (e.g. glibc too old on Linux) — use the source build below.'}${platform.isLinux ? '<br>Linux binaries need <strong>glibc ≥ 2.39</strong> (Ubuntu 24.04+, Fedora 40+, Arch) — older distros must use the source build.' : ''}</div>
      ${managedActive ? '<div class="uc-card-status ok">✓ UClangd detected and selected</div>' : ''}
      ${this.state.update?.available
        ? `<div class="uc-card-status" style="color:var(--vscode-charts-blue,#3794ff)">⬆ Update available — remote build <code>${esc((this.state.update.remoteCommit ?? '').slice(0, 8))}</code>${this.state.update.remoteAt ? ` · ${esc(this.state.update.remoteAt.slice(0, 10))}` : ''}</div>`
        : ''}
      ${managedActive
        ? (this.state.update?.available
            ? (this.state.busy === 'download'
                ? `${oprogHtml}<div class="uc-card-status">Downloading…</div><div class="uc-card-btns"><button class="uc-btn" data-action="cancel-build">Cancel</button><button class="uc-btn" data-action="open-release">Manual download (GitHub)</button></div>`
                : `<div class="uc-card-btns"><button class="uc-btn primary" data-action="download-uclangd"${busy ? ' disabled' : ''}>Update &amp; Install</button><button class="uc-btn" data-action="open-release">Manual download (GitHub)</button></div>`)
            : '')
        : (this.state.busy === 'download'
            ? `${oprogHtml}<div class="uc-card-status">Downloading…</div><div class="uc-card-btns"><button class="uc-btn" data-action="cancel-build">Cancel</button><button class="uc-btn" data-action="open-release">Manual download (GitHub)</button></div>`
            : dlAsset
              ? `<div class="uc-card-btns"><button class="uc-btn primary" data-action="download-uclangd"${busy ? ' disabled' : ''}>${this.state.update?.available ? 'Update &amp; Install' : 'Download &amp; Install'}</button><button class="uc-btn" data-action="open-release">Manual download (GitHub)</button></div>`
              : '<div class="uc-card-status">Unavailable on this platform — use the source build below.</div>')}
    </div>`);

    // Card 2 — source build
    cards.push(`<div class="uc-card">
      <div class="uc-card-head"><strong>Build UClangd from source</strong></div>
      <div class="uc-card-desc">For platforms without a prebuilt, or to pin a custom revision. Needs the tools above; first build takes ~30–90 min. Installs to <code>${esc(homeRel(installDir))}</code>.<br>Source + build cache (~10 GB): <code>${esc(homeRel(srcDir))}</code></div>
      ${detected && !this.state.busy ? '' :
        this.state.busy === 'build'
          ? `${oprogHtml}<div class="uc-card-status">Building…</div><div class="uc-card-btns"><button class="uc-btn" data-action="cancel-build">Cancel build</button></div>`
          : `<button class="uc-btn" data-action="build-uclangd"${busy || !comp.ok ? ' disabled' : ''}>Build UClangd</button>`}
      ${!comp.ok ? `<div class="uc-card-status">${esc(comp.detail)}</div>` : ''}
    </div>`);

    // Card 3 — custom path
    cards.push(`<div class="uc-card${customActive ? ' done' : ''}">
      <div class="uc-card-head"><strong>Custom UClangd path</strong></div>
      <div class="uc-card-desc">Point at a UClangd <strong>you installed yourself</strong>. Choose… asks what you're selecting:<br>
        • <strong>Install folder / extraction root</strong> — the folder containing <code>bin/</code> and <code>lib/</code> (e.g. an unzipped GitHub release, or <code>~/.local/share/uclangd</code>)<br>
        • <strong>Release archive</strong> — a downloaded <code>.zip</code>/<code>.tar.gz</code>; UConnect installs it for you<br><br>
        Select the folder, not the binary — UConnect needs the whole layout: <code>bin/</code> holds clangd, clangd-indexer and the clang driver, while <code>lib/</code> holds clang's resource headers. A lone binary without its sibling <code>lib/</code> won't work.</div>
      <div class="uc-card-status">${cfg.uclangdPath ? esc(homeRel(cfg.uclangdPath)) : 'not set'}</div>
      ${customActive ? '<div class="uc-card-status ok">✓ Custom path is the active backend</div>' : ''}
      <div class="uc-card-btns">
        <button class="uc-btn" data-action="pick-uclangd-path"${busy ? ' disabled' : ''}>Choose…</button>
        ${cfg.uclangdPath ? '<button class="uc-btn" data-action="clear-uclangd-path"' + (busy ? ' disabled' : '') + '>Clear</button>' : ''}
      </div>
    </div>`);

    // Card 4 — maintenance: wipe every file UConnect generated.
    cards.push(`<div class="uc-card">
      <div class="uc-card-head"><strong>Clean all UConnect files</strong></div>
      <div class="uc-card-desc">Removes the UClangd install, portable tools, source build cache, extension storage, project compile databases, and the engine index. Asks for confirmation first.</div>
      <button class="uc-btn" data-action="clean-all">Clean all files…</button>
    </div>`);

    // Build-cache prompt after a successful source build.
    if (this.state.cachePromptBuildDir) {
      const buildSize = this.state.cacheSizeBytes ? fmtBytes(this.state.cacheSizeBytes) : '~5 GB';
      const srcSize = this.state.sourceDirBytes ? fmtBytes(this.state.sourceDirBytes) : '';
      cards.push(`<div class="uc-card">
        <div class="uc-card-head"><strong>Build cache</strong></div>
        <div class="uc-card-desc">The CMake build directory (${buildSize} of objects) can be kept for fast incremental rebuilds, or deleted to save disk. The source checkout is kept either way.${this.state.sourceDir ? `<br><br>Or delete the downloaded source + build dir <code>${esc(homeRel(this.state.sourceDir))}</code>${srcSize ? ` (${srcSize})` : ''} — the next source build re-fetches and compiles from scratch. Portable tools are kept.` : ''}</div>
        <div class="uc-card-btns">
          <button class="uc-btn primary" data-action="keep-cache">Keep build cache</button>
          <button class="uc-btn" data-action="drop-cache">Delete build dir</button>
          ${this.state.sourceDir ? '<button class="uc-btn" data-action="drop-source">Delete source + build</button>' : ''}
        </div>
      </div>`);
    }

    // Always render the log container — progress messages arriving before the
    // next full html repost would otherwise be dropped silently.
    const logHtml = `<div class="uc-log">${this.state.buildLog.map((l) => esc(l)).join('<br>')}</div>`;

    return `<div class="uc-wrap">
  <h2>UConnect Setup</h2>
  <p class="uc-sub">Choose how UConnect gets its C++ intelligence backend. You can change this later in Settings.</p>
  ${this.state.notice ? `<div class="uc-notice">${esc(this.state.notice)}</div>` : ''}
  ${this.state.ready ? '<div class="uc-notice">UClangd is ready — restart VS Code to activate it.</div>' : ''}
  <div class="uc-cols">
    <div class="uc-col"><h3>Environment</h3>${reqs.join('')}
      <h3 class="uc-mt">Source build requirements <span class="uc-hint">(download needs none)</span></h3>${tools.join('')}
      <h3 class="uc-mt">clangd index workers <span class="uc-hint">(background indexing)</span></h3>
      <div class="uc-card">
        <div class="uc-card-desc">Parallel workers clangd uses for background indexing. Higher = faster indexing but more CPU/RAM usage. ${cpus} CPU core${cpus === 1 ? '' : 's'} detected. 0 disables background indexing entirely. Increase it for better experience. Minimum recommendation is 3.</div>
        <div class="uc-card-btns">
          <select id="uc-index-workers" class="uc-select">
            ${Array.from({ length: maxWorkers + 1 }, (_, i) => `<option value="${i}"${i === workersDefault ? ' selected' : ''}>${i === 0 ? '0 (disabled)' : i}</option>`).join('')}
          </select>
          <span class="uc-hint" style="align-self:center">also in Settings → UConnect › Clangd Index Workers</span>
        </div>
      </div>
      <h3 class="uc-mt">engine index threads <span class="uc-hint">(Build Engine Index)</span></h3>
      <div class="uc-card">
        <div class="uc-card-desc">Worker threads for the engine index build (clangd-indexer). Each worker uses ~1 GB RAM. ${cpus} CPU core${cpus === 1 ? '' : 's'} detected. Increase for faster builds if you have ample RAM. Applies to the next engine index build — stop and resume the current one to change it.</div>
        <div class="uc-card-btns">
          <select id="uc-engine-index-threads" class="uc-select">
            ${Array.from({ length: maxWorkers + 1 }, (_, i) => `<option value="${i}"${i === cfg.engineIndexThreads ? ' selected' : ''}>${i === 0 ? 'Auto' : i}</option>`).join('')}
          </select>
          <span class="uc-hint" style="align-self:center">also in Settings → UConnect › Engine Index Threads</span>
        </div>
      </div></div>
    <div class="uc-col"><h3>clangd backend</h3>${cards.join('')}</div>
  </div>
  ${logHtml}
  <h3 class="uc-mt">Engine Indexing <span class="uc-hint">— optional, not required</span></h3>
  <div class="uc-card">
    <div class="uc-card-head"><strong>Shared engine static index</strong><span class="uc-card-status" style="margin:0 0 0 auto">${esc(eiState)}</span></div>
    <div class="uc-card-desc">
      <strong>What it unlocks:</strong> clangd resolves engine headers (CoreUObject, Engine, …) through one shared index instead of re-parsing them inside every project translation unit. That means faster go-to-definition / find-references / hover into engine code, lower RAM per file, and more accurate completions across engine APIs.<br><br>
      <strong>Cost:</strong> one-time indexer build per engine version (hours of CPU time, hardware-dependent; several GB of RAM while running, ~5–10 GB disk). The index is reused by every project on that engine and survives VS Code restarts; it is incremental, so engine updates only re-index what changed.<br><br>
      <strong>Without it:</strong> everything still works — clangd falls back to parsing engine headers per file, which is slower and heavier but fully functional.
    </div>
    <div class="uc-card-btns">
      <button class="uc-btn" data-action="engine-index-build">${ei?.state === 'ready' ? 'Rebuild Engine Index' : 'Build Engine Index'}</button>
      <span class="uc-hint" style="align-self:center">also available under Tools → Build Engine Index</span>
    </div>
  </div>
  <div class="uc-foot">
    ${this.state.ready
      ? '<button class="uc-btn primary" data-action="restart-now">Restart VS Code</button>'
      : '<button class="uc-btn" data-action="skip">Decide later</button>'}
    <span class="uc-hint">Reopen anytime via "UConnect: Open Setup".</span>
  </div>
</div>`;
  }

  /** C++ compiler availability for source builds (platform-aware). */
  private compilerStatus(platform: ReturnType<typeof getPlatform>, engineRoot: string | null): { ok: boolean; detail: string } {
    if (platform.isWindows) {
      if (findVcvars64()) return { ok: true, detail: 'MSVC Build Tools (vcvars64) detected' };
      const clang = whichOnPath('clang++') ?? whichOnPath('clang-cl');
      if (clang) return { ok: false, detail: `${clang} found — but the MSVC "Desktop development with C++" workload is still required for headers/libs` };
      const bundled = engineRoot ? resolveBundledCompiler(engineRoot, platform) : null;
      if (bundled) return { ok: false, detail: 'UE bundled clang found — install "Desktop development with C++" for MSVC headers/libs' };
      return { ok: false, detail: 'not found — install Visual Studio "Desktop development with C++" workload' };
    }
    const cc = whichOnPath('clang++') ?? whichOnPath('g++') ?? whichOnPath('c++');
    if (cc) return { ok: true, detail: cc };
    const bundled = engineRoot ? resolveBundledCompiler(engineRoot, platform) : null;
    if (bundled) return { ok: true, detail: `UE bundled: ${bundled}` };
    return { ok: false, detail: 'not found — install clang or g++' };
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
  .uc-log { margin-top: 14px; max-height: 340px; overflow-y: auto; background: var(--vscode-textCodeBlock-background, rgba(0,0,0,.15)); border-radius: 6px; padding: 10px 12px; font-family: var(--vscode-editor-font-family); font-size: 11px; color: var(--vscode-descriptionForeground); white-space: pre-wrap; word-break: break-all; }
  .uc-log:empty { display: none; }
  .uc-oprog { margin-top: 14px; }
  .uc-oprog-bar { height: 6px; border-radius: 3px; background: var(--vscode-textCodeBlock-background, rgba(0,0,0,.2)); overflow: hidden; }
  .uc-oprog-fill { height: 100%; width: 0%; border-radius: 3px; background: var(--vscode-progressBar-background, #0e70c0); transition: width .3s ease; }
  .uc-oprog-fill.indet { width: 30% !important; animation: uc-slide 1.2s ease-in-out infinite; }
  @keyframes uc-slide { 0% { margin-left: -30%; } 100% { margin-left: 100%; } }
  .uc-oprog-text { margin-top: 5px; font-size: 11.5px; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family); word-break: break-all; }
  .uc-foot { margin-top: 18px; display: flex; align-items: center; gap: 12px; }
  .uc-clean-item { padding: 6px 0; border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,.2)); cursor: pointer; display: block; }
  .uc-clean-item.uc-clean-all { border-bottom: 2px solid var(--vscode-widget-border, rgba(128,128,128,.3)); }
  .uc-clean-item code { font-size: 12px; word-break: break-all; }
  .uc-select { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, rgba(128,128,128,.4)); border-radius: 4px; padding: 4px 8px; font-size: 12px; }
  .uc-select:focus { outline: 1px solid var(--vscode-focusBorder); }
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
  if (!b) return;
  const msg = { type: 'action', id: b.dataset.action };
  if (b.dataset.action === 'clean-confirm') {
    // Post the selected PATHS (not indexes) — immune to any ordering or
    // duplicate-list issues between render and confirm.
    msg.sel = [...document.querySelectorAll('.uc-clean-check')]
      .filter((c) => c.checked)
      .map((c) => c.dataset.path);
  }
  vscode.postMessage(msg);
});
document.addEventListener('change', (ev) => {
  const t = ev.target;
  if (!(t instanceof HTMLElement)) return;
  if (t.id === 'uc-index-workers') {
    vscode.postMessage({ type: 'action', id: 'set-index-workers', sel: parseInt(t.value, 10) });
    return;
  }
  if (t.id === 'uc-engine-index-threads') {
    vscode.postMessage({ type: 'action', id: 'set-engine-index-threads', sel: parseInt(t.value, 10) });
    return;
  }
  const boxes = [...document.querySelectorAll('.uc-clean-check')];
  if (!boxes.length) return;
  if (t.id === 'uc-clean-all') {
    boxes.forEach((c) => { c.checked = t.checked; });
  } else if (t.classList.contains('uc-clean-check')) {
    const all = document.getElementById('uc-clean-all');
    if (all) all.checked = boxes.every((c) => c.checked);
  }
  const del = document.getElementById('uc-clean-del');
  if (del) del.disabled = !boxes.some((c) => c.checked);
});
window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.type === 'html') {
    document.getElementById('uc-app').innerHTML = m.html;
  } else if (m.type === 'progress') {
    const log = document.querySelector('.uc-log');
    if (log) { log.innerHTML += (log.innerHTML ? '<br>' : '') + m.line.replace(/&/g,'&amp;').replace(/</g,'&lt;'); log.scrollTop = log.scrollHeight; }
  } else if (m.type === 'oprog') {
    const bar = document.getElementById('uc-oprog');
    if (bar) {
      const fill = bar.querySelector('.uc-oprog-fill');
      if (fill) {
        if (m.pct === null || m.pct === undefined) { fill.classList.add('indet'); fill.style.width = '30%'; }
        else { fill.classList.remove('indet'); fill.style.width = m.pct + '%'; }
      }
      const txt = bar.querySelector('.uc-oprog-text');
      if (txt) txt.textContent = m.text;
    }
  }
});
vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}

function fmtBytes(n: number): string {
  if (n >= 1073741824) return `${(n / 1073741824).toFixed(1)} GB`;
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${Math.round(n)} B`;
}

function fmtDur(sec: number): string {
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

function diskFreeGb(dir: string): number | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = (fs as any).statfsSync?.(dir);
    if (!s) return null;
    return (s.bavail * s.bsize) / (1024 ** 3);
  } catch {
    return null;
  }
}

/** Shared UConnect data dir — portable tools, managed source, build cache. */
function uconnectDataDir(): string {
  return path.join(os.homedir(), '.local', 'share', 'uconnect');
}

function homeRel(p: string): string {
  const home = os.homedir();
  return p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
}

function dirSizeBytes(p: string): number {
  try {
    const st = fs.statSync(p);
    if (!st.isDirectory()) return st.isFile() ? st.size : 0;
    let total = 0;
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const c = path.join(p, e.name);
      total += e.isDirectory() ? dirSizeBytes(c) : e.isFile() ? fs.statSync(c).size : 0;
    }
    return total;
  } catch {
    return 0;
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
