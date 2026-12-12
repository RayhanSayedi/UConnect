import * as vscode from 'vscode';
import { Logger } from '../core/logger';
import { DeclarationIndex, DeclInfo } from '../unreal/declarationIndex';
import { TypeCompletionInfo } from './autoInclude';

const log = new Logger('ui.completion');

const CPP_DOC = /\.(h|hh|hpp|hxx|c|cc|cpp|cxx|m|mm|inl|ixx)$/i;

function kindFor(d: DeclInfo): vscode.CompletionItemKind {
  switch (d.kind) {
    case 'struct': return vscode.CompletionItemKind.Struct;
    case 'enum': return vscode.CompletionItemKind.Enum;
    case 'interface': return vscode.CompletionItemKind.Interface;
    default: return vscode.CompletionItemKind.Class;
  }
}

/**
 * Rider-style type-name completion backed by the lightweight declaration
 * index. Suggests UE types (U/A/F/E/I/T-prefixed) from engine + project headers
 * even when their module isn't a dependency yet — the detail text shows the
 * owning module/plugin so the user knows what to add.
 */
export class UConnectCompletionProvider implements vscode.CompletionItemProvider {
  constructor(private readonly getIndex: () => DeclarationIndex) {}

  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken,
  ): Promise<vscode.CompletionItem[]> {
    if (!CPP_DOC.test(document.fileName)) return [];

    const prefix = getWordPrefix(document, position);
    if (prefix.length < 2) return [];

    const index = this.getIndex();
    try {
      await index.ensure();
    } catch {
      return [];
    }

    const matches = index.prefixSearch(prefix, 60);
    if (matches.length === 0) return [];

    return matches.map((d) => {
      const item = new vscode.CompletionItem(d.name, kindFor(d));
      item.filterText = d.name;
      item.sortText = `\uffff${d.name}`; // after clangd's semantic items
      const owner = [
        d.moduleName,
        d.pluginName ? `${d.pluginName} plugin` : null,
      ].filter(Boolean).join(' · ');
      item.detail = owner ? `${owner} — ${d.engineOwned ? 'engine' : 'project'}` : (d.engineOwned ? 'engine' : 'project');
      item.documentation = new vscode.MarkdownString(
        `Declared in \`${d.headerPath}\`` +
        (d.moduleName ? `\n\nModule: \`${d.moduleName}\`${d.pluginName ? ` (plugin: \`${d.pluginName}\`)` : ''}` : ''),
      );
      // Rider-style auto-import: after the name is inserted, add the
      // matching #include (and offer module/plugin fixes when needed).
      item.command = {
        command: 'uconnect.acceptTypeCompletion',
        title: 'Add include',
        arguments: [{
          uri: document.uri.toString(),
          name: d.name,
          headerPath: d.headerPath,
        } as TypeCompletionInfo],
      };
      return item;
    });
  }
}

/** Identifier characters immediately before the cursor. */
function getWordPrefix(doc: vscode.TextDocument, pos: vscode.Position): string {
  const line = doc.lineAt(pos.line).text;
  let i = pos.character - 1;
  while (i >= 0 && /[\w]/.test(line[i]!)) i--;
  return line.slice(i + 1, pos.character);
}
