import * as vscode from 'vscode';
import { SPECIFIERS, SpecifierInfo } from '../unreal/specifiers';

const CPP_DOC = /\.(h|hh|hpp|hxx|c|cc|cpp|cxx|m|mm|inl|ixx)$/i;

const MAX_SCAN_CHARS = 8000;

/** Snippet text for a specifier's value, or undefined for bare flags. */
function insertTextFor(s: SpecifierInfo): string | undefined {
  const ph = s.placeholder ?? 'Value';
  switch (s.arg) {
    case 'quoted': return `${s.name}="\${1:${ph}}"`;
    case 'ident': return `${s.name}=${s.valuePrefix ?? ''}\${1:${ph}}`;
    case 'meta': return `${s.name}=(\${1:Key=Value})`;
    case 'list': return `${s.name}=(\${1:${ph}})`;
    default: return undefined;
  }
}

function toItem(s: SpecifierInfo): vscode.CompletionItem {
  const insertText = insertTextFor(s);
  const label = s.arg ? `${s.name}=` : s.name;
  const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.Keyword);
  item.filterText = s.name;
  item.detail = s.doc;
  if (insertText) {
    item.insertText = new vscode.SnippetString(insertText);
  }
  return item;
}

/**
 * If `pos` sits inside a UE macro's argument list, returns the macro name.
 * Scans raw text backwards from the cursor for the innermost unclosed `(`
 * and checks the identifier in front of it — works across multi-line macros
 * and correctly ignores nested parens like meta=(...).
 */
function enclosingMacro(doc: vscode.TextDocument, pos: vscode.Position): string | null {
  const end = doc.offsetAt(pos);
  const start = Math.max(0, end - MAX_SCAN_CHARS);
  const before = doc.getText(new vscode.Range(doc.positionAt(start), pos));

  let depth = 0;
  for (let i = before.length - 1; i >= 0; i--) {
    const c = before[i]!;
    if (c === ')') depth++;
    else if (c === '(') {
      if (depth > 0) {
        depth--;
        continue;
      }
      const m = /([A-Za-z_]\w*)\s*$/.exec(before.slice(0, i));
      return m ? m[1]! : null;
    }
  }
  return null;
}

/**
 * Completion for UE reflection-macro specifiers (VisibleAnywhere,
 * BlueprintCallable, ...). clangd can't help here — macro arguments aren't
 * parsed as C++, so it has nothing to complete against.
 */
export class UConnectSpecifierCompletionProvider implements vscode.CompletionItemProvider {
  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken,
  ): vscode.CompletionItem[] {
    if (!CPP_DOC.test(document.fileName)) return [];

    const macro = enclosingMacro(document, position);
    if (!macro) return [];
    const specs = SPECIFIERS[macro];
    if (!specs) return [];

    const items = specs.map(toItem);
    // Filter by the identifier being typed — keeps obviously-wrong matches
    // out when the client doesn't fuzzy-filter (e.g. explicit Ctrl+Space).
    const line = document.lineAt(position.line).text;
    let i = position.character - 1;
    while (i >= 0 && /[\w]/.test(line[i]!)) i--;
    const prefix = line.slice(i + 1, position.character);
    if (prefix) {
      const lower = prefix.toLowerCase();
      return items.filter((it) => it.filterText!.toLowerCase().startsWith(lower));
    }
    return items;
  }
}
