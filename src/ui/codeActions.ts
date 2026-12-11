import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { EnvSnapshot } from '../core/types';
import { Logger } from '../core/logger';
import { EngineSymbolSearch, SymbolLocation } from '../unreal/symbolSearch';
import { addModuleToBuildCs, enablePluginInUproject, findBuildCsPath, readUproject } from '../unreal/projectFiles';

const log = new Logger('ui.codeactions');

const UNKNOWN_TYPE_RE = /unknown type name '([A-Za-z_]\w*)'/;

interface Ctx {
  getSnapshot(): EnvSnapshot | null;
  getSymbolSearch(): EngineSymbolSearch;
}

/** Full-document range for a file (works whether or not it's open). */
async function fullFileRange(uri: vscode.Uri): Promise<vscode.Range> {
  const doc = await vscode.workspace.openTextDocument(uri);
  const last = doc.lineAt(doc.lineCount - 1);
  return new vscode.Range(0, 0, doc.lineCount - 1, last.text.length);
}

/**
 * Provides UE-aware quick fixes for clangd diagnostics:
 *  - "Forward declare X" for unknown-type-name errors (pointer/reference use).
 *  - "Add module to .Build.cs" when the type lives in an engine module that
 *    isn't a dependency of the project's module.
 *  - "Enable plugin" when the type lives in a disabled engine plugin.
 */
export class UConnectCodeActionProvider implements vscode.CodeActionProvider {
  constructor(private readonly ctx: Ctx) {}

  async provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range,
    context: vscode.CodeActionContext,
    _token: vscode.CancellationToken,
  ): Promise<vscode.CodeAction[]> {
    const actions: vscode.CodeAction[] = [];
    const seen = new Set<string>();
    const snapshot = this.ctx.getSnapshot();
    const projectDir = snapshot?.project?.projectDir ?? null;

    for (const diag of context.diagnostics) {
      const m = UNKNOWN_TYPE_RE.exec(diag.message);
      if (!m) continue;
      const typeName = m[1]!;
      if (seen.has(typeName)) continue;
      seen.add(typeName);

      const fwd = this.forwardDeclare(document, typeName);
      if (fwd) actions.push(fwd);

      try {
        const loc = await this.ctx.getSymbolSearch().find(typeName, projectDir);
        if (loc?.engineOwned) {
          actions.push(...(await this.moduleActions(typeName, loc, snapshot)));
        }
      } catch (e) {
        log.warn(`symbol search failed for ${typeName}`, e);
      }
    }
    return actions;
  }

  /** Insert `class X;` after the last #include (skipped if already declared). */
  private forwardDeclare(document: vscode.TextDocument, typeName: string): vscode.CodeAction | null {
    const decl = `class ${typeName};`;
    if (document.getText().includes(decl)) return null;

    let lastInclude = -1;
    const max = Math.min(document.lineCount, 100);
    for (let i = 0; i < max; i++) {
      if (document.lineAt(i).text.trimStart().startsWith('#include')) lastInclude = i;
    }
    const insertLine = lastInclude >= 0 ? lastInclude + 1 : 0;

    const action = new vscode.CodeAction(`Forward declare ${typeName}`, vscode.CodeActionKind.QuickFix);
    action.diagnostics = [];
    action.edit = new vscode.WorkspaceEdit();
    action.edit.insert(document.uri, new vscode.Position(insertLine, 0), `${decl}\n`);
    return action;
  }

  private async moduleActions(
    typeName: string,
    loc: SymbolLocation,
    snapshot: EnvSnapshot | null,
  ): Promise<vscode.CodeAction[]> {
    const actions: vscode.CodeAction[] = [];
    const projectDir = snapshot?.project?.projectDir;

    const openHeader = new vscode.CodeAction(
      `Open ${path.basename(loc.headerPath)}`,
      vscode.CodeActionKind.QuickFix,
    );
    openHeader.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(loc.headerPath)] };
    actions.push(openHeader);

    if (!loc.moduleName || !projectDir || !snapshot?.project?.name) return actions;

    const moduleName = loc.moduleName;
    const projectName = snapshot.project.name;
    const buildCsPath = findBuildCsPath(projectDir, projectName);
    const uprojectPath = path.join(projectDir, `${projectName}.uproject`);

    // Plugin dependency: offer to enable it when the plugin exists but is off.
    if (loc.pluginName) {
      const info = readUproject(uprojectPath);
      const enabled = info?.plugins.some((p) => p.Name === loc.pluginName && p.Enabled !== false) ?? false;
      if (!enabled && info) {
        const next = enablePluginInUproject(uprojectPath, loc.pluginName);
        if (next !== null) {
          const action = new vscode.CodeAction(
            `Enable '${loc.pluginName}' plugin in ${projectName}.uproject`,
            vscode.CodeActionKind.QuickFix,
          );
          action.edit = new vscode.WorkspaceEdit();
          action.edit.replace(vscode.Uri.file(uprojectPath), await fullFileRange(vscode.Uri.file(uprojectPath)), next);
          actions.push(action);
        }
      }
    }

    // Module dependency: offer to add the owning module to the Build.cs.
    if (buildCsPath) {
      const current = fs.readFileSync(buildCsPath, 'utf8');
      if (!current.includes(`"${moduleName}"`)) {
        const next = addModuleToBuildCs(current, moduleName, 'Public');
        if (next !== null) {
          const action = new vscode.CodeAction(
            `Add '${moduleName}' to PublicDependencyModuleNames (${path.basename(buildCsPath)})`,
            vscode.CodeActionKind.QuickFix,
          );
          action.edit = new vscode.WorkspaceEdit();
          action.edit.replace(vscode.Uri.file(buildCsPath), await fullFileRange(vscode.Uri.file(buildCsPath)), next);
          actions.push(action);
        }
      }
    }

    return actions;
  }
}
