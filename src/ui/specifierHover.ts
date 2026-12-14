import * as vscode from 'vscode';
import { parseMacroArgs, SPECIFIERS } from '../unreal/specifiers';

const CPP_DOC = /\.(h|hh|hpp|hxx|c|cc|cpp|cxx|m|mm|inl|ixx)$/i;

const MACRO_DOCS: Record<string, string> = {
  UPROPERTY: 'UE reflection macro — exposes a UPROPERTY to the reflection system.',
  UFUNCTION: 'UE reflection macro — exposes a UFUNCTION to the reflection system.',
  UCLASS: 'UE reflection macro — marks a class for Unreal reflection.',
  USTRUCT: 'UE reflection macro — marks a struct for Unreal reflection.',
  UENUM: 'UE reflection macro — marks an enum for Unreal reflection.',
  UINTERFACE: 'UE reflection macro — marks a UInterface for Unreal reflection.',
};

/**
 * Hover docs for UE macro specifiers (VisibleAnywhere, BlueprintCallable…).
 * clangd can't hover inside unexpanded macro arguments — they're not C++ —
 * so we resolve the specifier name against the UHT-derived tables.
 */
export class UConnectSpecifierHoverProvider implements vscode.HoverProvider {
  provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.Hover | undefined {
    if (!CPP_DOC.test(document.fileName)) return undefined;
    const offset = document.offsetAt(position);
    const text = document.getText();

    for (const { macro, nameStart, open, close, args } of parseMacroArgs(text)) {
      // Hover on the macro name itself.
      if (offset >= nameStart && offset <= open) {
        const doc = MACRO_DOCS[macro];
        if (!doc) continue;
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**${macro}(...)**\n\n${doc}`);
        return new vscode.Hover(md);
      }
      if (offset <= open || offset > close) continue;

      // Hover on a specifier name token inside the arg list.
      const arg = args.find((a) => offset >= a.start && offset <= a.end);
      if (!arg) continue;
      const info = SPECIFIERS[macro]?.find(
        (s) => s.name.toLowerCase() === arg.name.toLowerCase(),
      );
      if (!info) continue;
      const md = new vscode.MarkdownString();
      md.appendMarkdown(`**${info.name}** — ${macro} specifier\n\n${info.doc}`);
      return new vscode.Hover(md);
    }
    return undefined;
  }
}
