import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { EnvSnapshot } from '../core/types';
import { Logger } from '../core/logger';
import { headerIncludePath } from '../unreal/includePaths';
import { deriveModuleAndPlugin } from '../unreal/symbolSearch';
import {
  addModuleToBuildCs,
  buildCsDependencies,
  enablePluginInUproject,
  findBuildCsPath,
  readUproject,
} from '../unreal/projectFiles';

const log = new Logger('ui.autoinclude');

export interface TypeCompletionInfo {
  /** Document the completion was accepted in. */
  uri: string;
  /** Inserted type name. */
  name: string;
  /** Absolute path of the header declaring the type. */
  headerPath: string;
}

interface Ctx {
  getSnapshot(): EnvSnapshot | null;
}

/** Full-document range (works for unopened files too). */
async function fullFileRange(uri: vscode.Uri): Promise<vscode.Range> {
  const doc = await vscode.workspace.openTextDocument(uri);
  const last = doc.lineAt(doc.lineCount - 1);
  return new vscode.Range(0, 0, doc.lineCount - 1, last.text.length);
}

/**
 * Rider-style auto-import: after accepting a declaration-index completion,
 * insert `#include "Path/To/Header.h"` — before the `.generated.h` include
 * (which must stay last) or after the last regular include.
 * When the owning module/plugin isn't usable yet, offer to fix
 * .Build.cs/.uproject in the same edit.
 */
/**
 * Line index at which a new #include should be inserted: after the last
 * non-.generated.h include, or before a lone .generated.h, or line 0.
 * `.generated.h` must remain the last include in UE headers.
 */
export function includeInsertLine(doc: vscode.TextDocument): number {
  let insertLine = 0;
  let sawGenerated = -1;
  for (let i = 0; i < doc.lineCount; i++) {
    const t = doc.lineAt(i).text.trim();
    if (!t.startsWith('#include')) continue;
    if (/\.generated\.h"?\s*$/.test(t)) {
      if (sawGenerated === -1) sawGenerated = i;
    } else {
      insertLine = i + 1;
    }
  }
  if (insertLine === 0 && sawGenerated >= 0) insertLine = sawGenerated;
  return insertLine;
}

export async function applyTypeCompletion(info: TypeCompletionInfo, ctx: Ctx): Promise<void> {
  const uri = vscode.Uri.parse(info.uri);
  const doc = await vscode.workspace.openTextDocument(uri);
  const include = `#include "${headerIncludePath(info.headerPath)}"`;

  // Already included — nothing to do.
  if (doc.getText().includes(include)) return;

  const insertLine = includeInsertLine(doc);

  const includeEdit = new vscode.WorkspaceEdit();
  includeEdit.insert(uri, new vscode.Position(insertLine, 0), `${include}\n`);

  const snapshot = ctx.getSnapshot();
  const project = snapshot?.project;
  const engineRoot = snapshot?.engine?.rootPath ?? null;
  const { moduleName, pluginName } = deriveModuleAndPlugin(info.headerPath);
  const engineOwned = engineRoot !== null && info.headerPath.startsWith(engineRoot);

  // What extra project-file edits are needed for this include to build?
  const edits: vscode.WorkspaceEdit[] = [];
  let missingModule: string | null = null;
  let missingPlugin: string | null = null;

  if (project && engineOwned && moduleName && moduleName !== project.name) {
    const buildCsPath = findBuildCsPath(project.projectDir, project.name);
    if (buildCsPath) {
      const content = fs.readFileSync(buildCsPath, 'utf8');
      if (!buildCsDependencies(content).has(moduleName)) {
        missingModule = moduleName;
      }
    }
  }
  if (project && engineRoot && pluginName) {
    const uprojectPath = path.join(project.projectDir, `${project.name}.uproject`);
    const infoU = readUproject(uprojectPath);
    const enabled = infoU?.plugins.some((p) => p.Name === pluginName && p.Enabled !== false) ?? false;
    if (!enabled && pluginDirExists(engineRoot, pluginName)) {
      missingPlugin = pluginName;
    }
  }

  const applyIncludeOnly = async () => {
    const edit = new vscode.WorkspaceEdit();
    edit.insert(uri, new vscode.Position(insertLine, 0), `${include}\n`);
    await vscode.workspace.applyEdit(edit);
  };

  if (!missingModule && !missingPlugin) {
    await applyIncludeOnly();
    return;
  }

  // Build the "fix everything" edit.
  const fullEdit = new vscode.WorkspaceEdit();
  fullEdit.insert(uri, new vscode.Position(insertLine, 0), `${include}\n`);
  const fixes: string[] = [];

  if (project && missingModule) {
    const buildCsPath = findBuildCsPath(project.projectDir, project.name);
    if (buildCsPath) {
      const content = fs.readFileSync(buildCsPath, 'utf8');
      const next = addModuleToBuildCs(content, missingModule, 'Public');
      if (next !== null) {
        fullEdit.replace(vscode.Uri.file(buildCsPath), await fullFileRange(vscode.Uri.file(buildCsPath)), next);
        fixes.push(`add '${missingModule}' to ${path.basename(buildCsPath)}`);
      }
    }
  }
  if (project && missingPlugin) {
    const uprojectPath = path.join(project.projectDir, `${project.name}.uproject`);
    const next = enablePluginInUproject(uprojectPath, missingPlugin);
    if (next !== null) {
      fullEdit.replace(vscode.Uri.file(uprojectPath), await fullFileRange(vscode.Uri.file(uprojectPath)), next);
      fixes.push(`enable '${missingPlugin}' plugin`);
    }
  }

  const pick = await vscode.window.showQuickPick(
    [
      {
        label: `$(add) Add include + ${fixes.join(' + ')}`,
        detail: include,
      },
      { label: '$(add) Add #include only', detail: 'Module/plugin fix must be done manually for the build to link' },
    ],
    { placeHolder: `UConnect: ${info.name} needs ${fixes.join(' and ')}` },
  );
  if (!pick) return;
  if (pick.label.includes('only')) {
    await applyIncludeOnly();
  } else {
    await vscode.workspace.applyEdit(fullEdit);
  }
  log.info(`Auto-include applied for ${info.name}: ${include}`);
}

/** Locate <engine>/Engine/Plugins/<Group>/<PluginName> directory. */
function pluginDirExists(engineRoot: string, pluginName: string): boolean {
  const pluginsDir = path.join(engineRoot, 'Engine', 'Plugins');
  try {
    for (const group of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!group.isDirectory()) continue;
      const gdir = path.join(pluginsDir, group.name);
      for (const p of fs.readdirSync(gdir, { withFileTypes: true })) {
        if (p.isDirectory() && p.name === pluginName) return true;
      }
    }
  } catch {
    // unreadable
  }
  return false;
}
