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
import { buildClassCatalog, CatalogEntry } from '../unreal/classCatalog';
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
 *
 * Parent picker: search box + tabbed box — "Common" (featured classes,
 * same list the editor shows) and "All classes" (every UCLASS in the
 * engine hierarchy, lazily built tree). Typing in the search box
 * auto-switches to the All tab with filtered results.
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
  private catalog: CatalogEntry[] | null = null;
  private catalogBuilding = false;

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
    this.catalog = null;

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
    void this.loadCatalog();
  }

  /** Build the class catalog in the background and push it to the webview. */
  private async loadCatalog(): Promise<void> {
    if (this.catalogBuilding) return;
    this.catalogBuilding = true;
    try {
      const entries = await buildClassCatalog({
        engineRoot: this.engineRoot,
        projectDir: this.projectDir,
      });
      this.catalog = entries;
      void this.panel?.webview.postMessage({
        type: 'catalog',
        entries: entries.map((e) => ({ n: e.name, b: e.base, i: e.includePath })),
      });
    } catch (e) {
      log.error('class catalog build failed', e);
      void this.panel?.webview.postMessage({
        type: 'catalog-error',
        text: e instanceof Error ? e.message : String(e),
      });
    } finally {
      this.catalogBuilding = false;
    }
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
    this.panel.onDidDispose(() => { this.panel = null; this.creating = false; this.catalogBuilding = false; });
  }

  private async onMessage(msg: any): Promise<void> {
    try {
      if (msg?.type === 'create') await this.create(msg);
      else if (msg?.type === 'cancel') this.panel?.dispose();
      else if (msg?.type === 'retry-catalog') void this.loadCatalog();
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

  /** Resolve the webview's parent selection into a ParentClassInfo. */
  private parentFromMessage(msg: any): (ParentClassInfo & { id?: string }) | 'invalid' {
    const kind = String(msg.parentKind ?? '');
    if (kind === 'featured') {
      return WIZARD_PARENTS.find((p) => p.id === String(msg.parentId ?? '')) ?? 'invalid';
    }
    if (kind === 'catalog') {
      const idx = Number(msg.catalogIndex);
      const entry = this.catalog?.[idx];
      if (!entry) return 'invalid';
      return {
        label: entry.name,
        classType: 'UObject',
        baseClassName: entry.name,
        includePath: entry.includePath,
        templateStem: 'UObjectClass',
      };
    }
    return 'invalid';
  }

  private async create(msg: any): Promise<void> {
    if (this.creating) return;
    const className = String(msg.className ?? '').trim();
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

    const resolvedParent = this.parentFromMessage(msg);
    if (resolvedParent === 'invalid' || resolvedParent === null) {
      this.postError('Choose a parent class.');
      return;
    }
    let parent = resolvedParent;

    if (parent.id === 'custom') {
      const customName = String(msg.customName ?? '').trim();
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
    const featuredRows = WIZARD_PARENTS.map((p) => {
      const label = esc(plainLabel(p.label));
      const desc = p.description ? `<span class="desc">${esc(p.description)}</span>` : '';
      return `<div class="prow" data-kind="featured" data-id="${esc(p.id)}"><span class="pname">${label}</span>${desc}</div>`;
    }).join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 28px; }
  .wrap { max-width: 640px; margin: 0 auto; }
  h2 { font-size: 17px; margin-bottom: 4px; }
  .sub { color: var(--vscode-descriptionForeground); font-size: 12px; margin-bottom: 20px; }
  .field { margin-bottom: 14px; }
  label { display: block; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .5px; color: var(--vscode-descriptionForeground); margin-bottom: 5px; }
  .ro { font-family: var(--vscode-editor-font-family); font-size: 12.5px; padding: 6px 8px; background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.08)); border-radius: 4px; word-break: break-all; }
  select, input[type=text] { width: 100%; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, rgba(128,128,128,.4)); border-radius: 4px; padding: 6px 8px; font-family: var(--vscode-font-family); font-size: 13px; }
  select:focus, input:focus { outline: 1px solid var(--vscode-focusBorder); }
  .hint { font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 4px; }
  .err { display: none; background: var(--vscode-inputValidation-errorBackground); color: var(--vscode-errorForeground); border-radius: 4px; padding: 8px 10px; font-size: 12px; margin-bottom: 12px; }
  .foot { display: flex; gap: 10px; margin-top: 22px; align-items: center; }
  .btn { background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.15)); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); border: none; border-radius: 4px; padding: 7px 18px; font-size: 13px; cursor: pointer; }
  .btn:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.25)); }
  .btn.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .btn.primary:hover { background: var(--vscode-button-hoverBackground); }
  .btn:disabled { opacity: .5; cursor: default; }
  .spin { display: none; font-size: 12px; color: var(--vscode-descriptionForeground); }

  /* ── Parent picker ─────────────────────────────────────────── */
  #parentSearch { margin-bottom: 8px; }
  .tabs { display: flex; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.3)); margin-bottom: 0; }
  .tab { padding: 6px 14px; font-size: 12px; cursor: pointer; color: var(--vscode-descriptionForeground); border-bottom: 2px solid transparent; user-select: none; }
  .tab:hover { color: var(--vscode-foreground); }
  .tab.active { color: var(--vscode-foreground); border-bottom-color: var(--vscode-focusBorder); font-weight: 600; }
  .tab .count { opacity: .7; font-weight: 400; }
  .pbox { border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35)); border-top: none; border-radius: 0 0 4px 4px; max-height: 300px; overflow-y: auto; background: var(--vscode-sideBar-background, var(--vscode-editor-background)); }
  .pbox .empty { padding: 18px; text-align: center; color: var(--vscode-descriptionForeground); font-size: 12px; }
  .prow { padding: 6px 10px; cursor: pointer; display: flex; flex-direction: column; }
  .prow:hover { background: var(--vscode-list-hoverBackground); }
  .prow.sel { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .prow .pname { font-size: 13px; }
  .prow .desc { font-size: 11px; opacity: .75; margin-top: 1px; }
  .trow { display: flex; align-items: center; padding: 3px 6px; cursor: pointer; white-space: nowrap; }
  .trow:hover { background: var(--vscode-list-hoverBackground); }
  .tname.sel { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .tarrow { width: 16px; text-align: center; color: var(--vscode-descriptionForeground); font-size: 10px; flex: none; }
  .tname { padding: 1px 6px; border-radius: 3px; font-size: 12.5px; }
  .tname:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,.2)); }
  .tbase { font-size: 10.5px; color: var(--vscode-descriptionForeground); margin-left: 8px; }
  .kids { display: none; }
  .kids.open { display: block; }
  .custom-row { display: none; margin-top: 8px; }
  .custom-row.show { display: block; }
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
    <label for="parentSearch">Parent class</label>
    <input type="text" id="parentSearch" placeholder="Search classes… (e.g. Character, Widget, Damage)">
    <div class="tabs">
      <div class="tab active" id="tabCommon">Common</div>
      <div class="tab" id="tabAll">All classes <span class="count" id="allCount"></span></div>
    </div>
    <div class="pbox" id="pboxCommon">${featuredRows}</div>
    <div class="pbox" id="pboxAll" style="display:none"></div>
    <div class="custom-row" id="customRow">
      <input type="text" id="customName" placeholder="C++ class name, e.g. UGameInstance" style="margin-top:6px">
      <div class="hint">Any UCLASS — resolved against project and engine headers.</div>
    </div>
    <div class="hint" id="selHint">No parent selected — pick one above.</div>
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
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// ── Selection state ──────────────────────────────────────────────
let selected = null; // {kind:'featured',id} | {kind:'catalog',index}
const selHint = $('selHint');
function choose(sel, label, el) {
  selected = sel;
  selHint.textContent = sel ? ('Parent: ' + label) : 'No parent selected — pick one above.';
  document.querySelectorAll('.prow.sel').forEach((x) => x.classList.remove('sel'));
  document.querySelectorAll('.tname.sel').forEach((x) => x.classList.remove('sel'));
  if (el) el.classList.add('sel');
  $('customRow').classList.toggle('show', sel && sel.kind === 'featured' && sel.id === 'custom');
}

// ── Catalog (All classes tab) ────────────────────────────────────
let catalog = null;       // {entries:[{n,b,i}], byName:Map, kids:Map}
let catalogState = 'loading'; // loading | ready | error

function buildIndex(entries) {
  const byName = new Map();
  const kids = new Map();
  entries.forEach((e, idx) => byName.set(e.n, idx));
  entries.forEach((e) => {
    const parent = e.b && byName.has(e.b) ? e.b : '(root)';
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(e.n);
  });
  for (const list of kids.values()) list.sort();
  return { entries, byName, kids };
}

// ── Tab switching ────────────────────────────────────────────────
let activeTab = 'common';
function switchTab(tab) {
  activeTab = tab;
  $('tabCommon').classList.toggle('active', tab === 'common');
  $('tabAll').classList.toggle('active', tab === 'all');
  $('pboxCommon').style.display = tab === 'common' ? '' : 'none';
  $('pboxAll').style.display = tab === 'all' ? '' : 'none';
  if (tab === 'all') renderAll();
}
$('tabCommon').addEventListener('click', () => { if (!$('parentSearch').value.trim()) switchTab('common'); });
$('tabAll').addEventListener('click', () => switchTab('all'));

// ── All tab: tree + search results ───────────────────────────────
function nodeHtml(name, depth) {
  const idx = catalog.byName.get(name);
  const e = catalog.entries[idx];
  const hasKids = catalog.kids.has(name) && catalog.kids.get(name).length > 0;
  const arrow = hasKids ? '<span class="tarrow">▸</span>' : '<span class="tarrow"></span>';
  const base = e.b ? '<span class="tbase">: ' + esc(e.b) + '</span>' : '';
  return '<div class="tnode" data-name="' + esc(name) + '">' +
    '<div class="trow" style="padding-left:' + (6 + depth * 18) + 'px">' + arrow +
    '<span class="tname">' + esc(name) + '</span>' + base + '</div>' +
    '<div class="kids"></div></div>';
}

function renderChildren(container, parentName, depth) {
  const names = catalog.kids.get(parentName) || [];
  for (const child of names) {
    const tmp = document.createElement('div');
    tmp.innerHTML = nodeHtml(child, depth);
    const node = tmp.firstElementChild;
    container.appendChild(node);
    bindNode(node, depth);
  }
}

function bindNode(nodeEl, depth) {
  const name = nodeEl.dataset.name;
  const kids = nodeEl.querySelector('.kids');
  const arrow = nodeEl.querySelector('.tarrow');
  const tname = nodeEl.querySelector('.tname');
  tname.addEventListener('click', () => {
    const idx = catalog.byName.get(name);
    choose({ kind: 'catalog', index: idx }, name, tname);
  });
  arrow.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleNode(nodeEl, kids, arrow, depth);
  });
}

function toggleNode(nodeEl, kids, arrow, depth) {
  const name = nodeEl.dataset.name;
  const open = kids.classList.toggle('open');
  arrow.textContent = open ? '▾' : '▸';
  if (open && kids.childElementCount === 0) renderChildren(kids, name, depth + 1);
}

function renderAll() {
  const box = $('pboxAll');
  const q = $('parentSearch').value.trim().toLowerCase();
  if (catalogState === 'loading') {
    box.innerHTML = '<div class="empty">Indexing engine classes…</div>';
    return;
  }
  if (catalogState === 'error') {
    box.innerHTML = '<div class="empty">Catalog failed to build. <a href="#" id="retryCat">Retry</a></div>';
    $('retryCat')?.addEventListener('click', (e) => { e.preventDefault(); catalogState = 'loading'; vscode.postMessage({ type: 'retry-catalog' }); });
    return;
  }
  if (!catalog) { box.innerHTML = '<div class="empty">No catalog.</div>'; return; }
  box.innerHTML = '';
  if (q) {
    // Flat filtered list.
    const matches = catalog.entries
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => e.n.toLowerCase().includes(q))
      .sort((a, b) => a.e.n.localeCompare(b.e.n))
      .slice(0, 500);
    if (!matches.length) { box.innerHTML = '<div class="empty">No classes match "' + esc(q) + '"</div>'; return; }
    for (const { e, i } of matches) {
      const row = document.createElement('div');
      row.className = 'prow';
      row.innerHTML = '<span class="pname">' + esc(e.n) + '</span>' + (e.b ? '<span class="desc">' + esc(e.b) + '</span>' : '');
      row.addEventListener('click', () => choose({ kind: 'catalog', index: i }, e.n, row));
      box.appendChild(row);
    }
    if (catalog.entries.filter((e) => e.n.toLowerCase().includes(q)).length > 500)
      box.insertAdjacentHTML('beforeend', '<div class="empty">Showing first 500 matches — refine the search.</div>');
    return;
  }
  // Tree: UObject subtree first, then orphans (base not in catalog).
  const roots = [];
  if (catalog.byName.has('UObject')) roots.push('UObject');
  for (const n of (catalog.kids.get('(root)') || [])) {
    if (!roots.includes(n)) roots.push(n);
  }
  for (const name of roots) {
    const tmp = document.createElement('div');
    tmp.innerHTML = nodeHtml(name, 0);
    const node = tmp.firstElementChild;
    box.appendChild(node);
    bindNode(node, 0);
    // Auto-expand the top level so the tree is explorable.
    const kids = node.querySelector('.kids');
    const arrow = node.querySelector('.tarrow');
    kids.classList.add('open');
    arrow.textContent = '▾';
    renderChildren(kids, name, 1);
  }
}

// ── Search box: typing auto-switches to All tab ──────────────────
$('parentSearch').addEventListener('input', () => {
  const q = $('parentSearch').value.trim();
  if (q) switchTab('all');
  else if (activeTab === 'all') renderAll();
});

// ── Messages from host ───────────────────────────────────────────
window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.type === 'catalog') {
    catalog = buildIndex(m.entries);
    catalogState = 'ready';
    $('allCount').textContent = '(' + catalog.entries.length + ')';
    if (activeTab === 'all') renderAll();
  } else if (m.type === 'catalog-error') {
    catalogState = 'error';
    if (activeTab === 'all') renderAll();
  } else if (m.type === 'error') {
    const el = $('err');
    el.textContent = m.text; el.style.display = 'block';
    $('create').disabled = false;
    $('spin').style.display = 'none';
  } else if (m.type === 'busy') {
    $('create').disabled = m.busy;
    $('spin').style.display = m.busy ? 'inline' : 'none';
    if (m.text) $('spin').textContent = m.text;
  }
});

// ── Common tab rows ──────────────────────────────────────────────
document.querySelectorAll('#pboxCommon .prow').forEach((el) => {
  el.addEventListener('click', () => {
    choose({ kind: 'featured', id: el.dataset.id }, el.querySelector('.pname').textContent, el);
  });
});

$('create').addEventListener('click', () => {
  if (!selected) { $('err').textContent = 'Choose a parent class first.'; $('err').style.display = 'block'; return; }
  const msg = {
    type: 'create',
    module: $('module').value,
    parentKind: selected.kind === 'catalog' ? 'catalog' : 'featured',
    parentId: selected.kind === 'featured' ? selected.id : undefined,
    catalogIndex: selected.kind === 'catalog' ? selected.index : undefined,
    customName: $('customName').value,
    className: $('className').value,
  };
  vscode.postMessage(msg);
});
$('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
$('className').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('create').click(); });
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
