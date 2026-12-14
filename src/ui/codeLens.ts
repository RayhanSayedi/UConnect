import * as vscode from 'vscode';
import { UNKNOWN_TYPE_RE, UNDECLARED_RE, UE_TYPE_RE } from './codeActions';
import { suggestSpecifiers } from '../unreal/specifiers';

const CPP_RE = /\.(h|hh|hpp|hxx|c|cc|cpp|cxx|m|mm|inl|ixx)$/i;

/** Best "did you mean" candidate for a misspelled/incomplete specifier, if any. */
function bestSpecifier(macro: string, name: string): string | null {
  return suggestSpecifiers(macro, name, 1)[0] ?? null;
}

/**
 * Inline "UConnect: fix <Type>" lenses above lines carrying unknown-type /
 * undeclared-identifier diagnostics, plus "fix specifier" lenses for
 * misspelled UE macro specifiers. Guaranteed-visible counterpart to the
 * CodeActionProvider quick fixes — clicking opens a picker of the same fixes.
 */
export class UConnectCodeLensProvider implements vscode.CodeLensProvider {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  /** Fired after specifier diagnostics rescan so lenses refresh without an edit. */
  readonly onDidChangeCodeLenses = this.changeEmitter.event;

  refresh(): void {
    this.changeEmitter.fire();
  }

  provideCodeLenses(document: vscode.TextDocument, _token: vscode.CancellationToken): vscode.CodeLens[] {
    if (!CPP_RE.test(document.fileName)) return [];
    const lenses: vscode.CodeLens[] = [];
    const seen = new Set<string>();

    // Don't show lenses on the line the cursor is on — the user is still
    // editing there (clangd reports mid-word unknown-type errors constantly).
    // Lenses appear once the cursor leaves the line; selection changes
    // re-trigger this provider via onDidChangeCodeLenses.
    const editor = vscode.window.activeTextEditor;
    const cursorLine =
      editor && editor.document.uri.toString() === document.uri.toString()
        ? editor.selection.active.line
        : -1;

    for (const d of vscode.languages.getDiagnostics(document.uri)) {
      if (cursorLine >= d.range.start.line && cursorLine <= d.range.end.line) continue;
      // UConnect specifier diagnostics carry `specifier:<MACRO>:<name>` code.
      if (typeof d.code === 'string' && d.code.startsWith('specifier:')) {
        const [, macro, name] = d.code.split(':');
        const key = `spec:${d.range.start.line}:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const suggestion = macro && name ? bestSpecifier(macro, name) : null;
        const title = suggestion ? `UConnect: '${name}' → '${suggestion}'` : `UConnect: fix specifier '${name ?? '?'}'`;
        const pos = new vscode.Position(d.range.start.line, 0);
        lenses.push(
          new vscode.CodeLens(new vscode.Range(pos, pos), {
            title,
            command: 'uconnect.applyTypeFix',
            arguments: [document.uri, d.range.start.line, name ?? ''],
          }),
        );
        continue;
      }

      let typeName: string | null = null;
      const m1 = UNKNOWN_TYPE_RE.exec(d.message);
      if (m1) {
        typeName = m1[1]!;
      } else {
        const m2 = UNDECLARED_RE.exec(d.message);
        if (m2 && UE_TYPE_RE.test(m2[1]!)) typeName = m2[1]!;
      }
      if (!typeName) continue;

      const key = `${d.range.start.line}:${typeName}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const pos = new vscode.Position(d.range.start.line, 0);
      lenses.push(
        new vscode.CodeLens(new vscode.Range(pos, pos), {
          title: `UConnect: fix ${typeName}`,
          command: 'uconnect.applyTypeFix',
          arguments: [document.uri, d.range.start.line, typeName],
        }),
      );
    }
    return lenses;
  }
}
