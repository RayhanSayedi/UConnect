import * as vscode from 'vscode';
import * as path from 'path';
import {
  FEATURED_PARENTS,
  CUSTOM_PARENT,
  ParentClassInfo,
  ProjectModule,
  findModuleForPath,
  generateBasicSourceCode,
  generateClass,
  listProjectModules,
  resolveBaseClassInclude,
  ensureUprojectModule,
  validateClassName,
} from '../unreal/classGen';
import { createLogger } from '../core/logger';

const log = createLogger('classwizard');

export interface ClassWizardDeps {
  getSnapshot: () => { project?: { projectDir: string; name: string; uprojectPath: string } | null; engine?: { rootPath: string; version: string } | null } | null;
  refresh: () => Promise<void>;
  /** Called after files are written (UHT re-analysis, clangd file-change notify). */
  onClassCreated?: (headerPath: string, cppPath: string) => void | Promise<void>;
}

interface WizardParent extends ParentClassInfo {
  id: string;
}

const WIZARD_PARENTS: WizardParent[] = [
  ...FEATURED_PARENTS.map((p, i) => ({ ...p, id: `featured-${i}` })),
  { ...CUSTOM_PARENT, id: 'custom' },
];

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function plainLabel(label: string): string {
  return label.replace(/^\$\([^)]+\)\s*/, '');
}

/**
 * "Add Class" window — the UConnect equivalent of the editor's
 * Add C++ Class dialog, as a dedicated webview panel (not a QuickPick
 * chain). Generates real UE classes via the engine's own templates
 * (see unreal/classGen.ts).
 */
export class ClassWizard {
  private panel: vscode.WebviewPanel | null = null;
  private targetDir = '';
  private modules: ProjectModule[] = [];
  private projectDir = '';
  private projectName = '';
  private uprojectPath = '';
  private engineRoot = '';
  private creating = false;

  constructor(private readonly deps: ClassWizardDeps) {}

  /** Entry point: dirPath = folder the user right-clicked (inside Source). */
  async show(dirPath?: string): Promise<void> {
    const snap = this.deps.getSnapshot();
    const project = snap?.project;
    const engine = snap?.engine;
    if (!project || !engine) {
      vscode.window.showWarningMessage('UConnect: project or engine not resolved.');
      return;
    }

    const sourceRoot = path.join(project.projectDir, 'Source');
    const resolvedDir = path.resolve(dirPath || sourceRoot);
    if (resolvedDir !== sourceRoot && !resolvedDir.startsWith(sourceRoot + path.sep)) {
      vscode.window.showWarningMessage('UConnect: Add Class only works inside the project Source directory.');
      return;
    }

    this.projectDir = project.projectDir;
    this.projectName = project.name;
    this.uprojectPath = project.uprojectPath;
    this.engineRoot = engine.rootPath;
    this.targetDir = resolvedDir;
    this.modules = listProjectModules(project.projectDir);

    if (this.modules.length === 0) {
      // No C++ module yet — offer to create the primary game module like
      // the editor does on first Add Class.
      const create = await vscode.window.showWarningMessage(
        `UConnect: "${project.name}" has no C++ module yet. Create one now (like the editor does on first Add Class)?`,
        'Create Module & Continue', 'Cancel',
      );
      if (create !== 'Create Module & Continue') return;
      try {
        generateBasicSourceCode(project.projectDir, project.name);
        ensureUprojectModule(project.uprojectPath, project.name);
        log.info(`Created basic game module ${project.name}`);
        await this.deps.refresh();
        this.modules = listProjectModules(project.projectDir);
      } catch (e) {
        vscode.window.showErrorMessage(`UConnect: failed to create game module: ${e instanceof Error ? e.message : e}`);
        return;
      }
    }
    if (this.modules.length === 0) {
      vscode.window.showErrorMessage('UConnect: still no C++ module found under Source/.');
      return;
    }

    this.render();
  }

  private render(): void {
    if (this.panel) {
      this.panel.reveal();
      this.panel.webview.html = this.html();
      return;
    }
    this.panel = vscode.window.createWebviewPanel(
      'uconnect.classWizard',
      'UConnect — Add C++ Class',
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    this.panel.webview.html = this.html();
    this.panel.webview.onDidReceiveMessage((msg) => void this.onMessage(msg));
    this.panel.onDidDispose(() => { this.panel = null; this.creating = false; });
  }

  private async onMessage(msg: any): Promise<void> {
    try {
      if (msg?.type === 'create') await this.create(msg);
      else if (msg?.type === 'cancel') this.panel?.dispose();
    } catch (e) {
      log.error('class wizard message failed', e);
      this.postError(e instanceof Error ? e.message : String(e));
    }
  }

  private postError(text: string): void {
    void this.panel?.webview.postMessage({ type: 'error', text });
  }

  private postBusy(busy: boolean, text?: string): void {
    void this.panel?.webview.postMessage({ type: 'busy', busy, text });
  }

  private async create(msg: any): Promise<void> {
    if (this.creating) return;
    const className = String(msg.className ?? '').trim();
    const parentId = String(msg.parentId ?? '');
    const customName = String(msg.customName ?? '').trim();
    const moduleName = String(msg.module ?? '');

    const err = validateClassName(className);
    if (err) { this.postError(err); return; }

    const module = this.modules.find((m) => m.name === moduleName) ?? findModuleForPath(this.targetDir, this.modules) ?? this.modules[0]!;

    // Re-resolve target dir against the chosen module: if the picked folder
    // isn't inside that module, fall back to the module root.
    let targetDir = this.targetDir;
    if (!findModuleForPath(targetDir, [module])) {
      targetDir = module.sourcePath;
    }

    const featured = WIZARD_PARENTS.find((p) => p.id === parentId);
    if (!featured) { this.postError('Choose a parent class.'); return; }

    let parent = featured;
    if (featured.id === 'custom') {
      if (!/^[A-Za-z_]\w*$/.test(customName)) {
        this.postError('Enter a valid C++ class name for the custom base.');
        return;
      }
      const resolved = resolveBaseClassInclude(this.engineRoot, this.projectDir, customName);
      if (!resolved) {
        this.postError(`Could not locate "${customName}" — tried project Source and engine headers.`);
        return;
      }
      if (!resolved.hasUclass) {
        const go = await vscode.window.showWarningMessage(
          `"${resolved.className}" was found at ${resolved.headerPath} but does not appear to be a UCLASS. Use it anyway?`,
          'Use Anyway', 'Cancel',
        );
        if (go !== 'Use Anyway') return;
      }
      parent = { ...CUSTOM_PARENT, id: 'custom', baseClassName: resolved.className, includePath: resolved.includePath };
    }

    this.creating = true;
    this.postBusy(true, 'Generating class…');
    try {
      const result = generateClass({
        engineRoot: this.engineRoot,
        projectDir: this.projectDir,
        projectName: this.projectName,
        module,
        className,
        parent,
        targetDir,
      });
      await this.deps.refresh();
      await this.deps.onClassCreated?.(result.headerPath, result.cppPath);
      this.panel?.dispose();

      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(result.headerPath));
      await vscode.window.showTextDocument(doc, { preview: false });
      vscode.window.showInformationMessage(
        `UConnect: created ${path.basename(result.headerPath)} + ${path.basename(result.cppPath)} in ${module.name}. ` +
        'Build or wait for UHT to generate .generated.h.',
      );
    } catch (e) {
      this.creating = false;
      this.postBusy(false);
      this.postError(e instanceof Error ? e.message : String(e));
    }
  }

  // ── Rendering ────────────────────────────────────────────────────

  private html(): string {
    const nonce = getNonce();
    const relDir = path.relative(this.projectDir, this.targetDir) || '.';
    const moduleOptions = this.modules.map((m) => {
      const sel = findModuleForPath(this.targetDir, [m]) ? ' selected' : '';
      return `<option value="${esc(m.name)}"${sel}>${esc(m.name)} — ${esc(path.relative(this.projectDir, m.sourcePath))}</option>`;
    }).join('');
    const parentOptions = WIZARD_PARENTS.map((p) =>
      `<option value="${p.id}">${esc(plainLabel(p.label))}${p.description ? ` — ${esc(p.description)}` : ''}</option>`
    ).join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 28px; }
  .wrap { max-width: 560px; margin: 0 auto; }
  h2 { font-size: 17px; margin-bottom: 4px; }
  .sub { color: var(--vscode-descriptionForeground); font-size: 12px; margin-bottom: 20px; }
  .field { margin-bottom: 14px; }
  label { display: block; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .5px; color: var(--vscode-descriptionForeground); margin-bottom: 5px; }
  .ro { font-family: var(--vscode-editor-font-family); font-size: 12.5px; padding: 6px 8px; background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.08)); border-radius: 4px; word-break: break-all; }
  select, input[type=text] { width: 100%; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, rgba(128,128,128,.4)); border-radius: 4px; padding: 6px 8px; font-family: var(--vscode-font-family); font-size: 13px; }
  select:focus, input:focus { outline: 1px solid var(--vscode-focusBorder); }
  .hint { font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 4px; }
  .custom-row { display: none; }
  .custom-row.show { display: block; }
  .err { display: none; background: var(--vscode-inputValidation-errorBackground); color: var(--vscode-errorForeground); border-radius: 4px; padding: 8px 10px; font-size: 12px; margin-bottom: 12px; }
  .foot { display: flex; gap: 10px; margin-top: 22px; align-items: center; }
  .btn { background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.15)); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); border: none; border-radius: 4px; padding: 7px 18px; font-size: 13px; cursor: pointer; }
  .btn:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.25)); }
  .btn.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .btn.primary:hover { background: var(--vscode-button-hoverBackground); }
  .btn:disabled { opacity: .5; cursor: default; }
  .spin { display: none; font-size: 12px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<div class="wrap">
  <h2>Add C++ Class</h2>
  <div class="sub">Generates a real Unreal class — same templates the editor uses.</div>
  <div class="err" id="err"></div>

  <div class="field">
    <label>Location</label>
    <div class="ro">${esc(relDir)} <span class="hint" style="display:inline">(header/source placement follows UE Public/Private rules automatically)</span></div>
  </div>

  <div class="field">
    <label for="module">Module</label>
    <select id="module">${moduleOptions}</select>
  </div>

  <div class="field">
    <label for="parent">Parent class</label>
    <select id="parent">${parentOptions}</select>
    <div class="custom-row" id="customRow">
      <input type="text" id="customName" placeholder="C++ class name, e.g. UGameInstance" style="margin-top:6px">
      <div class="hint">Any UCLASS — resolved against project and engine headers.</div>
    </div>
  </div>

  <div class="field">
    <label for="className">Class name <span class="hint" style="display:inline;text-transform:none">(prefix added automatically)</span></label>
    <input type="text" id="className" placeholder="MyNewClass" autofocus>
  </div>

  <div class="foot">
    <button class="btn primary" id="create">Create Class</button>
    <button class="btn" id="cancel">Cancel</button>
    <span class="spin" id="spin">Working…</span>
  </div>
</div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const parent = document.getElementById('parent');
const customRow = document.getElementById('customRow');
parent.addEventListener('change', () => customRow.classList.toggle('show', parent.value === 'custom'));
if (parent.value === 'custom') customRow.classList.add('show');
document.getElementById('create').addEventListener('click', () => {
  vscode.postMessage({
    type: 'create',
    module: document.getElementById('module').value,
    parentId: parent.value,
    customName: document.getElementById('customName').value,
    className: document.getElementById('className').value,
  });
});
document.getElementById('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
document.getElementById('className').addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('create').click(); });
window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.type === 'error') {
    const el = document.getElementById('err');
    el.textContent = m.text; el.style.display = 'block';
    document.getElementById('create').disabled = false;
    document.getElementById('spin').style.display = 'none';
  } else if (m.type === 'busy') {
    document.getElementById('create').disabled = m.busy;
    document.getElementById('spin').style.display = m.busy ? 'inline' : 'none';
    if (m.text) document.getElementById('spin').textContent = m.text;
  }
});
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
