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

/**
 * "Add Class" wizard — the UConnect equivalent of the editor's
 * Add C++ Class dialog. Generates real UE classes via the engine's own
 * templates (see unreal/classGen.ts).
 */
export class ClassWizard {
  constructor(private readonly deps: ClassWizardDeps) {}

  /** Entry point: dirPath = folder the user right-clicked (inside Source). */
  async addClassAtDir(dirPath: string): Promise<void> {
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

    // Modules — create the primary game module when the project has none
    // (mirrors the editor's first-add-code flow).
    let modules = listProjectModules(project.projectDir);
    if (modules.length === 0) {
      const create = await vscode.window.showWarningMessage(
        `UConnect: "${project.name}" has no C++ module yet. Create one now (like the editor does on first Add Class)?`,
        'Create Module & Continue', 'Cancel',
      );
      if (create !== 'Create Module & Continue') return;
      try {
        const created = generateBasicSourceCode(project.projectDir, project.name);
        ensureUprojectModule(project.uprojectPath, project.name);
        log.info(`Created basic game module ${project.name}: ${created.length} files`);
        await this.deps.refresh();
        modules = listProjectModules(project.projectDir);
      } catch (e) {
        vscode.window.showErrorMessage(`UConnect: failed to create game module: ${e instanceof Error ? e.message : e}`);
        return;
      }
    }
    if (modules.length === 0) {
      vscode.window.showErrorMessage('UConnect: still no C++ module found under Source/.');
      return;
    }

    // Module: the one containing the clicked dir, else ask.
    let module = findModuleForPath(resolvedDir, modules);
    let targetDir = resolvedDir;
    if (!module) {
      const pick = await vscode.window.showQuickPick(
        modules.map((m) => ({
          label: m.name,
          description: path.relative(project.projectDir, m.sourcePath),
          module: m,
        })),
        { placeHolder: 'Select the module for the new class' },
      );
      if (!pick) return;
      module = (pick as { module: ProjectModule }).module;
      targetDir = module.sourcePath;
    }

    // Parent class — the same featured list the editor shows.
    const parentPick = await vscode.window.showQuickPick(
      [...FEATURED_PARENTS, CUSTOM_PARENT].map((p) => ({
        label: p.label,
        description: p.description,
        parent: p,
      })),
      { placeHolder: `Add C++ Class to ${module.name} — choose parent class` },
    );
    if (!parentPick) return;
    const featured = (parentPick as { parent: ParentClassInfo }).parent;

    let parent = featured;
    if (featured === CUSTOM_PARENT) {
      const typed = await vscode.window.showInputBox({
        title: 'Custom base class',
        prompt: 'Enter the C++ name of any UCLASS to derive from (e.g. UGameInstance, UUserWidget, another project class).',
        placeHolder: 'UGameInstance',
        validateInput: (v) => (/^[A-Za-z_]\w*$/.test(v.trim()) ? null : 'Enter a valid C++ class name'),
      });
      if (!typed) return;
      const resolved = resolveBaseClassInclude(engine.rootPath, project.projectDir, typed);
      if (!resolved) {
        vscode.window.showErrorMessage(
          `UConnect: could not locate "${typed}" — tried project Source and engine headers. ` +
          'Pick a featured class or check the name.',
        );
        return;
      }
      if (!resolved.hasUclass) {
        const go = await vscode.window.showWarningMessage(
          `"${resolved.className}" was found at ${resolved.headerPath} but does not appear to be a UCLASS. Use it anyway?`,
          'Use Anyway', 'Cancel',
        );
        if (go !== 'Use Anyway') return;
      }
      parent = {
        ...CUSTOM_PARENT,
        baseClassName: resolved.className,
        includePath: resolved.includePath,
      };
    }

    // Class name (without prefix — the generator adds A/U/F/S/I as UE does).
    const name = await vscode.window.showInputBox({
      title: 'Add C++ Class',
      prompt: `Class name for ${parent.label.replace(/^\$\([^)]+\)\s*/, '')} — prefix is added automatically.`,
      placeHolder: 'MyNewClass',
      validateInput: (v) => validateClassName(v.trim()),
    });
    if (!name) return;

    try {
      const result = generateClass({
        engineRoot: engine.rootPath,
        projectDir: project.projectDir,
        projectName: project.name,
        module,
        className: name.trim(),
        parent,
        targetDir,
      });
      await this.deps.refresh();
      await this.deps.onClassCreated?.(result.headerPath, result.cppPath);

      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(result.headerPath));
      await vscode.window.showTextDocument(doc, { preview: false });
      vscode.window.showInformationMessage(
        `UConnect: created class — ${path.basename(result.headerPath)} + ${path.basename(result.cppPath)} in ${module.name}. ` +
        'Build or wait for UHT to generate .generated.h.',
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error('class generation failed', e);
      vscode.window.showErrorMessage(`UConnect: failed to create class: ${msg}`);
    }
  }
}
