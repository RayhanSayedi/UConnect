import * as vscode from 'vscode';

/**
 * Live overload switching for bundled call completions.
 *
 * clangd bundles overloads into one completion item; the representative
 * snippet is inserted, and signature help shows every overload. VS Code
 * does not send signature-help requests when the user arrows through
 * overloads (microsoft/vscode#94637), but `SignatureHelpContext.
 * activeSignatureHelp` *is* populated on retrigger requests (typing `,`,
 * `)`, etc.). This class watches those retriggers: when the overload the
 * user arrowed to differs from what the call currently shows, it rewrites
 * the call's `<template args>(params)` tail — keeping arguments the user
 * already typed and re-inserting snippet placeholders for untouched
 * parameters, so tab-navigation keeps working.
 */
export class OverloadSwitcher {
  /** call-site key -> signature label last applied there. */
  private readonly applied = new Map<string, string>();

  constructor(private readonly log: (msg: string) => void) {}

  /**
   * While typing template args (`Cast<APlayerController, |>`), the call is
   * momentarily ill-formed and the server returns no signatures, which
   * would close the popup. Keep the previous help alive in that case so
   * overload arrowing survives — the next retrigger rewrites the call.
   */
  static maybeKeepAlive(
      document: vscode.TextDocument, position: vscode.Position,
      context: vscode.SignatureHelpContext,
      help: vscode.SignatureHelp | null | undefined
  ): vscode.SignatureHelp | null | undefined {
    if (help && help.signatures.length > 0)
      return help;
    const prev = context.activeSignatureHelp;
    if (!prev || prev.signatures.length === 0)
      return help;
    const span = findCallSpan(document, position);
    if (!span || findTemplateCallParen(
            document.getText(), document.offsetAt(position),
            Math.max(0, document.offsetAt(position) - 20000)) < 0)
      return help;
    // Only keep the popup when it belongs to this call.
    const idx = prev.activeSignature ?? 0;
    const tail = parseTail(prev.signatures[idx]?.label ?? '');
    if (tail?.name && lastSegment(tail.name) !== span.funcName)
      return help;
    return prev;
  }

  /**
   * Called from the provideSignatureHelp middleware after next(). Returns
   * the help unchanged; rewriting happens asynchronously.
   */
  handle(document: vscode.TextDocument, position: vscode.Position,
         context: vscode.SignatureHelpContext,
         help: vscode.SignatureHelp | null | undefined): void {
    const prev = context.activeSignatureHelp;
    if (!prev || !help)
      return;
    const idx = prev.activeSignature ?? 0;
    const chosen = prev.signatures[idx];
    if (!chosen?.label)
      return;

    const span = findCallSpan(document, position);
    if (!span)
      return;
    const { openParen, regionStart, regionEnd, funcName } = span;

    // The signature label's function name must match the call we found —
    // guards against signature help for a different (e.g. nested) call.
    const chosenTail = parseTail(chosen.label);
    if (!chosenTail)
      return;
    const labelName = lastSegment(chosenTail.name);
    if (labelName && funcName && labelName !== funcName)
      return;

    const text = document.getText();
    const currentTail = text.slice(regionStart, regionEnd);
    const curTail = parseTail(currentTail);
    if (!curTail)
      return;
    // Already showing this overload — nothing to do (also prevents loops).
    if (norm(curTail.raw) === norm(chosenTail.raw))
      return;

    const knownTails = help.signatures
      .map((s) => parseTail(s.label))
      .filter((t): t is NonNullable<typeof t> => t !== null);
    if (knownTails.length === 0)
      return;

    const key = `${document.uri.toString()}|${funcName}|${openParen}`;
    if (this.applied.get(key) === chosen.label)
      return;
    if (this.applied.size > 500)
      this.applied.clear();

    this.rewrite(document, span, chosenTail, curTail, knownTails,
                 chosen.label, key)
      .catch((e) => this.log(`overload switch failed: ${e}`));
  }

  private async rewrite(
      document: vscode.TextDocument,
      span: { regionStart: number; regionEnd: number },
      chosen: TailInfo, cur: TailInfo,
      known: TailInfo[], chosenLabel: string, key: string): Promise<void> {
    // --- template argument list ---
    let tplText = '';
    let tplSlots = 0;
    if (chosen.tpl !== null) {
      const chosenTplItems = splitTop(chosen.tpl);
      const curTpl = cur.tpl;
      const untouched = curTpl === null ||
          known.some((k) => k.tpl !== null && norm(k.tpl) === norm(curTpl));
      if (untouched) {
        tplSlots = chosenTplItems.length;
        tplText = '<' + chosenTplItems.map((t, i) =>
          `\${${i + 1}:${escSnippet(t)}}`).join(', ') + '>';
      } else {
        // User edited the template args — preserve their text verbatim.
        tplText = '<' + curTpl + '>';
      }
    }
    // chosen.tpl === null -> drop any template args (non-template overload).

    // --- parameter list ---
    const parts: string[] = [];
    for (let i = 0; i < chosen.params.length; ++i) {
      const decl = chosen.params[i] ?? '';
      const curParam = i < cur.params.length ? (cur.params[i] ?? '') : '';
      const untouched = curParam === '' ||
          known.some((k) => {
            const kp = k.params[i];
            return kp !== undefined &&
                   norm(stripDefault(kp)) === norm(curParam);
          });
      // Untouched slots get the new overload's declaration as a snippet
      // placeholder; user-typed arguments are preserved verbatim (still as
      // a placeholder so tab-navigation continues to work).
      const text = untouched || curParam === '' ? decl : curParam;
      parts.push(`\${${tplSlots + i + 1}:${escSnippet(text)}}`);
    }
    const snippet = tplText + '(' + parts.join(', ') + '$0)';

    const start = document.positionAt(span.regionStart);
    const end = document.positionAt(span.regionEnd);
    const edit = new vscode.WorkspaceEdit();
    edit.delete(document.uri, new vscode.Range(start, end));
    if (!(await vscode.workspace.applyEdit(edit)))
      return;

    const ed = vscode.window.activeTextEditor;
    const plain = chosen.raw;
    if (!ed || ed.document.uri.toString() !== document.uri.toString()) {
      const e2 = new vscode.WorkspaceEdit();
      e2.insert(document.uri, start, plain);
      await vscode.workspace.applyEdit(e2);
      this.applied.set(key, chosenLabel);
      return;
    }
    ed.selection = new vscode.Selection(start, start);
    try {
      await vscode.commands.executeCommand('editor.action.insertSnippet',
                                           { snippet });
      this.applied.set(key, chosenLabel);
      this.log(`overload switch: ${chosen.name} -> ${chosenLabel}`);
    } catch {
      const e2 = new vscode.WorkspaceEdit();
      e2.insert(document.uri, start, plain);
      await vscode.workspace.applyEdit(e2);
      this.applied.set(key, chosenLabel);
    }
  }
}

interface CallSpan {
  openParen: number;
  regionStart: number;
  regionEnd: number;
  funcName: string;
}

interface TailInfo {
  /** function name (may be qualified), '' for bare tails */
  name: string;
  /** template argument list inner text, null when absent */
  tpl: string | null;
  /** top-level parameter texts */
  params: string[];
  /** the `<tpl>(params)` tail exactly as it appears in the label/doc */
  raw: string;
}

const norm = (s: string) => s.replace(/\s+/g, '');

function lastSegment(name: string): string {
  const i = name.lastIndexOf('::');
  return i < 0 ? name : name.slice(i + 2);
}

function escSnippet(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/\}/g, '\\}');
}

/** Split on top-level commas, tracking <>()[] depth and strings. */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; ++i) {
    const c = s[i];
    if (c === '"' || c === "'") {
      const q = c;
      for (++i; i < s.length && s[i] !== q; ++i)
        if (s[i] === '\\') ++i;
      continue;
    }
    if (c === '<' || c === '(' || c === '[' || c === '{') ++depth;
    else if (c === '>' || c === ')' || c === ']' || c === '}') {
      if (depth > 0) --depth;
    } else if (c === ',' && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out.map((p) => p.trim()).filter((p) => p.length > 0);
}

/** Remove a top-level default argument (` = expr`) for comparisons. */
function stripDefault(param: string): string {
  let depth = 0;
  for (let i = 0; i < param.length; ++i) {
    const c = param[i];
    if (c === '<' || c === '(' || c === '[') ++depth;
    else if (c === '>' || c === ')' || c === ']') { if (depth) --depth; }
    else if (c === '=' && depth === 0) {
      const p = param[i - 1], n = param[i + 1];
      if (p !== '=' && p !== '!' && p !== '<' && p !== '>' &&
          n !== '=' && n !== '>')
        return param.slice(0, i).trim();
    }
  }
  return param;
}

/** Match the ')' for the '(' at `open`, skipping strings/comments. */
function matchParen(text: string, open: number): number {
  let depth = 0;
  let state: 'code' | 'line' | 'block' | 'str' | 'chr' = 'code';
  for (let i = open; i < text.length; ++i) {
    const c = text[i], n = text[i + 1];
    switch (state) {
    case 'line':
      if (c === '\n') state = 'code';
      break;
    case 'block':
      if (c === '*' && n === '/') { state = 'code'; ++i; }
      break;
    case 'str':
      if (c === '\\') ++i;
      else if (c === '"') state = 'code';
      break;
    case 'chr':
      if (c === '\\') ++i;
      else if (c === "'") state = 'code';
      break;
    default:
      if (c === '/' && n === '/') { state = 'line'; ++i; }
      else if (c === '/' && n === '*') { state = 'block'; ++i; }
      else if (c === '"') state = 'str';
      else if (c === "'") state = 'chr';
      else if (c === '(') ++depth;
      else if (c === ')' && --depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Parse a signature-help label (`Name<tpl>(params) -> ret`) or a bare call
 * tail (`<tpl>(params)` / `(params)`) into its parts. Returns null when no
 * parameter list is present.
 */
function parseTail(text: string): TailInfo | null {
  const open = text.indexOf('(');
  if (open < 0)
    return null;
  const close = matchParen(text, open);
  if (close < 0)
    return null;

  const head = text.slice(0, open);
  let h = head.length - 1;
  while (h >= 0 && /\s/.test(head.charAt(h))) --h;
  let tpl: string | null = null;
  let name = head;
  let rawStart = open;
  if (h >= 0 && head.charAt(h) === '>') {
    let d = 0, k = h;
    for (; k >= 0; --k) {
      if (head[k] === '>') ++d;
      else if (head[k] === '<' && --d === 0) break;
    }
    if (k >= 0) {
      tpl = head.slice(k + 1, h);
      name = head.slice(0, k);
      rawStart = k;
    }
  }
  const paramsRaw = text.slice(open + 1, close);
  return {
    name: name.trim(),
    tpl,
    params: splitTop(paramsRaw),
    raw: text.slice(rawStart, close + 1),
  };
}

/**
 * Locate the call surrounding `position`: the innermost unmatched '(' before
 * the cursor, its matching ')', the `<tpl>`/`(` region to replace, and the
 * function name preceding it.
 */
function findCallSpan(document: vscode.TextDocument,
                      position: vscode.Position): CallSpan | null {
  const text = document.getText();
  const posOff = document.offsetAt(position);
  const start = Math.max(0, posOff - 20000);

  // When the caret sits inside a `Name<...>` template-arg list, the call's
  // '(' is *ahead* of the cursor — the backward paren scan can't see it.
  // Try locating the call through the enclosing angle brackets first
  // (mirrors the server-side signature-help offset relocation).
  let open = findTemplateCallParen(text, posOff, start);

  // Otherwise: backward scan for the innermost unmatched '('.
  if (open < 0) {
    let depth = 0;
    for (let i = posOff - 1; i >= start; --i) {
      const c = text.charAt(i);
      if (c === ')') ++depth;
      else if (c === '(') {
        if (depth === 0) { open = i; break; }
        --depth;
      }
    }
  }
  if (open < 0)
    return null;
  const close = matchParen(text, open);
  if (close < posOff || close < 0)
    return null;

  // Walk back over whitespace; optional template args; then the name.
  let j = open - 1;
  while (j >= 0 && /\s/.test(text.charAt(j))) --j;
  let regionStart = open;
  if (j >= 0 && text.charAt(j) === '>') {
    let d = 0;
    for (; j >= 0; --j) {
      if (text[j] === '>') ++d;
      else if (text[j] === '<' && --d === 0) break;
    }
    if (j >= 0)
      regionStart = j;
    while (j >= 0 && /\s/.test(text.charAt(j))) --j;
  }
  // Function name: maximal run of identifier/qualifier chars before the
  // template-args-or-paren region.
  let nameStart = j;
  while (nameStart >= 0 &&
         /[A-Za-z0-9_:~]/.test(text.charAt(nameStart))) --nameStart;
  ++nameStart;
  const rawName = text.slice(nameStart, j + 1);
  const seg = rawName.split('::').pop() ?? '';
  const funcName = seg.replace(/[^A-Za-z0-9_~]/g, '');

  return { openParen: open, regionStart, regionEnd: close + 1, funcName };
}

/** Match the '>' for the '<' at `open`, skipping strings/chars. */
function matchAngle(text: string, open: number): number {
  let depth = 1;
  for (let i = open + 1; i < text.length; ++i) {
    const c = text.charAt(i);
    if (c === '"' || c === "'") {
      const q = c;
      for (++i; i < text.length && text.charAt(i) !== q; ++i)
        if (text.charAt(i) === '\\') ++i;
      continue;
    }
    if (c === '<') ++depth;
    else if (c === '>' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Locate the '(' of a call whose template-argument list encloses `pos`:
 * `Name<...here...>(`. Returns the paren offset, or -1. Mirrors the
 * server-side relocation in clangd's signatureHelp().
 */
function findTemplateCallParen(text: string, pos: number,
                               start: number): number {
  const opens: number[] = [];
  let depth = 0;
  for (let i = pos - 1; i >= start; --i) {
    const c = text.charAt(i);
    if (c === '(' || c === ')' || c === ';' || c === '{' || c === '}' ||
        c === '=')
      break;
    if (c === '>') ++depth;
    else if (c === '<') {
      if (depth > 0) --depth;
      else opens.push(i);
    }
  }
  for (const open of opens) {
    const close = matchAngle(text, open);
    if (close < 0)
      continue;
    let k = close + 1;
    while (k < text.length && /\s/.test(text.charAt(k))) ++k;
    if (text.charAt(k) === '(')
      return k;
  }
  return -1;
}
