import * as vscode from 'vscode';
import { UNKNOWN_TYPE_RE, UNDECLARED_RE, UE_TYPE_RE } from './codeActions';

const CPP_RE = /\.(h|hh|hpp|hxx|c|cc|cpp|cxx|m|mm|inl|ixx)$/i;

/**
 * Inline "UConnect: fix <Type>" lenses above lines carrying unknown-type /
 * undeclared-identifier diagnostics. Guaranteed-visible counterpart to the
 * CodeActionProvider quick fixes — clicking opens a picker of the same fixes.
 */
export class UConnectCodeLensProvider implements vscode.CodeLensProvider {
  provideCodeLenses(document: vscode.TextDocument, _token: vscode.CancellationToken): vscode.CodeLens[] {
    if (!CPP_RE.test(document.fileName)) return [];
    const lenses: vscode.CodeLens[] = [];
    const seen = new Set<string>();

    for (const d of vscode.languages.getDiagnostics(document.uri)) {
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
