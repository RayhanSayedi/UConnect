import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
  analyzeCpp,
  analyzeHeader,
  cutDefault,
  matchBrace,
  matchPairs,
  matchParen,
  stripNoise,
  ParsedClass,
  ParsedFunction,
  FileAnalysis,
  splitTop,
} from '../unreal/functionPairs';
import { parseMacroArgs } from '../unreal/specifiers';
import { includeInsertLine } from './autoInclude';
import { Logger } from '../core/logger';

const log = new Logger('ui.funcsync');

const HEADER_RE = /\.(h|hh|hpp|hxx)$/i;
const CPP_RE = /\.(c|cc|cpp|cxx|m|mm)$/i;

interface SyncArgs {
  direction: 'implement' | 'declare' | 'onrep' | 'registerRep';
  sourceUri: string;
  targetPath: string;
  fn?: ParsedFunction;
  classes?: ParsedClass[];
  /** 'onrep'/'registerRep' direction extras. */
  headerPath?: string;
  className?: string;
  fnName?: string;
  propName?: string;
}

/** Name of the class/struct whose body contains `offset`, if any. */
function enclosingClassName(classes: ParsedClass[], offset: number): string | undefined {
  return classes.find((c) => offset > c.bodyStart && offset < c.bodyEnd)?.name;
}

/**
 * Member name declared right after a macro's closing paren. `text` must be
 * noise-stripped. Returns the last identifier before `= ; { ( [` — i.e.
 * the declared name — plus its offset.
 */
function memberNameAfter(
  text: string,
  from: number,
): { name: string; offset: number } | undefined {
  const limit = Math.min(text.length, from + 500);
  let end = from;
  while (end < limit && !'=;{(['.includes(text[end]!)) end++;
  const segment = text.slice(from, end);
  let last: { name: string; offset: number } | undefined;
  for (const m of segment.matchAll(/[A-Za-z_]\w*/g)) {
    last = { name: m[0], offset: from + m.index! };
  }
  return last;
}

/** Counterpart file path for a header/cpp, or null. */
function counterpartPath(docPath: string): { path: string; isHeader: boolean } | null {
  const dir = path.dirname(docPath);
  const base = path.basename(docPath, path.extname(docPath));
  if (HEADER_RE.test(docPath)) {
    for (const ext of ['.cpp', '.cc', '.cxx']) {
      const p = path.join(dir, base + ext);
      if (fs.existsSync(p)) return { path: p, isHeader: false };
    }
    return { path: path.join(dir, base + '.cpp'), isHeader: false };
  }
  if (CPP_RE.test(docPath)) {
    for (const ext of ['.h', '.hpp', '.hh']) {
      const p = path.join(dir, base + ext);
      if (fs.existsSync(p)) return { path: p, isHeader: true };
    }
    return null;
  }
  return null;
}

/**
 * CodeLens "Implement in Foo.cpp" / "Declare in Foo.h" on functions that
 * lack their counterpart. Driven by the same signature matcher as the
 * tests — only genuinely unmatched functions get a lens.
 */
type SyncMode = 'disable' | 'project' | 'engine' | 'all';

export class UConnectFunctionSyncProvider implements vscode.CodeLensProvider {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changeEmitter.event;
  private readonly cache = new Map<string, { mtime: number; text: string }>();

  constructor(private readonly getSnapshot: () => { engine?: { rootPath: string } | null } | null) {}

  refresh(): void {
    this.changeEmitter.fire();
  }

  dispose(): void {
    this.changeEmitter.dispose();
  }

  private mode(): SyncMode {
    const v = vscode.workspace.getConfiguration('uconnect').get<string | boolean>('functionSync', 'project');
    if (v === true) return 'all';
    if (v === false) return 'disable';
    return (['disable', 'project', 'engine', 'all'] as const).includes(v as SyncMode)
      ? (v as SyncMode)
      : 'project';
  }

  /** 'engine' when the file lives under the engine install root. */
  private areaOf(fsPath: string): 'engine' | 'project' {
    const root = this.getSnapshot()?.engine?.rootPath;
    if (root && (fsPath === root || fsPath.startsWith(root + path.sep))) return 'engine';
    return 'project';
  }

  private readFile(p: string): string | null {
    try {
      const st = fs.statSync(p);
      const hit = this.cache.get(p);
      if (hit && hit.mtime === st.mtimeMs) return hit.text;
      const text = fs.readFileSync(p, 'utf8');
      this.cache.set(p, { mtime: st.mtimeMs, text });
      return text;
    } catch {
      return null;
    }
  }

  provideCodeLenses(document: vscode.TextDocument, _token: vscode.CancellationToken): vscode.CodeLens[] {
    const mode = this.mode();
    if (mode === 'disable') return [];
    const isHeader = HEADER_RE.test(document.fileName);
    const isCpp = CPP_RE.test(document.fileName);
    if (!isHeader && !isCpp) return [];
    const area = this.areaOf(document.fileName);
    if (mode !== 'all' && mode !== area) return [];

    const cp = counterpartPath(document.fileName);
    if (!cp) return [];

    const selfText = document.getText();
    // Missing .cpp is fine for headers — the command creates it. A missing
    // .h means there's nowhere to declare, so cpp docs bail out.
    const otherText = this.readFile(cp.path) ?? (isHeader ? '' : null);
    if (otherText === null) return [];

    try {
      const self: FileAnalysis = isHeader ? analyzeHeader(selfText) : analyzeCpp(selfText);
      const other: FileAnalysis = cp.isHeader ? analyzeHeader(otherText) : analyzeCpp(otherText);
      const { missingImpl, missingDecl } = isHeader
        ? matchPairs(self, other)
        : matchPairs(other, self);

      const lenses: vscode.CodeLens[] = [];
      const targetName = path.basename(cp.path);

      // Names referenced by ReplicatedUsing= — used both for the OnRep
      // contract lenses below and to label matching 'Implement' lenses.
      // The header text is selfText for .h docs, otherText for .cpp docs.
      const onrepNames = new Set<string>();
      {
        const headerText = isHeader ? selfText : otherText;
        if (headerText !== null) {
          for (const m of stripNoise(headerText).matchAll(
            /\bReplicatedUsing\s*=\s*([A-Za-z_]\w*)/gi,
          )) {
            onrepNames.add(m[1]!.toLowerCase());
          }
        }
      }

      if (isHeader) {
        for (const fn of missingImpl) {
          const pos = document.positionAt(fn.offset);
          const isOnrep = onrepNames.has(fn.name.toLowerCase());
          lenses.push(
            new vscode.CodeLens(new vscode.Range(pos, pos), {
              title: isOnrep
                ? `UConnect: Implement ${fn.name} in ${targetName}`
                : `UConnect: Implement in ${targetName}`,
              command: 'uconnect.functionSync',
              arguments: [{
                direction: 'implement',
                sourceUri: document.uri.toString(),
                targetPath: cp.path,
                fn,
              } satisfies SyncArgs],
            }),
          );
        }

        // ReplicatedUsing=OnRep_X creates a contract UHT checks but clangd
        // can't see. If no OnRep_X function exists at all, offer to generate
        // both the header decl and the cpp impl in one shot.
        const stripped = stripNoise(selfText);
        const rr = /\bReplicatedUsing\s*=\s*([A-Za-z_]\w*)/gi;
        const seenOnrep = new Set<string>();
        let rm: RegExpExecArray | null;
        while ((rm = rr.exec(stripped)) !== null) {
          const fnName = rm[1]!;
          const key = fnName.toLowerCase();
          if (seenOnrep.has(key)) continue;
          seenOnrep.add(key);
          const declExists = self.functions.some((f) => f.name.toLowerCase() === key);
          // UHT requires the OnRep to be a UFUNCTION — a plain
          // `void OnRep_X();` fails with "Replication notification
          // function not found". Offer to fix whichever half is missing.
          const hasUfn = new RegExp(
            `UFUNCTION\\s*\\([^)]*\\)[^;{}]*\\b${escapeRegExp(fnName)}\\s*\\(`,
          ).test(stripNoise(selfText));
          if (declExists && hasUfn) continue; // pair-sync lenses cover the impl side
          // The command skips whichever half already exists — the title
          // must say the same thing.
          const implExists = other.functions.some(
            (f) => f.name.toLowerCase() === key,
          );
          const pos = document.positionAt(rm.index);
          lenses.push(
            new vscode.CodeLens(new vscode.Range(pos, pos), {
              title: declExists
                ? `UConnect: Add UFUNCTION to ${fnName}`
                : implExists
                  ? `UConnect: Add ${fnName} (decl)`
                  : `UConnect: Add ${fnName} (decl + impl)`,
              command: 'uconnect.functionSync',
              arguments: [{
                direction: 'onrep',
                sourceUri: document.uri.toString(),
                targetPath: cp.path,
                headerPath: document.fileName,
                className: enclosingClassName(self.classes, rm.index),
                fnName,
              } satisfies SyncArgs],
            }),
          );
        }

        // UPROPERTY(Replicated) must be registered via DOREPLIFETIME in
        // GetLifetimeReplicatedProps — a missing registration fails
        // silently at runtime (property just never replicates).
        const cppStripped = stripNoise(otherText);
        const registered = new Set<string>();
        for (const m of cppStripped.matchAll(
          /\bDOREPLIFETIME(?:_CONDITION)?\s*\(\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)/g,
        )) {
          registered.add(`${m[1]}::${m[2]}`.toLowerCase());
        }
        const hStripped = stripNoise(selfText);
        const repSeen = new Set<string>();
        for (const { macro, nameStart, close, args } of parseMacroArgs(hStripped)) {
          if (macro !== 'UPROPERTY') continue;
          if (!args.some((a) => a.name.toLowerCase() === 'replicated')) continue;
          const member = memberNameAfter(hStripped, close + 1);
          if (!member) continue;
          const cls = self.classes.find(
            (c) => nameStart > c.bodyStart && nameStart < c.bodyEnd,
          );
          // Struct members replicate through their owner — only check
          // class-level properties.
          if (!cls || cls.isStruct) continue;
          const key = `${cls.name}::${member.name}`.toLowerCase();
          if (registered.has(key) || repSeen.has(key)) continue;
          repSeen.add(key);
          // The command also ensures GetLifetimeReplicatedProps exists —
          // say in the title which halves it will add.
          const glrDeclMissing = !self.functions.some(
            (f) => f.name === 'GetLifetimeReplicatedProps' && f.className === cls.name,
          );
          const glrImplMissing = !other.functions.some(
            (f) => f.name === 'GetLifetimeReplicatedProps' && f.className === cls.name,
          );
          const glrSuffix =
            glrDeclMissing && glrImplMissing ? ' (decl + impl)'
            : glrDeclMissing ? ' (decl)'
            : glrImplMissing ? ' (impl)'
            : '';
          const pos = document.positionAt(member.offset);
          lenses.push(
            new vscode.CodeLens(new vscode.Range(pos, pos), {
              title: `UConnect: register ${member.name} in GetLifetimeReplicatedProps${glrSuffix}`,
              command: 'uconnect.functionSync',
              arguments: [{
                direction: 'registerRep',
                sourceUri: document.uri.toString(),
                targetPath: cp.path,
                className: cls.name,
                propName: member.name,
              } satisfies SyncArgs],
            }),
          );
        }
      } else {
        for (const fn of missingDecl) {
          const pos = document.positionAt(fn.offset);
          // Same check the command applies — show it in the title so the
          // user knows the generated decl will carry virtual+override.
          const hdrCls = fn.className
            ? other.classes.find((c) => c.name === fn.className)
            : undefined;
          const isOverride =
            !!hdrCls && hdrCls.bases.length > 0 && KNOWN_ENGINE_OVERRIDES.has(fn.name);
          const isRepNotify =
            /^onrep_/i.test(fn.name) || onrepNames.has(fn.name.toLowerCase());
          lenses.push(
            new vscode.CodeLens(new vscode.Range(pos, pos), {
              title:
                `UConnect: Declare in ${targetName}` +
                `${isOverride ? ' w/ Override' : ''}` +
                `${isRepNotify ? ' w/ UFUNCTION' : ''}`,
              command: 'uconnect.functionSync',
              arguments: [{
                direction: 'declare',
                sourceUri: document.uri.toString(),
                targetPath: cp.path,
                fn,
                classes: other.classes,
              } satisfies SyncArgs],
            }),
          );
        }
      }
      return lenses;
    } catch (e) {
      log.warn(`function sync analysis failed for ${document.fileName}`, e);
      return [];
    }
  }
}

/* ------------------------------------------------------------------ */
/* Snippet generation                                                  */
/* ------------------------------------------------------------------ */

/** Impl name in .cpp: BlueprintNativeEvent decls implement as _Implementation. */
function implName(fn: ParsedFunction): string {
  return fn.isBlueprintNativeEvent ? `${fn.name}_Implementation` : fn.name;
}

/** Decl name in .h: strip _Implementation (assumed BlueprintNativeEvent). */
function declName(fn: ParsedFunction): string {
  return fn.name.endsWith('_Implementation')
    ? fn.name.slice(0, -'_Implementation'.length)
    : fn.name;
}

/**
 * Re-indents multi-line parameter lists for the insertion context.
 * Params copied from a header carry the class-body indent; in a .cpp they
 * should be one level, in a header two. Common leading indent is removed
 * first so relative structure survives. Line-leading whitespace only —
 * string literals can't span lines, so contents are never touched.
 */
function reindentParams(params: string, contIndent: string, closeIndent: string): string {
  if (!params.includes('\n')) return params;
  const lines = params.split('\n');
  const cont = lines.slice(1);
  // Common indent prefix across non-empty continuation lines.
  let common: string | null = null;
  for (const l of cont) {
    if (!l.trim()) continue;
    const ind = l.match(/^\s*/)![0];
    if (common === null) common = ind;
    else {
      let k = 0;
      while (k < common.length && k < ind.length && common[k] === ind[k]) k++;
      common = common.slice(0, k);
    }
  }
  const width = common?.length ?? 0;
  const out = cont.map((l, idx) => {
    if (!l.trim()) return idx === cont.length - 1 ? closeIndent : '';
    let strip = 0;
    while (strip < width && strip < l.length && /\s/.test(l[strip]!)) strip++;
    const rest = l.slice(strip);
    return contIndent + rest;
  });
  return lines[0] + '\n' + out.join('\n');
}

function signatureText(fn: ParsedFunction, name: string, forImpl: boolean): string {
  const ret = fn.returnType ? `${fn.returnType} ` : '';
  const qual = forImpl && fn.className && !fn.isFree ? `${fn.className}::` : '';
  const params = reindentParams(fn.params, forImpl ? '\t' : '\t\t', forImpl ? '' : '\t');
  const suffix = fn.suffix ? ` ${fn.suffix}` : '';
  return `${ret}${qual}${name}(${params})${suffix}`;
}

/** Argument names for a Super:: call, or null when they can't be known. */
function superArgs(params: string): string | null {
  const trimmed = params.trim();
  if (!trimmed || trimmed === 'void') return '';
  const names: string[] = [];
  for (const p of splitTop(params, ',')) {
    const noDefault = cutDefault(p).trim();
    if (!noDefault) continue;
    const toks = noDefault.split(/\s+/).filter(Boolean);
    // A name requires at least type + name tokens; a lone token is an
    // unnamed parameter we can't forward. The name may carry */& attached
    // (`UWorld *World` → tokens `UWorld`, `*World`).
    if (toks.length < 2) return null;
    const m = /^([*&]*)([A-Za-z_]\w*)$/.exec(toks[toks.length - 1]!);
    if (!m || NAME_KEYWORDS_LIKE.has(m[2]!)) return null;
    names.push(m[2]!);
  }
  return names.join(', ');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const NAME_KEYWORDS_LIKE = new Set(['void', 'int', 'char', 'bool', 'float', 'double', 'auto', 'const']);

/**
 * Well-known engine virtuals (AActor/APawn/ACharacter/APlayerController).
 * C++ definitions never repeat `virtual`/`override`, so an out-of-line impl
 * gives no hint that the header decl needs them — but these names are
 * unambiguous engine overrides, so we add both when the class has a base.
 */
const KNOWN_ENGINE_OVERRIDES = new Set([
  // AActor
  'GetLifetimeReplicatedProps', 'BeginPlay', 'EndPlay', 'Tick', 'Destroyed',
  'FellOutOfWorld', 'ReceiveHit', 'ReceiveAnyDamage', 'TakeDamage',
  'NotifyHit', 'ReceiveTick', 'ReceiveBeginPlay', 'ReceiveEndPlay',
  'ReceiveDestroyed', 'LifeSpanExpired', 'GetActorLocation',
  // APawn
  'PossessedBy', 'UnPossessed', 'Restart', 'NotifyControllerChanged',
  'SetupPlayerInputComponent', 'GetPawnViewLocation', 'GetViewRotation',
  'FaceRotation', 'GetController',
  // ACharacter
  'Jump', 'StopJumping', 'Crouch', 'UnCrouch', 'OnStartCrouch',
  'OnEndCrouch', 'LaunchCharacter', 'StopAnimMontage',
  // APlayerController
  'SetupInputComponent', 'PlayerTick', 'GetPlayerViewPoint',
  'GetFocalLocation', 'SetViewTarget',
]);

async function openOrCreate(targetPath: string, seed?: string): Promise<vscode.TextDocument> {
  const uri = vscode.Uri.file(targetPath);
  const existing = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (existing) return existing;
  if (seed !== undefined && !fs.existsSync(targetPath)) {
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(seed));
  }
  return vscode.workspace.openTextDocument(uri);
}

/** Insert `text` at `offset` in the document. */
async function insertAt(doc: vscode.TextDocument, offset: number, text: string): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.insert(doc.uri, doc.positionAt(offset), text);
  await vscode.workspace.applyEdit(edit);
}

/**
 * Inserts `declText` into the header — after the last code line of the
 * class for members (adding `public:` when the last section is private),
 * normalizing the tail to exactly three blank lines before `}`, or at EOF
 * for free functions. Returns the insertion offset and prefix used.
 */
async function insertDeclInHeader(
  doc: vscode.TextDocument,
  className: string | undefined,
  declText: string,
): Promise<{ offset: number; prefix: string }> {
  const live = doc.getText();
  const liveAnalysis = analyzeHeader(live);
  const cls = className ? liveAnalysis.classes.find((c) => c.name === className) : undefined;
  let offset = live.length;
  let prefix = '\n';
  let suffix = '\n';
  let replaceEnd = -1;
  if (cls) {
    // Anchor just past the last non-whitespace content in the class body —
    // NOT at bodyEnd, which sits after however many blank lines the user
    // left at the bottom. The whitespace tail is replaced wholesale so the
    // class always ends with exactly three blank lines before '}'.
    let i = cls.bodyEnd;
    while (i > cls.bodyStart && /\s/.test(live[i - 1]!)) i--;
    offset = i;
    replaceEnd = cls.bodyEnd;
    const body = live.slice(cls.bodyStart, cls.bodyEnd);
    const labels = [...body.matchAll(/(?:^|\n)[ \t]*(public|private|protected)[ \t]*:/g)];
    const last = labels.length ? labels[labels.length - 1]![1]! : null;
    const needPublic = last === 'private' || (last === null && !cls.isStruct);
    // If the last content line is itself an access label, don't add a
    // blank line between the label and the new member.
    const lineStart = live.lastIndexOf('\n', i - 1) + 1;
    const lastLine = live.slice(lineStart, i).trim();
    const isLabel = /^(public|private|protected)\s*:?\s*$/.test(lastLine);
    prefix = needPublic ? '\n\npublic:\n\t' : isLabel ? '\n\t' : '\n\n\t';
    // Only enforce the 3-blank-line tail when the class end sits close to
    // the code — if the user already left a larger gap, preserve it.
    const tail = live.slice(i, cls.bodyEnd);
    const newlines = (tail.match(/\n/g) ?? []).length;
    suffix = newlines >= 4 ? tail : '\n\n\n\n';
  }
  const edit = new vscode.WorkspaceEdit();
  const text = `${prefix}${declText}${suffix}`;
  if (replaceEnd > offset) {
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(offset), doc.positionAt(replaceEnd)), text);
  } else {
    edit.insert(doc.uri, doc.positionAt(offset), text);
  }
  await vscode.workspace.applyEdit(edit);
  return { offset, prefix };
}

/** Offset just past the last non-whitespace character in `text`. */
function lastCodeOffset(text: string): number {
  let i = text.length;
  while (i > 0 && /\s/.test(text[i - 1]!)) i--;
  return i;
}

/**
 * Appends `body` (no trailing newline) right after the last code in a cpp
 * doc, separated by one blank line. The whitespace tail at EOF is replaced:
 * a larger existing gap is preserved, a tight one is padded to three blank
 * lines — the same end-of-scope rule insertDeclInHeader uses for `}`.
 * Returns the offset where `body` was inserted.
 */
async function appendCppBlock(doc: vscode.TextDocument, body: string): Promise<number> {
  const text = doc.getText();
  const offset = lastCodeOffset(text);
  const tail = text.slice(offset);
  const newlines = (tail.match(/\n/g) ?? []).length;
  const suffix = newlines >= 4 ? tail : '\n\n\n\n';
  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    doc.uri,
    new vscode.Range(doc.positionAt(offset), doc.positionAt(text.length)),
    `\n\n${body}${suffix}`,
  );
  await vscode.workspace.applyEdit(edit);
  return offset;
}

/** Appends `sig { }` after the last code and returns the cursor offset inside the body. */
async function appendImpl(doc: vscode.TextDocument, sig: string): Promise<number> {
  const offset = await appendCppBlock(doc, `${sig}\n{\n\t\n}`);
  return offset + `\n\n${sig}\n{\n\t`.length;
}

async function revealAt(doc: vscode.TextDocument, offset: number): Promise<void> {
  const editor = await vscode.window.showTextDocument(doc);
  const pos = doc.positionAt(offset);
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

export interface FunctionSyncHooks {
  /**
   * Called after an action may have changed reflection-visible decls —
   * lets the host re-run UHT staleness analysis (e.g. a new
   * BlueprintNativeEvent needs its _Implementation decl regenerated).
   */
  onHeaderChanged?: (headerPath: string) => void;
}

export async function runFunctionSync(args: SyncArgs, hooks?: FunctionSyncHooks): Promise<void> {
  const log = new Logger('ui.funcsync.cmd');
  try {
    if (args.direction === 'implement' && args.fn) {
      const headerPath = vscode.Uri.parse(args.sourceUri).fsPath;
      const headerBase = path.basename(headerPath, path.extname(headerPath));
      const existed = fs.existsSync(args.targetPath);
      const doc = await openOrCreate(
        args.targetPath,
        existed ? undefined : `#include "${headerBase}.h"\n`,
      );
      const fn = args.fn;
      const sig = signatureText(fn, implName(fn), true);
      // UE convention: overrides start with a Super:: call — but ONLY when
      // a parent implementation is guaranteed to exist. `virtual` alone or
      // BlueprintNativeEvent does NOT imply that (a new virtual/event has
      // no Super:: — `Super::TakingDamage_Implementation` fails to compile
      // when AActor has no TakingDamage). Super is safe when:
      //  - the decl says `override` (parent must have the function), or
      //  - the name is a known engine virtual and the class has a base.
      const isCtorDtor = fn.className !== undefined && (fn.name === fn.className || fn.name.startsWith('~'));
      let isKnownEngineOverride = false;
      if (!isCtorDtor && !fn.isFree && fn.className && KNOWN_ENGINE_OVERRIDES.has(fn.name)) {
        try {
          const hCls = analyzeHeader(fs.readFileSync(headerPath, 'utf8')).classes
            .find((c) => c.name === fn.className);
          isKnownEngineOverride = !!hCls && hCls.bases.length > 0;
        } catch { /* unreadable header — treat as not an override */ }
      }
      const wantsSuper =
        !isCtorDtor && !fn.isFree &&
        (/\boverride\b/.test(fn.rawSuffix) || isKnownEngineOverride);
      const superCall = wantsSuper ? superArgs(fn.params) : null;

      let inner: string;
      let cursorRel: number;
      if (superCall !== null) {
        const call = `\n{\n\tSuper::${implName(fn)}(${superCall});\n\n\t\n}`;
        inner = call;
        // Cursor on the blank line two lines below the Super call, after
        // the indent — include the '\t' so the caret isn't at column 0.
        cursorRel = `\n{\n\tSuper::${implName(fn)}(${superCall});\n\n\t`.length;
      } else {
        inner = `\n{\n\t\n}`;
        cursorRel = `\n{\n\t`.length;
      }

      const insertOffset = await appendCppBlock(doc, `${sig}${inner}`);
      await revealAt(doc, insertOffset + `\n\n${sig}`.length + cursorRel);
      // BNE impls are declared in UHT-generated headers — nudge the host
      // to re-check staleness so UHT regenerates them.
      if (fn.isBlueprintNativeEvent) hooks?.onHeaderChanged?.(headerPath);
      log.info(`implemented ${fn.qualifiedName} in ${args.targetPath}`);
    } else if (args.direction === 'declare' && args.fn) {
      const doc = await openOrCreate(args.targetPath);
      let decl = signatureText(args.fn, declName(args.fn), false);
      // Engine overrides: cpp impls can't show `virtual`/`override`, so add
      // them for known engine virtual names when the class derives from a
      // base. Skip if the signature somehow already carries `virtual`.
      const cls = args.fn.className
        ? analyzeHeader(doc.getText()).classes.find((c) => c.name === args.fn!.className)
        : undefined;
      if (
        cls && cls.bases.length > 0 &&
        KNOWN_ENGINE_OVERRIDES.has(args.fn.name) &&
        !/\bvirtual\b/.test(decl)
      ) {
        decl = `virtual ${decl} override`;
      }
      // RepNotify contract: a function named by ReplicatedUsing= (or the
      // OnRep_ convention) must be a UFUNCTION — UHT's validation only
      // sees UFUNCTION declarations, so a plain decl fails the build.
      const fnNameLower = args.fn.name.toLowerCase();
      const isRepNotify =
        /^onrep_/i.test(args.fn.name) ||
        [...stripNoise(doc.getText()).matchAll(/\bReplicatedUsing\s*=\s*([A-Za-z_]\w*)/gi)]
          .some((m) => m[1]!.toLowerCase() === fnNameLower);
      if (isRepNotify) {
        decl = `UFUNCTION()\n\t${decl}`;
      }
      const ins = await insertDeclInHeader(doc, args.fn.className, decl + ';');
      // Park the cursor right after the inserted decl's ';' — locate it
      // in the fresh text rather than trusting offset math.
      const declRe = new RegExp(`${escapeRegExp(declName(args.fn))}\\s*\\([^)]*\\)\\s*;`);
      const dm = declRe.exec(doc.getText().slice(ins.offset));
      await revealAt(doc, ins.offset + (dm ? dm.index + dm[0].length : ins.prefix.length + decl.length + 1));
      hooks?.onHeaderChanged?.(args.targetPath);
      log.info(`declared ${args.fn.name} in ${args.targetPath}`);
    } else if (args.direction === 'onrep' && args.fnName) {
      // ReplicatedUsing contract: ensure `void OnRep_X()` is declared in the
      // header class and defined in the cpp. Skip whichever already exists.
      const fnName = args.fnName;
      const key = fnName.toLowerCase();

      const headerDoc = await openOrCreate(args.headerPath!);
      const hAnalysis = analyzeHeader(headerDoc.getText());
      const hText = headerDoc.getText();
      const fnDecl = hAnalysis.functions.find((f) => f.name.toLowerCase() === key);
      if (!fnDecl) {
        // UHT's RepNotify validation only sees UFUNCTIONs — the decl must
        // carry UFUNCTION() or UHT reports "not found".
        await insertDeclInHeader(headerDoc, args.className, `UFUNCTION()\n\tvoid ${fnName}();`);
      } else {
        // Decl exists but may lack UFUNCTION() — add it before the decl.
        const ufnRe = new RegExp(
          `UFUNCTION\\s*\\([^)]*\\)[^;{}]*\\b${escapeRegExp(fnName)}\\s*\\(`,
        );
        if (!ufnRe.test(stripNoise(hText))) {
          // Statement start = just past the previous ; { } : boundary,
          // skipping whitespace — covers `public:` labels and GENERATED_BODY.
          let i = fnDecl.offset;
          while (i > 0 && !';{}:'.includes(hText[i - 1]!)) i--;
          // Skip whitespace AND comments so UFUNCTION() lands directly
          // before the declaration, not before a leading comment.
          for (;;) {
            while (i < hText.length && /\s/.test(hText[i]!)) i++;
            if (hText[i] === '/' && hText[i + 1] === '/') {
              while (i < hText.length && hText[i] !== '\n') i++;
            } else if (hText[i] === '/' && hText[i + 1] === '*') {
              const e = hText.indexOf('*/', i + 2);
              i = e < 0 ? hText.length : e + 2;
            } else break;
          }
          await insertAt(headerDoc, i, `UFUNCTION()\n\t`);
        }
      }

      // Check the cpp on disk before opening it — if the impl already
      // exists there's nothing to do there, so don't steal focus.
      const existed = fs.existsSync(args.targetPath);
      const cppText = existed ? fs.readFileSync(args.targetPath, 'utf8') : '';
      const implExists = analyzeCpp(cppText).functions.some(
        (f) => f.name.toLowerCase() === key,
      );
      if (implExists || !args.className) {
        // Nothing to do in the cpp — stay in the header and park the
        // cursor right after the OnRep decl's ';'.
        const declRe = new RegExp(`${escapeRegExp(fnName)}\\s*\\([^)]*\\)\\s*;`);
        const dm = declRe.exec(headerDoc.getText());
        if (dm) {
          await revealAt(headerDoc, dm.index + dm[0].length);
        }
        hooks?.onHeaderChanged?.(args.headerPath!);
        log.info(`onrep ${fnName}: impl already exists in ${args.targetPath}`);
        return;
      }
      const headerBase = path.basename(args.headerPath!, path.extname(args.headerPath!));
      const cppDoc = await openOrCreate(
        args.targetPath,
        existed ? undefined : `#include "${headerBase}.h"\n`,
      );
      const sig = `void ${args.className}::${fnName}()`;
      const cursor = await appendImpl(cppDoc, sig);
      await revealAt(cppDoc, cursor);
      hooks?.onHeaderChanged?.(args.headerPath!);
      log.info(`onrep ${fnName} synced in ${args.targetPath}`);
    } else if (args.direction === 'registerRep' && args.className && args.propName) {
      // Insert DOREPLIFETIME(Class, Prop) into GetLifetimeReplicatedProps —
      // or generate the whole override if it's missing. Also ensure the
      // header declares it — an impl without a decl doesn't compile.
      const cls = args.className;
      const prop = args.propName;
      const glrDecl =
        'virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;';
      const headerDoc = await openOrCreate(vscode.Uri.parse(args.sourceUri).fsPath);
      const hAnalysis = analyzeHeader(headerDoc.getText());
      const hCls = hAnalysis.classes.find((c) => c.name === cls);
      if (
        hCls &&
        !hAnalysis.functions.some(
          (f) => f.name === 'GetLifetimeReplicatedProps' && f.className === cls,
        )
      ) {
        await insertDeclInHeader(headerDoc, cls, glrDecl);
      }

      const doc = await openOrCreate(args.targetPath);
      // DOREPLIFETIME lives in Net/UnrealNetwork.h — NOT pulled in by
      // Actor.h. Without it the macro call parses as an undeclared
      // function and clang/UBT fail with a misleading error.
      if (!/UnrealNetwork\.h/.test(doc.getText())) {
        const line = includeInsertLine(doc);
        const incEdit = new vscode.WorkspaceEdit();
        incEdit.insert(doc.uri, new vscode.Position(line, 0), '#include "Net/UnrealNetwork.h"\n');
        await vscode.workspace.applyEdit(incEdit);
        void vscode.window.showInformationMessage(
          `UConnect added #include "Net/UnrealNetwork.h" to ${path.basename(args.targetPath)}`,
        );
      }
      const text = doc.getText();
      const fns = analyzeCpp(text).functions;
      const glr = fns.find(
        (f) => f.name === 'GetLifetimeReplicatedProps' && f.className === cls,
      );
      const regLine = `\tDOREPLIFETIME(${cls}, ${prop});`;

      if (glr) {
        // Insert before the function's closing brace. Between `)` and `{`
        // there can be qualifiers (`const`, `noexcept`, `override`, `&`),
        // ctor init lists, and attributes — scan for the body brace while
        // ignoring anything inside brackets/parens and comments/strings.
        const openP = text.indexOf('(', glr.offset);
        const closeP = openP >= 0 ? matchParen(text, openP) : -1;
        let bodyOpen = -1;
        if (closeP >= 0) {
          const scan = stripNoise(text);
          let b = closeP + 1;
          let depth = 0;
          while (b < scan.length) {
            const c = scan[b]!;
            if (c === '(' || c === '[') depth++;
            else if (c === ')' || c === ']') depth--;
            else if (depth === 0 && c === '{') { bodyOpen = b; break; }
            else if (depth === 0 && c === ';') break;
            b++;
          }
        }
        if (bodyOpen >= 0) {
          const closeB = matchBrace(text, bodyOpen);
          // Stale-lens safety: don't register the same prop twice.
          if (text.slice(bodyOpen, closeB).includes(`DOREPLIFETIME(${cls}, ${prop})`)) {
            log.info(`${prop} already registered in ${args.targetPath}`);
            return;
          }
          // Append after the last ';' in the body, replacing only the
          // whitespace tail up to '}'. Pure insertion — nothing existing
          // is rewritten, so comments/statements can't be lost. Statements
          // pack together, one blank line before '}'. If the last
          // statement is Super:: (no DOREPLIFETIME yet) leave a blank
          // line after it.
          const scan = stripNoise(text);
          let semi = -1;
          for (let i = closeB - 1; i > bodyOpen; i--) {
            if (scan[i] === ';') { semi = i; break; }
          }
          // Only trust `semi` at body depth — a ';' inside a nested block
          // (if/for) would put the registration in the wrong scope.
          let braceBal = 0;
          for (let i = bodyOpen; semi >= 0 && i < semi; i++) {
            if (scan[i] === '{') braceBal++;
            else if (scan[i] === '}') braceBal--;
          }
          if (semi >= 0 && braceBal === 0) {
            const gap = scan.slice(bodyOpen, semi + 1).includes('DOREPLIFETIME') ? '\n' : '\n\n';
            const replacement = `${gap}${regLine}\n`;
            const edit = new vscode.WorkspaceEdit();
            edit.replace(
              doc.uri,
              new vscode.Range(doc.positionAt(semi + 1), doc.positionAt(closeB)),
              replacement,
            );
            await vscode.workspace.applyEdit(edit);
            // Cursor right after the last ';'.
            await revealAt(doc, semi + replacement.length);
            log.info(`registered ${prop} in ${args.targetPath}`);
            return;
          }
          await insertAt(doc, closeB, `${regLine}\n`);
          await revealAt(doc, closeB + regLine.length);
          log.info(`registered ${prop} in ${args.targetPath}`);
          return;
        }
      }

      // No GetLifetimeReplicatedProps — append the full override.
      const sig = `void ${cls}::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const`;
      const body =
        `${sig}\n{\n` +
        `\tSuper::GetLifetimeReplicatedProps(OutLifetimeProps);\n` +
        `\n${regLine}\n` +
        `}`;
      const offset = await appendCppBlock(doc, body);
      // Cursor right after the last ';' — GLRP is conventionally just
      // DOREPLIFETIME* registrations, so there's no body to fill in.
      await revealAt(doc, offset + `\n\n${body}`.length - 2);
      log.info(`created GetLifetimeReplicatedProps with ${prop} in ${args.targetPath}`);
    }
  } catch (e) {
    log.warn('functionSync failed', e);
    vscode.window.showErrorMessage(`UConnect: function sync failed — ${e}`);
  }
}
