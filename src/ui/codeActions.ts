import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { EnvSnapshot } from '../core/types';
import { Logger } from '../core/logger';
import { DeclarationIndex, DeclInfo } from '../unreal/declarationIndex';
import { headerIncludePath } from '../unreal/includePaths';
import { includeInsertLine } from './autoInclude';
import { addModuleToBuildCs, enablePluginInUproject, findBuildCsPath, readUproject } from '../unreal/projectFiles';
import { SPECIFIER_NAMES, suggestSpecifiers } from '../unreal/specifiers';

const log = new Logger('ui.codeactions');

// clangd reports unknown types two ways (LSP capitalizes the first letter):
//   "Unknown type name 'X'"                   — type position
//   "use of undeclared identifier 'X'"        — template args / other contexts
// The second form also fires for variables/functions, so we only treat
// UE-type-looking identifiers (U/A/F/E/I prefix + uppercase) as types there.
export const UNKNOWN_TYPE_RE = /unknown type name '([A-Za-z_]\w*)'/i;
export const UNDECLARED_RE = /use of undeclared identifier '([A-Za-z_]\w*)'/i;
export const UE_TYPE_RE = /^[UAFEI][A-Z]/;

const SEARCH_TIMEOUT_MS = 15000;

interface Ctx {
  getSnapshot(): EnvSnapshot | null;
  getDeclIndex(): DeclarationIndex;
}

/** Full-document range for a file (works whether or not it's open). */
async function fullFileRange(uri: vscode.Uri): Promise<vscode.Range> {
  const doc = await vscode.workspace.openTextDocument(uri);
  const last = doc.lineAt(doc.lineCount - 1);
  return new vscode.Range(0, 0, doc.lineCount - 1, last.text.length);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
}

/**
 * Provides UE-aware quick fixes for clangd diagnostics:
 *  - "Forward declare X" for unknown-type/undeclared-identifier errors.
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
    const diags = context.diagnostics;

    // Provider is registered for all files — only handle C/C++-ish sources.
    if (!/\.(h|hh|hpp|hxx|c|cc|cpp|cxx|m|mm|inl|ixx)$/i.test(document.fileName)) {
      return actions;
    }
    log.info(`UE quick-fix invoked: ${document.fileName} — ${diags.length} diagnostic(s) in context: ${diags.map((d) => d.message.slice(0, 80)).join(' | ')}`);

    // UConnect's own specifier diagnostics → "did you mean" replacements.
    for (const diag of diags) {
      actions.push(...this.specifierFixes(document, diag));
    }
    if (actions.length > 0) return actions;

    const candidates: Array<{ typeName: string; diag: vscode.Diagnostic }> = [];
    for (const diag of diags) {
      let typeName: string | null = null;
      const m1 = UNKNOWN_TYPE_RE.exec(diag.message);
      if (m1) {
        typeName = m1[1]!;
      } else {
        const m2 = UNDECLARED_RE.exec(diag.message);
        // Only treat UE-type-looking identifiers as types in this form.
        if (m2 && UE_TYPE_RE.test(m2[1]!)) typeName = m2[1]!;
      }
      if (!typeName || seen.has(typeName)) continue;
      seen.add(typeName);
      candidates.push({ typeName, diag });
    }
    if (candidates.length === 0) return actions;

    log.info(`UE quick-fix: ${candidates.length} candidate type(s): ${candidates.map((c) => c.typeName).join(', ')}`);

    // Forward-declare actions don't need the search — emit them immediately.
    for (const { typeName, diag } of candidates) {
      const fwd = this.forwardDeclare(document, typeName, diag);
      if (fwd) actions.push(fwd);
    }

    // Resolve all candidate types. The declaration index is persisted and
    // warm after first build; ensure() covers the cold-scan case.
    let indexReady = false;
    try {
      await withTimeout(this.ctx.getDeclIndex().ensure(), SEARCH_TIMEOUT_MS);
      indexReady = true;
    } catch (e) {
      log.warn('Declaration index unavailable for quick fixes', e);
    }

    const searches = indexReady
      ? candidates.map(({ typeName }) => {
          try {
            return this.ctx.getDeclIndex().find(typeName);
          } catch {
            return null;
          }
        })
      : candidates.map(() => null);

    for (let i = 0; i < candidates.length; i++) {
      const loc = searches[i];
      if (!loc) continue;
      try {
        actions.push(...(await this.moduleActions(document, candidates[i]!.typeName, loc, snapshot, candidates[i]!.diag)));
      } catch (e) {
        // One bad resolution must not lose the other candidates' actions.
        log.warn(`module actions failed for ${candidates[i]!.typeName}`, e);
      }
    }
    log.info(`UE quick-fix: returning ${actions.length} action(s)`);
    return actions;
  }

  /** "Did you mean X?" fixes for unknown/incomplete UE specifier diagnostics. */
  private specifierFixes(document: vscode.TextDocument, diag: vscode.Diagnostic): vscode.CodeAction[] {
    const code = typeof diag.code === 'string' ? diag.code : '';
    if (!code.startsWith('specifier:')) return [];
    const [, macro, name] = code.split(':');
    if (!macro || !name) return [];

    const suggestions = suggestSpecifiers(macro, name);
    return suggestions.map((s, idx) => {
      const action = new vscode.CodeAction(`Did you mean '${s}'?`, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [diag];
      if (idx === 0) action.isPreferred = true;
      action.edit = new vscode.WorkspaceEdit();
      action.edit.replace(document.uri, diag.range, s);
      return action;
    });
  }

  /** Insert `class X;` after the last #include (skipped if already declared). */
  private forwardDeclare(document: vscode.TextDocument, typeName: string, diag: vscode.Diagnostic): vscode.CodeAction | null {
    const decl = `class ${typeName};`;
    if (document.getText().includes(decl)) return null;

    // Group with existing forward declarations when present (e.g. a second
    // `class X;` fix should land right under the first, not after a blank).
    const fwdRe = /^\s*(?:class|struct)\s+[A-Za-z_]\w*\s*;/;
    let lastFwd = -1;
    const max = Math.min(document.lineCount, 200);
    for (let i = 0; i < max; i++) {
      if (fwdRe.test(document.lineAt(i).text)) lastFwd = i;
    }
    let insertLine: number;
    let prefix: string;
    if (lastFwd >= 0) {
      insertLine = lastFwd + 1;
      prefix = '';
    } else {
      // After the last #include of any kind — .generated.h stays the last
      // include, and declarations belong below the whole include block.
      insertLine = 0;
      for (let i = 0; i < max; i++) {
        if (document.lineAt(i).text.trimStart().startsWith('#include')) insertLine = i + 1;
      }
      prefix = insertLine > 0 ? '\n' : '';
    }
    // Blank line after the declaration when the next line isn't already blank.
    const nextBlank = insertLine >= document.lineCount || document.lineAt(insertLine).text.trim() === '';
    const suffix = nextBlank ? '' : '\n';

    const action = new vscode.CodeAction(`Forward declare ${typeName}`, vscode.CodeActionKind.QuickFix);
    action.diagnostics = [diag];
    action.edit = new vscode.WorkspaceEdit();
    action.edit.insert(document.uri, new vscode.Position(insertLine, 0), `${prefix}${decl}\n${suffix}`);
    return action;
  }

  private async moduleActions(
    document: vscode.TextDocument,
    typeName: string,
    loc: DeclInfo,
    snapshot: EnvSnapshot | null,
    diag: vscode.Diagnostic,
  ): Promise<vscode.CodeAction[]> {
    const actions: vscode.CodeAction[] = [];
    const projectDir = snapshot?.project?.projectDir;

    // Correct include for this type — inserted before .generated.h.
    const include = `#include "${headerIncludePath(loc.headerPath)}"`;
    if (!document.getText().includes(include)) {
      const addInclude = new vscode.CodeAction(`Add ${include}`, vscode.CodeActionKind.QuickFix);
      addInclude.diagnostics = [diag];
      // Preferred fix — VS Code's only ordering/default lever; auto-import
      // is the most useful default when hunting the right header.
      addInclude.isPreferred = true;
      addInclude.edit = new vscode.WorkspaceEdit();
      addInclude.edit.insert(document.uri, new vscode.Position(includeInsertLine(document), 0), `${include}\n`);
      actions.push(addInclude);
    }

    const openHeader = new vscode.CodeAction(
      `Open ${path.basename(loc.headerPath)}`,
      vscode.CodeActionKind.QuickFix,
    );
    openHeader.diagnostics = [diag];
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
          action.diagnostics = [diag];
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
          action.diagnostics = [diag];
          action.edit = new vscode.WorkspaceEdit();
          action.edit.replace(vscode.Uri.file(buildCsPath), await fullFileRange(vscode.Uri.file(buildCsPath)), next);
          actions.push(action);
        }
      }
    }

    return actions;
  }
}
