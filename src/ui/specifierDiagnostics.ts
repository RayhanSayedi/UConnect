import * as vscode from 'vscode';
import * as fs from 'fs';
import { parseMacroArgs, SPECIFIER_NAMES } from '../unreal/specifiers';
import { analyzeHeader, stripNoise } from '../unreal/functionPairs';
import { findGeneratedHeaders } from '../unreal/uht';
import { Logger } from '../core/logger';

const log = new Logger('ui.specdiag');

const CPP_DOC = /\.(h|hh|hpp|hxx|c|cc|cpp|cxx|m|mm|inl|ixx)$/i;
const COLLECTION = 'uconnect-specifiers';
const DEBOUNCE_MS = 400;

/**
 * clangd can't validate UE macro specifiers (they aren't C++), so UHT would
 * be the first to complain — often at build time. This scans open C/C++
 * documents for UPROPERTY/UFUNCTION/UCLASS/USTRUCT(...) argument lists and
 * squiggles specifier names that aren't in the known set.
 */
const CPP_IMPL_DOC = /\.(c|cc|cpp|cxx|m|mm)$/i;

export class UConnectSpecifierDiagnostics {
  private readonly collection = vscode.languages.createDiagnosticCollection(COLLECTION);
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly onScanned?: () => void,
    /** Project dir for locating UHT-generated headers (null = feature off). */
    private readonly getProjectDir?: () => string | null,
    /** UBT platform dir name ('Linux'/'Windows'/'Mac') for generated.h lookup. */
    private readonly platformDir = 'Linux',
  ) {
    // Scan documents that are already open when the extension activates.
    for (const doc of vscode.workspace.textDocuments) this.schedule(doc);
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.collection.dispose();
  }

  onDidOpen(doc: vscode.TextDocument): void {
    this.schedule(doc);
  }

  onDidChange(doc: vscode.TextDocument): void {
    this.schedule(doc);
  }

  onDidClose(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    const t = this.timers.get(key);
    if (t) clearTimeout(t);
    this.timers.delete(key);
    this.collection.delete(doc.uri);
  }

  /** Cursor moved — re-evaluate which macro (if any) is being edited. */
  onSelectionChanged(editor: vscode.TextEditor): void {
    this.schedule(editor.document);
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration('uconnect').get<boolean>('specifierValidation', true);
  }

  /** Rescan all open documents — call when the setting changes. */
  refresh(): void {
    for (const doc of vscode.workspace.textDocuments) {
      if (CPP_DOC.test(doc.fileName)) this.scan(doc);
    }
  }

  private schedule(doc: vscode.TextDocument): void {
    if (!CPP_DOC.test(doc.fileName)) return;
    if (!this.enabled()) {
      this.collection.set(doc.uri, []);
      this.onScanned?.();
      return;
    }
    const key = doc.uri.toString();
    const prev = this.timers.get(key);
    if (prev) clearTimeout(prev);
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        this.scan(doc);
      }, DEBOUNCE_MS),
    );
  }

  private scan(doc: vscode.TextDocument): void {
    if (!this.enabled()) {
      this.collection.set(doc.uri, []);
      this.onScanned?.();
      return;
    }
    try {
      const text = doc.getText();
      // Don't squiggle inside the macro arg list the cursor is currently in —
      // the user is still typing there (completion dropdown open). Diagnostics
      // for it appear once the cursor leaves the parens.
      const editor = vscode.window.activeTextEditor;
      const cursorOffset =
        editor && editor.document.uri.toString() === doc.uri.toString()
          ? doc.offsetAt(editor.selection.active)
          : -1;
      const diags: vscode.Diagnostic[] = [];
      for (const { macro, nameStart, open, close, args } of parseMacroArgs(text)) {
        // <= close: an unclosed macro's close is text.length, where the
        // cursor sits while typing — that must still count as "inside".
        if (cursorOffset > open && cursorOffset <= close) continue;

        // Orphan check: a reflection macro with no declaration after it.
        // clangd can't see this — UPROPERTY() expands to nothing in C++, so
        // `UPROPERTY(...);` or `UPROPERTY(...) }` is valid C++ but UHT rejects.
        if (close < text.length) {
          let k = close + 1;
          for (;;) {
            while (k < text.length && /\s/.test(text[k]!)) k++;
            if (text[k] === '/' && text[k + 1] === '/') {
              while (k < text.length && text[k] !== '\n') k++;
            } else if (text[k] === '/' && text[k + 1] === '*') {
              const end = text.indexOf('*/', k + 2);
              k = end < 0 ? text.length : end + 2;
            } else break;
          }
          const next = text[k];
          // Cursor sitting in the gap where the declaration should go —
          // the user is about to type it; don't squiggle yet.
          const inGap = cursorOffset > close && cursorOffset < k;
          if (!inGap && (next === '}' || next === ';' || k >= text.length)) {
            const diag = new vscode.Diagnostic(
              new vscode.Range(doc.positionAt(nameStart), doc.positionAt(close + 1)),
              `'${macro}(...)' is not followed by a declaration — UHT will reject it.`,
              vscode.DiagnosticSeverity.Warning,
            );
            diag.source = 'UConnect';
            diag.code = `orphan:${macro}`;
            diags.push(diag);
          } else if (!inGap && (macro === 'UPROPERTY' || macro === 'UFUNCTION')) {
            // UPROPERTY expects a variable, UFUNCTION a function. clangd sees
            // valid C++ either way (macros expand to nothing) — UHT rejects.
            const decl = classifyDecl(text, k);
            const wrong =
              decl !== null &&
              ((macro === 'UPROPERTY' && decl.kind === 'function') ||
                (macro === 'UFUNCTION' && decl.kind === 'variable'));
            const cursorInDecl = cursorOffset > close && decl !== null && cursorOffset <= decl.end;
            if (wrong && !cursorInDecl) {
              const diag = new vscode.Diagnostic(
                new vscode.Range(doc.positionAt(nameStart), doc.positionAt(close + 1)),
                macro === 'UPROPERTY'
                  ? `'${macro}(...)' must be followed by a member variable — use UFUNCTION for functions.`
                  : `'${macro}(...)' must be followed by a function declaration.`,
                vscode.DiagnosticSeverity.Warning,
              );
              diag.source = 'UConnect';
              diag.code = `orphan:${macro}`;
              diags.push(diag);
            }
          }
        }
        const known = SPECIFIER_NAMES[macro];
        if (!known) continue;
        for (const arg of args) {
          const lower = arg.name.toLowerCase();
          // UHT specifier lookup is case-insensitive.
          if (known.has(lower)) continue;
          const isPrefix = [...known].some((s) => s.length > lower.length && s.startsWith(lower));
          if (isPrefix) {
            // A strict prefix is only a misspelling once the argument is
            // terminated (`,` or `)`) — otherwise the user is still typing it.
            let k = arg.end;
            while (k < text.length && /\s/.test(text[k]!)) k++;
            const terminated = text[k] === ',' || text[k] === ')';
            if (!terminated) continue;
            const start = doc.positionAt(arg.start);
            const end = doc.positionAt(arg.end);
            const diag = new vscode.Diagnostic(
              new vscode.Range(start, end),
              `'${arg.name}' is an incomplete ${macro} specifier.`,
              vscode.DiagnosticSeverity.Warning,
            );
            diag.source = 'UConnect';
            diag.code = `specifier:${macro}:${arg.name}`;
            diags.push(diag);
            continue;
          }
          const start = doc.positionAt(arg.start);
          const end = doc.positionAt(arg.end);
          const diag = new vscode.Diagnostic(
            new vscode.Range(start, end),
            `'${arg.name}' is not a known ${macro} specifier — UHT will reject it.`,
            vscode.DiagnosticSeverity.Warning,
          );
          diag.source = 'UConnect';
          diag.code = `specifier:${macro}:${arg.name}`;
          diags.push(diag);
        }
      }

      // ReplicatedUsing=OnRep_X contract: UHT validates the callback via
      // its function table, which only contains UFUNCTIONs — a plain
      // `void OnRep_X();` fails with "Replication notification function
      // 'OnRep_X' not found". clangd can't see this either (macro args
      // aren't C++), so check it ourselves.
      const stripped = stripNoise(text);
      const rr = /\bReplicatedUsing\s*=\s*([A-Za-z_]\w*)/g;
      let rm: RegExpExecArray | null;
      while ((rm = rr.exec(stripped)) !== null) {
        const fnName = rm[1]!;
        const ufnRe = new RegExp(
          `UFUNCTION\\s*\\([^)]*\\)[^;{}]*\\b${escapeRegExp(fnName)}\\s*\\(`,
        );
        if (ufnRe.test(stripped)) continue;
        const decl = findFunctionDecl(stripped, fnName);
        if (!decl) continue; // no decl at all — function-sync lens covers it
        const inDecl = cursorOffset >= decl.start && cursorOffset <= decl.end;
        if (inDecl) continue;
        const diag = new vscode.Diagnostic(
          new vscode.Range(doc.positionAt(decl.nameStart), doc.positionAt(decl.nameEnd)),
          `'${fnName}' is used by ReplicatedUsing but is not a UFUNCTION — UHT requires OnRep callbacks to be UFUNCTIONs.`,
          vscode.DiagnosticSeverity.Warning,
        );
        diag.source = 'UConnect';
        diag.code = `onrep:ufunction:${fnName}`;
        diags.push(diag);
      }

      this.checkImplementationStaleness(doc, stripped, diags);
      this.collection.set(doc.uri, diags);
      this.onScanned?.();
    } catch (e) {
      log.warn(`specifier scan failed for ${doc.fileName}`, e);
    }
  }

  /**
   * BlueprintNativeEvent impls (`Class::Name_Implementation`) are declared
   * in UHT-generated headers — until UHT runs, clangd reports "does not
   * match any declaration". Warn on _Implementation definitions whose
   * generated decl is missing, whether CodeLens or hand-written.
   */
  private checkImplementationStaleness(
    doc: vscode.TextDocument,
    stripped: string,
    diags: vscode.Diagnostic[],
  ): void {
    if (!this.getProjectDir || !CPP_IMPL_DOC.test(doc.fileName)) return;
    const projectDir = this.getProjectDir();
    if (!projectDir) return;
    const re = /\b[A-Za-z_]\w*\s*::\s*([A-Za-z_]\w*_Implementation)\s*\(/g;
    const seen = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = re.exec(stripped)) !== null) {
      const implName = m[1]!;
      if (seen.has(implName)) continue;
      seen.add(implName);
      const baseName = implName.slice(0, -'_Implementation'.length);
      // Only a BlueprintNativeEvent contract makes _Implementation
      // meaningful — check the pair header declares baseName as one.
      const headerPath = doc.fileName.replace(/\.(c|cc|cpp|cxx|m|mm)$/i, '.h');
      let headerText: string;
      try {
        headerText = fs.readFileSync(headerPath, 'utf8');
      } catch {
        continue;
      }
      const isBne = analyzeHeader(headerText).functions.some(
        (f) => f.name === baseName && f.isBlueprintNativeEvent,
      );
      if (!isBne) continue;
      // Fresh generated headers declare `Name_Implementation` inside the
      // class body — if no candidate contains it, UHT is stale.
      let found = false;
      for (const cand of findGeneratedHeaders(headerPath, projectDir, this.platformDir)) {
        try {
          if (fs.readFileSync(cand.path, 'utf8').includes(implName)) {
            found = true;
            break;
          }
        } catch { /* unreadable candidate — keep looking */ }
      }
      if (found) continue;
      const nameOff = m.index + m[0].indexOf(implName);
      const diag = new vscode.Diagnostic(
        new vscode.Range(doc.positionAt(nameOff), doc.positionAt(nameOff + implName.length)),
        `'${implName}' is declared in UHT-generated headers — run "UConnect: Regenerate Generated Headers" or build to refresh them.`,
        vscode.DiagnosticSeverity.Warning,
      );
      diag.source = 'UConnect';
      diag.code = `uht:stale-impl:${implName}`;
      diags.push(diag);
    }
  }
}

/** Keywords whose `(...)` is not a function declarator. */
const NON_FN_PAREN = new Set(['decltype', 'sizeof', 'alignof', 'noexcept', 'typeof']);

/**
 * Classifies the declaration starting at `from` as 'function' or 'variable'.
 * A top-level `(` before any `=`/`;` means function (covers `void Foo(...)`,
 * `virtual void Foo(...)`, multi-line signatures). `=`/`;`/`{`/`}` first
 * means variable or gives up. `end` is just past the terminating `;`/`{`.
 */
function classifyDecl(
  text: string,
  from: number,
): { kind: 'function' | 'variable'; end: number } | null {
  let i = from;
  let angle = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c;
      i++;
      while (i < n && text[i] !== q) { if (text[i] === '\\') i++; i++; }
      i++;
      continue;
    }
    if (c === '<') { angle++; i++; continue; }
    if (c === '>') { if (angle > 0) angle--; i++; continue; }
    if (angle === 0) {
      if (c === '(') {
        // decltype(...) etc. are not function declarators — skip their parens.
        let j = i - 1;
        while (j >= from && /\s/.test(text[j]!)) j--;
        const wEnd = j + 1;
        while (j >= from && /[A-Za-z_]/.test(text[j]!)) j--;
        if (NON_FN_PAREN.has(text.slice(j + 1, wEnd))) {
          let d = 1;
          i++;
          while (i < n && d > 0) {
            if (text[i] === '(') d++;
            else if (text[i] === ')') d--;
            i++;
          }
          continue;
        }
        return { kind: 'function', end: declEnd(text, i) };
      }
      if (c === '=' || c === ';') return { kind: 'variable', end: i + 1 };
      if (c === '{' || c === '}') return { kind: 'variable', end: i };
    }
    i++;
  }
  return null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Finds `name(...)` used as a function *declaration* (not a call or a
 * qualified `Class::name` impl) in noise-stripped text. Returns the name
 * token's offsets and the decl end, or null.
 */
function findFunctionDecl(
  text: string,
  name: string,
): { nameStart: number; nameEnd: number; start: number; end: number } | null {
  const re = new RegExp(`\\b${escapeRegExp(name)}\\s*\\(`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const nameStart = m.index;
    const nameEnd = nameStart + name.length;
    // Qualified impl `A::OnRep_X` — skip (the header decl is what matters).
    let p = nameStart - 1;
    while (p >= 0 && /\s/.test(text[p]!)) p--;
    if (p >= 0 && text[p] === ':') continue;
    // Expression/call contexts: previous significant char must be part of
    // a type (word char, '>', '&', '*') — not an operator or delimiter.
    if (p < 0) continue;
    const pc = text[p]!;
    if (/[A-Za-z0-9_]/.test(pc)) {
      // Could be `return OnRep_X()` — exclude statement keywords.
      let ws = p;
      while (ws >= 0 && /[A-Za-z0-9_]/.test(text[ws]!)) ws--;
      const word = text.slice(ws + 1, p + 1);
      if (['return', 'case', 'co_await', 'new', 'delete', 'throw'].includes(word)) continue;
    } else if (pc === '>') {
      if (p > 0 && text[p - 1] === '-') continue; // -> call
      // otherwise a template close like `TArray<int> OnRep_X(` — decl-ish, allow
    } else {
      continue; // operator/delimiter before name → expression context
    }
    // Must terminate as a declaration: `)` then qualifiers then `;`/`{`.
    const openIdx = text.indexOf('(', nameEnd);
    const end = declEnd(text, openIdx);
    if (end === openIdx) continue;
    const tail = text[openIdx] === '(' ? text[end - 1] : '';
    if (end !== text.length && tail !== ';') {
      // declEnd returns AT '}' for unbalanced — still a body decl.
      if (text[end] !== '{' && text[end] !== '}') continue;
    }
    // Statement start for cursor-suppression purposes.
    let s = nameStart;
    while (s > 0 && !';{}:'.includes(text[s - 1]!)) s--;
    return { nameStart, nameEnd, start: s, end };
  }
  return null;
}

/** Offset just past the `;` (or `{`) terminating a declaration. */
function declEnd(text: string, from: number): number {
  let i = from;
  let par = 0, br = 0, cur = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c;
      i++;
      while (i < n && text[i] !== q) { if (text[i] === '\\') i++; i++; }
      i++;
      continue;
    }
    if (c === '(') par++;
    else if (c === ')') par = Math.max(0, par - 1);
    else if (c === '[') br++;
    else if (c === ']') br = Math.max(0, br - 1);
    else if (c === '{') cur++;
    else if (c === '}') {
      if (cur === 0) return i;
      cur--;
    } else if (c === ';' && par === 0 && br === 0 && cur === 0) return i + 1;
    i++;
  }
  return n;
}
