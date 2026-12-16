import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { LanguageClient } from 'vscode-languageclient/node';
import { headerIncludePath } from './includePaths';
import { findModuleForPath, includePathForFile, listProjectModules } from './classGen';
import { Logger } from '../core/logger';
import type { EnvSnapshot } from '../core/types';

const log = new Logger('quickfix');

const CLASS_KINDS = new Set([
  vscode.SymbolKind.Class,
  vscode.SymbolKind.Struct,
  vscode.SymbolKind.Interface,
]);

// clang diagnostics that mean "this type name is unknown — a header is missing".
const TYPE_ERROR_RE = /unknown type name '(?:class |struct |enum class |union )?([A-Za-z_]\w*)'|no template named '([A-Za-z_]\w*)'/;

interface SymbolHit {
  name: string;
  kind: vscode.SymbolKind;
  uri: vscode.Uri | undefined;
  containerName: string;
}

/** Resolve the `#include "..."` spelling for a header file. */
function includeSpellingFor(headerFsPath: string, snap: EnvSnapshot | null): string | null {
  const norm = headerFsPath.split(path.sep).join('/');
  const engineRoot = snap?.engine?.rootPath?.split(path.sep).join('/');
  if (engineRoot && norm.startsWith(engineRoot + '/')) {
    // Engine/plugin headers: path relative to nearest Public/Classes dir.
    const rel = headerIncludePath(headerFsPath);
    return rel.includes('/') ? rel : null;
  }
  const projectDir = snap?.project?.projectDir;
  if (projectDir) {
    const proj = path.resolve(projectDir).split(path.sep).join('/');
    if (norm.startsWith(proj + '/')) {
      const module = findModuleForPath(headerFsPath, listProjectModules(projectDir));
      if (module) return includePathForFile(headerFsPath, module);
    }
  }
  // Fallback: basename — resolves only for same-dir/sibling includes.
  return path.basename(headerFsPath);
}

/**
 * Read the header and reconstruct a forward declaration for `name`,
 * preserving any template head and enclosing namespaces reported by the
 * symbol's containerName. Returns null when the declaration can't be
 * determined safely.
 */
function forwardDeclFor(headerFsPath: string, name: string, containerName: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(headerFsPath, 'utf8');
  } catch {
    return null;
  }
  const declRe = new RegExp(`(^|[^\\w:])(class|struct)\\s+${name}\\b`);
  const m = declRe.exec(text);
  if (!m || m.index === undefined) return null;
  const declStart = m.index + (m[1]?.length ?? 0);

  // Walk backwards over contiguous lines to catch a `template<...>` head
  // (which may span several lines) directly above the declaration.
  const before = text.slice(0, declStart);
  const lines = before.split('\n');
  let templateHead: string | null = null;
  for (let i = lines.length - 1; i >= 0 && i > lines.length - 10; i--) {
    const t = (lines[i] ?? '').trim();
    if (!t) continue;
    if (/^template\s*</.test(t)) {
      const upto = lines.slice(0, i + 1).join('\n');
      const tmStart = upto.lastIndexOf('template');
      const tmEnd = upto.indexOf('>', tmStart);
      if (tmStart >= 0 && tmEnd > tmStart) {
        templateHead = upto.slice(tmStart, tmEnd + 1).replace(/\s+/g, ' ');
      }
      break;
    }
    // Skip UE specifier / macro lines sitting between template head and decl.
    if (/^[A-Z][A-Z0-9_]*\s*\(.*\)\s*$/.test(t)) continue;
    break;
  }

  const inner = `${templateHead ? templateHead + ' ' : ''}${m[2]} ${name};`;

  const ns = (containerName || '')
    .split('::')
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z_]\w*$/.test(s));
  if (ns.length === 0) return inner;
  let out = inner;
  for (let i = ns.length - 1; i >= 0; i--) {
    out = `namespace ${ns[i]} {\n${out}\n}`;
  }
  return out;
}

function lastIncludeLine(doc: vscode.TextDocument): number {
  let last = -1;
  for (let i = 0; i < doc.lineCount; i++) {
    if (/^\s*#\s*include\b/.test(doc.lineAt(i).text)) last = i;
  }
  return last;
}

/** Position right after the last #include (or top of file). */
function includeInsertPosition(doc: vscode.TextDocument): vscode.Position {
  const last = lastIncludeLine(doc);
  if (last >= 0) return new vscode.Position(last + 1, 0);
  return new vscode.Position(0, 0);
}

export function registerQuickFix(
  getClient: () => LanguageClient | null,
  getSnapshot: () => EnvSnapshot | null,
): vscode.Disposable {
  const provider: vscode.CodeActionProvider = {
    provideCodeActions: async (doc, range, context) => {
      const client = getClient();
      const snap = getSnapshot();
      const actions: vscode.CodeAction[] = [];
      if (!client || !client.initializeResult) return actions;

      const names = new Set<string>();
      for (const d of context.diagnostics) {
        if (!d.range.intersection(range) && !range.isEmpty) continue;
        const m = TYPE_ERROR_RE.exec(d.message);
        const name = m?.[1] ?? m?.[2];
        if (name) names.add(name);
      }
      if (names.size === 0) return actions;

      const text = doc.getText();

      for (const name of names) {
        let hits: SymbolHit[] = [];
        try {
          const res =
            (await client.sendRequest<vscode.SymbolInformation[]>('workspace/symbol', { query: name })) ?? [];
          hits = res.map((s) => ({
            name: s.name,
            kind: s.kind,
            uri: s.location?.uri,
            containerName: s.containerName ?? '',
          }));
        } catch (e) {
          log.warn(`workspace/symbol failed for ${name}: ${e}`);
          continue;
        }

        const candidates = hits.filter(
          (s) => s.name === name && CLASS_KINDS.has(s.kind) && !!s.uri && /\.(h|hpp|inl)$/i.test(s.uri!.fsPath),
        );
        const best = candidates[0];
        if (!best?.uri) continue;

        // Prefer project headers over engine headers.
        const projectDir = snap?.project?.projectDir;
        candidates.sort((a, b) => {
          const pa = a.uri!.fsPath;
          const pb = b.uri!.fsPath;
          const sa = (projectDir && pa.startsWith(projectDir) ? -1000 : 0) + pa.length / 10000;
          const sb = (projectDir && pb.startsWith(projectDir) ? -1000 : 0) + pb.length / 10000;
          return sa - sb;
        });
        const headerPath = best.uri.fsPath;
        const relatedDiags = context.diagnostics.filter((d) => d.message.includes(name));

        // ── Add #include ──
        const include = includeSpellingFor(headerPath, snap);
        if (include) {
          const esc = include.replace(/[/.]/g, '\\$&');
          const alreadyIncluded =
            new RegExp(`#\\s*include\\s*[<"]${esc}[>"]`).test(text) ||
            text.includes(path.basename(headerPath));
          if (!alreadyIncluded) {
            const edit = new vscode.WorkspaceEdit();
            edit.insert(doc.uri, includeInsertPosition(doc), `#include "${include}"\n`);
            const act = new vscode.CodeAction(`Add #include "${include}"`, vscode.CodeActionKind.QuickFix);
            act.edit = edit;
            act.diagnostics = relatedDiags;
            actions.push(act);
          }
        }

        // ── Add forward declaration ──
        const fwd = forwardDeclFor(headerPath, name, best.containerName);
        if (fwd) {
          const nameEsc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const alreadyDeclared = new RegExp(`(^|[^\\w:])${nameEsc}\\s*;`).test(text);
          if (!alreadyDeclared) {
            const edit = new vscode.WorkspaceEdit();
            edit.insert(doc.uri, includeInsertPosition(doc), `${fwd}\n\n`);
            const lastLine = fwd.split('\n').pop()?.trim() ?? fwd;
            const act = new vscode.CodeAction(`Add forward declaration: ${lastLine}`, vscode.CodeActionKind.QuickFix);
            act.edit = edit;
            act.diagnostics = relatedDiags;
            actions.push(act);
          }
        }
      }
      return actions;
    },
  };

  return vscode.languages.registerCodeActionsProvider(
    [{ language: 'cpp' }, { language: 'c' }, { language: 'h' }, { language: 'hpp' }],
    provider,
    { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
  );
}
