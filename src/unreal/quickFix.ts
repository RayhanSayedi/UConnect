import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { LanguageClient } from 'vscode-languageclient/node';
import { headerIncludePath, engineHeaderFiles } from './includePaths';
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

function platformDir(): string {
  return process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Mac' : 'Linux';
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Words allowed between `class|struct` and the declared name (API macros etc.). */
const DECL_MIDDLE_OK = /^(?:[A-Za-z_]\w*)$/;
const DECL_MIDDLE_BAD = /^(?:class|struct|enum|union|namespace|template|final|public|private|protected|virtual|static|friend|using|typedef)$/;

/** Does `text` declare `name` as a class/struct/union (allowing *_API between)? */
function declaresType(text: string, name: string): boolean {
  const re = new RegExp(`\\b(class|struct|union)\\s+((?:[A-Za-z_]\\w*\\s+)*)${escapeRe(name)}\\b`, 'g');
  for (const m of text.matchAll(re)) {
    const mid = (m[2] ?? '').trim().split(/\s+/).filter(Boolean);
    if (mid.every((w) => DECL_MIDDLE_OK.test(w) && !DECL_MIDDLE_BAD.test(w))) return true;
  }
  return false;
}

/** Namespaces enclosing `pos` in `text` (brace-balance heuristic). */
function enclosingNamespaces(text: string, pos: number): string {
  const re = /namespace\s+([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)\s*\{/g;
  const open: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) && m.index < pos) {
    const seg = text.slice(m.index + m[0].length, pos);
    let depth = 1;
    for (const ch of seg) {
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) break; }
    }
    if (depth > 0) open.push(m[1]!);
  }
  return open.join('::');
}

/** Candidate header basenames for a type name (UE drops the U/A/I/F prefix). */
function headerNameCandidates(name: string): string[] {
  const out = [`${name}.h`, `${name}.hpp`];
  if (/^[UAFI]/.test(name) && name.length > 2) {
    out.push(`${name.slice(1)}.h`, `${name.slice(1)}.hpp`);
  }
  return out;
}

// Lazily-built basename -> paths index over project Source headers + the
// engine's includable headers (Public/Classes only, via engineHeaderFiles —
// already cached and scoped to real include dirs).
let diskHeaderIndex: { key: string; promise: Promise<Map<string, string[]>> } | null = null;

function buildDiskHeaderIndex(snap: EnvSnapshot | null): Promise<Map<string, string[]>> {
  const roots: string[] = [];
  if (snap?.project?.projectDir) roots.push(path.join(snap.project.projectDir, 'Source'));
  const key = `${roots.join('|')}|${snap?.engine?.rootPath ?? ''}`;
  if (diskHeaderIndex?.key === key) return diskHeaderIndex.promise;
  const promise = (async () => {
    const map = new Map<string, string[]>();
    const add = (p: string) => {
      const base = path.basename(p).toLowerCase();
      const arr = map.get(base) ?? [];
      arr.push(p);
      map.set(base, arr);
    };
    // Project Source tree — small, walk fully.
    const projectSource = snap?.project?.projectDir
      ? path.join(snap.project.projectDir, 'Source') : '';
    const walk = async (dir: string, depth: number) => {
      if (depth > 12) return;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name.startsWith('.') || e.name === 'Intermediate' || e.name === 'Binaries' ||
              e.name === 'DerivedDataCache') continue;
          await walk(full, depth + 1);
        } else if (/\.(h|hpp|inl)$/i.test(e.name) && !e.name.endsWith('.generated.h')) {
          add(full);
        }
      }
    };
    if (projectSource) await walk(projectSource, 0);
    // Engine headers — engineHeaderFiles is cached and limited to
    // Public/Classes include dirs, so this is both fast and always
    // includable (no Private/ headers that can't be #included).
    if (snap?.engine?.rootPath) {
      try {
        for (const f of engineHeaderFiles(snap.engine.rootPath, platformDir())) add(f);
      } catch (e) {
        log.warn('engineHeaderFiles failed', e);
      }
    }
    log.info(`quickfix header index built: ${map.size} basenames`);
    return map;
  })();
  diskHeaderIndex = { key, promise };
  return promise;
}

/** Find a header on disk declaring `name` when the clangd index has no hit. */
async function locateDeclHeader(name: string, snap: EnvSnapshot | null): Promise<{ path: string; text: string } | null> {
  const idx = await buildDiskHeaderIndex(snap);
  const engineRoot = snap?.engine?.rootPath?.split(path.sep).join('/');
  const seen = new Set<string>();
  for (const cand of headerNameCandidates(name)) {
    for (const p of idx.get(cand.toLowerCase()) ?? []) {
      if (seen.has(p)) continue;
      seen.add(p);
      // Engine Private/ headers aren't on the include path — skip them.
      const norm = p.split(path.sep).join('/');
      if (engineRoot && norm.startsWith(engineRoot + '/') &&
          !norm.includes('/Public/') && !norm.includes('/Classes/')) continue;
      try {
        const text = await fs.promises.readFile(p, 'utf8');
        if (declaresType(text, name)) return { path: p, text };
      } catch { /* unreadable — keep looking */ }
    }
  }
  return null;
}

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
function forwardDeclFor(headerFsPath: string, name: string, containerName: string, knownText?: string): string | null {
  let text: string;
  try {
    text = knownText ?? fs.readFileSync(headerFsPath, 'utf8');
  } catch {
    return null;
  }
  const declRe = new RegExp(`(^|[^\\w:])(class|struct|union)\\s+((?:[A-Za-z_]\\w*\\s+)*)${escapeRe(name)}\\b`, 'g');
  let m: RegExpExecArray | null = null;
  while ((m = declRe.exec(text)) !== null) {
    const mid = (m[3] ?? '').trim().split(/\s+/).filter(Boolean);
    if (mid.every((w) => DECL_MIDDLE_OK.test(w) && !DECL_MIDDLE_BAD.test(w))) break;
    m = null;
  }
  if (!m || m.index === undefined) return null;
  // Position of the `class|struct|union` keyword — template-head scan starts here.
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

  const ns = (containerName || enclosingNamespaces(text, declStart))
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
      log.info(`quickfix: unknown-type names [${[...names].join(', ')}] in ${doc.uri.fsPath}`);

      const text = doc.getText();

      for (const name of names) {
        let hits: SymbolHit[] = [];
        try {
          const res =
            (await client.sendRequest<vscode.SymbolInformation[]>('workspace/symbol', { query: name })) ?? [];
          hits = res.map((s) => ({
            name: s.name,
            kind: s.kind,
            // Raw LSP SymbolInformation.location.uri is a string, not a Uri.
            uri: typeof s.location?.uri === 'string' ? vscode.Uri.parse(s.location.uri) : undefined,
            containerName: s.containerName ?? '',
          }));
        } catch (e) {
          log.warn(`workspace/symbol failed for ${name}: ${e}`);
        }

        let candidates = hits.filter(
          (s) => s.name === name && CLASS_KINDS.has(s.kind) && !!s.uri && /\.(h|hpp|inl)$/i.test(s.uri!.fsPath),
        );

        // Index miss (symbol never indexed — e.g. engine type no TU includes
        // yet): fall back to a filesystem search over project Source + engine
        // headers so the quickfix still works before the Engine Index exists.
        let diskText: string | undefined;
        if (candidates.length === 0) {
          log.info(`quickfix: index miss for ${name}, trying disk fallback`);
          const found = await locateDeclHeader(name, snap);
          log.info(`quickfix: disk fallback for ${name} -> ${found?.path ?? 'none'}`);
          if (found) {
            diskText = found.text;
            candidates = [{
              name,
              kind: vscode.SymbolKind.Class,
              uri: vscode.Uri.file(found.path),
              containerName: '',
            }];
          }
        }

        // Prefer project headers over engine headers.
        const projectDir = snap?.project?.projectDir;
        candidates.sort((a, b) => {
          const pa = a.uri!.fsPath;
          const pb = b.uri!.fsPath;
          const sa = (projectDir && pa.startsWith(projectDir) ? -1000 : 0) + pa.length / 10000;
          const sb = (projectDir && pb.startsWith(projectDir) ? -1000 : 0) + pb.length / 10000;
          return sa - sb;
        });
        const best = candidates[0];
        if (!best?.uri) continue;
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
        const fwd = forwardDeclFor(headerPath, name, best.containerName, diskText);
        log.info(`quickfix: ${name} header=${headerPath} fwd=${fwd ? 'yes' : 'no'}`);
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
