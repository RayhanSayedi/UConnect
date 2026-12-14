/**
 * Header/cpp function pair analysis.
 *
 * Parses C++-ish declarations/definitions well enough for UE headers:
 * reflection macros (UPROPERTY/UFUNCTION/...), access specifiers,
 * constructors/destructors/operators, templates, default arguments,
 * BlueprintNativeEvent _Implementation suffixes.
 *
 * Everything here is pure (no vscode) so it can be unit-tested.
 */

export interface ParsedFunction {
  /** Simple name: `Foo`, `~Foo`, `operator==`. */
  name: string;
  /** `Class::Name` when defined out-of-class in a .cpp, else `Name`. */
  qualifiedName: string;
  /** Class name for member functions (from `Class::` or enclosing class). */
  className?: string;
  /** Cleaned return-type / decl-specifier text (templates kept). */
  returnType: string;
  /** Raw parameter text inside the parens (names preserved). */
  params: string;
  /** Cleaned suffix: const/noexcept/ref-qualifiers/trailing return (=0/default stripped). */
  suffix: string;
  /** Raw suffix as written (kept for =0/default/delete detection). */
  rawSuffix: string;
  /** Normalized signature key for matching (name+params+const+ref-qual). */
  signature: string;
  /** False for =0/=default/=delete, inline bodies, BlueprintImplementableEvent. */
  needsImpl: boolean;
  /** True when defined inside the header (inline body). */
  hasBody: boolean;
  isFree: boolean;
  isVirtual: boolean;
  isStatic: boolean;
  isBlueprintNativeEvent: boolean;
  /** Absolute offset of the function name — used for CodeLens placement. */
  offset: number;
  /** Absolute offset just past the declaration/definition header. */
  endOffset: number;
}

export interface ParsedClass {
  name: string;
  isStruct: boolean;
  /** Direct base classes (`class X : public A, public B` → ['A','B']). */
  bases: string[];
  /** Offset of the opening `{`. */
  bodyStart: number;
  /** Offset of the matching `}`. */
  bodyEnd: number;
}

export interface FileAnalysis {
  functions: ParsedFunction[];
  classes: ParsedClass[];
}

export interface SyncResult {
  /** Header decls with no matching .cpp definition. */
  missingImpl: ParsedFunction[];
  /** .cpp definitions with no matching header declaration. */
  missingDecl: ParsedFunction[];
}

/* ------------------------------------------------------------------ */
/* Noise stripping                                                     */
/* ------------------------------------------------------------------ */

/** Blanks out comments and string/char literals, preserving offsets/newlines. */
export function stripNoise(text: string): string {
  const out = text.split('');
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i]!;
    if (c === '/' && text[i + 1] === '/') {
      let j = i;
      while (j < n && text[j] !== '\n') { out[j] = ' '; j++; }
      i = j;
    } else if (c === '/' && text[i + 1] === '*') {
      let j = i;
      while (j < n && !(text[j] === '*' && text[j + 1] === '/')) {
        if (text[j] !== '\n') out[j] = ' ';
        j++;
      }
      if (j < n) { out[j] = ' '; out[j + 1] = ' '; j += 2; }
      i = j;
    } else if (c === '"' || c === "'") {
      const q = c;
      out[i] = ' ';
      i++;
      while (i < n && text[i] !== q) {
        if (text[i] === '\\') {
          out[i] = ' ';
          if (i + 1 < n) { out[i + 1] = ' '; i += 2; continue; }
        }
        if (text[i] !== '\n') out[i] = ' ';
        i++;
      }
      if (i < n) { out[i] = ' '; i++; }
    } else {
      i++;
    }
  }
  return out.join('');
}

/* ------------------------------------------------------------------ */
/* Low-level scanners                                                  */
/* ------------------------------------------------------------------ */

export function matchBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

export function matchParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Index of the last non-whitespace char at or before `i` (-1 if none). */
function skipWsBack(text: string, i: number): number {
  while (i >= 0 && /\s/.test(text[i]!)) i--;
  return i;
}

function skipWsFwd(text: string, i: number): number {
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}

interface Word { word: string; start: number; end: number }

/** Word ending at `pos` (inclusive), chars [A-Za-z0-9_~]. */
function wordBefore(text: string, pos: number): Word | null {
  let i = pos;
  while (i >= 0 && /[A-Za-z0-9_~]/.test(text[i]!)) i--;
  if (i === pos) return null;
  return { word: text.slice(i + 1, pos + 1), start: i + 1, end: pos + 1 };
}

/** Word starting at `pos` (after skipping whitespace). */
function wordAt(text: string, pos: number): Word | null {
  let i = skipWsFwd(text, pos);
  let end = i;
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end]!)) end++;
  if (end === i) return null;
  return { word: text.slice(i, end), start: i, end };
}

const NAME_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'sizeof', 'decltype',
  'alignof', 'noexcept', 'static_assert', 'new', 'delete', 'typedef', 'using',
  'namespace', 'class', 'struct', 'enum', 'union', 'template', 'requires',
  'concept', 'else', 'do', 'case', 'goto', 'const', 'volatile', 'void',
  'int', 'char', 'bool', 'float', 'double', 'long', 'short', 'signed',
  'unsigned', 'auto', 'wchar_t', 'char8_t', 'char16_t', 'char32_t',
]);

const SUFFIX_WORDS = new Set([
  'const', 'noexcept', 'override', 'final', 'requires', 'mutable', 'try',
]);

function isAllCapsSegments(qualified: string): boolean {
  // Macro-like names (UPROPERTY, GENERATED_BODY, DECLARE_*) are ALL_CAPS and
  // usually long or underscored. Single letters (F, A, U, E) and short names
  // are legitimate UE type/function names — keep them.
  return qualified.split('::').every(
    (s) => /^[A-Z][A-Z0-9_]*$/.test(s) && (s.includes('_') || s.length >= 5),
  );
}

/**
 * Extracts the (possibly qualified) name ending just before `openParen`.
 * Handles `name`, `~name`, `operator==`, `operator()`, `operator new`,
 * `Class::name`, `Ns::Class::name`, `Foo<int>::name`.
 */
function nameBefore(
  text: string,
  openParen: number,
): { simple: string; nameStart: number; qualifiedStart: number; qualified: string; className?: string } | null {
  let j = skipWsBack(text, openParen - 1);
  if (j < 0) return null;

  let simple = '';
  let nameStart = -1;
  let nameEnd = -1;

  const c = text[j]!;
  if (c === ')') {
    // operator() — find its matching '(' backward, expect `operator` before.
    let depth = 0;
    let k = j;
    for (; k >= 0; k--) {
      if (text[k] === ')') depth++;
      else if (text[k] === '(') {
        depth--;
        if (depth === 0) break;
      }
    }
    if (k < 0) return null;
    const w = wordBefore(text, skipWsBack(text, k - 1));
    if (!w || w.word !== 'operator') return null;
    simple = 'operator()';
    nameStart = w.start;
    nameEnd = w.end;
  } else if (c === ']') {
    let depth = 0;
    let k = j;
    for (; k >= 0; k--) {
      if (text[k] === ']') depth++;
      else if (text[k] === '[') {
        depth--;
        if (depth === 0) break;
      }
    }
    if (k < 0) return null;
    const w = wordBefore(text, skipWsBack(text, k - 1));
    if (!w || w.word !== 'operator') return null;
    simple = 'operator[]';
    nameStart = w.start;
    nameEnd = w.end;
  } else if (/[A-Za-z0-9_~]/.test(c)) {
    const w = wordBefore(text, j);
    if (!w) return null;
    // `operator bool` / `operator new` conversion & allocation forms.
    const pw = wordBefore(text, skipWsBack(text, w.start - 1));
    if (pw && pw.word === 'operator') {
      simple = `operator ${w.word}`;
      nameStart = pw.start;
      nameEnd = w.end;
    } else {
      simple = w.word;
      nameStart = w.start;
      nameEnd = w.end;
    }
  } else if (/[^\w\s]/.test(c) && !'()[]{}<>,;:'.includes(c)) {
    // Operator symbol: ==, +, <<, <=, ... scan the symbol run backwards.
    let k = j;
    while (k >= 0 && /[^\w\s]/.test(text[k]!) && !'()[]{}<>,;:'.includes(text[k]!)) k--;
    const sym = text.slice(k + 1, j + 1);
    if (!sym) return null;
    const w = wordBefore(text, skipWsBack(text, k));
    if (!w || w.word !== 'operator') return null;
    simple = `operator${sym}`;
    nameStart = w.start;
    nameEnd = j + 1;
  } else {
    return null;
  }

  // Walk back over :: qualification (Class::name, Foo<int>::name).
  let qStart = nameStart;
  for (;;) {
    const p = skipWsBack(text, qStart - 1);
    if (p >= 1 && text[p] === ':' && text[p - 1] === ':') {
      let segEnd = skipWsBack(text, p - 2);
      if (segEnd >= 0 && text[segEnd] === '>') {
        // Template argument list — skip balanced <> backwards.
        let depth = 0;
        let k = segEnd;
        for (; k >= 0; k--) {
          if (text[k] === '>') depth++;
          else if (text[k] === '<') {
            depth--;
            if (depth === 0) break;
          }
        }
        if (k < 0) break;
        segEnd = skipWsBack(text, k - 1);
      }
      const w = wordBefore(text, segEnd);
      if (!w) break;
      if (w.word === 'operator') {
        const w2 = wordAt(text, w.end);
        if (!w2) break;
        qStart = w.start;
        continue;
      }
      qStart = w.start;
      continue;
    }
    break;
  }

  const qualified = text.slice(qStart, nameEnd).replace(/\s+/g, '');
  let className: string | undefined;
  const qi = qualified.lastIndexOf('::');
  if (qi > 0) {
    const qual = qualified.slice(0, qi);
    const segs = qual.split('::');
    className = segs[segs.length - 1]!.replace(/<.*$/, '');
  }
  return { simple, nameStart, qualifiedStart: qStart, qualified, className };
}

/** All `(` positions at paren/bracket/angle depth 0 within `text`. */
function topLevelParens(text: string): number[] {
  const out: number[] = [];
  let par = 0, br = 0, ang = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '(') {
      if (par === 0 && br === 0 && ang === 0) out.push(i);
      par++;
    } else if (c === ')') par = Math.max(0, par - 1);
    else if (c === '[') br++;
    else if (c === ']') br = Math.max(0, br - 1);
    else if (c === '<' && par === 0) {
      // `operator<` must not open an angle context.
      const w = wordBefore(text, skipWsBack(text, i - 1));
      if (!(w && w.word === 'operator')) ang++;
    } else if (c === '>' && ang > 0) ang--;
  }
  return out;
}

function hasTopLevelEquals(text: string): boolean {
  let par = 0, br = 0, ang = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '(') par++;
    else if (c === ')') par = Math.max(0, par - 1);
    else if (c === '[') br++;
    else if (c === ']') br = Math.max(0, br - 1);
    else if (c === '<') ang++;
    else if (c === '>') ang = Math.max(0, ang - 1);
    else if (c === '=' && par === 0 && br === 0 && ang === 0) {
      const p = text[i - 1], n = text[i + 1];
      if (p !== '=' && n !== '=' && p !== '<' && p !== '>' && p !== '!' && p !== '-') return true;
    }
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Declaration parsing                                                 */
/* ------------------------------------------------------------------ */

function cleanReturnType(prefix: string): { text: string; isVirtual: boolean; isStatic: boolean } {
  let t = prefix;
  // Remove identifier(...) groups (reflection macros, attributes) — innermost first.
  for (;;) {
    const m = /([A-Za-z_]\w*)\s*\(([^()]*)\)/.exec(t);
    if (!m) break;
    t = t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length);
  }
  // Remove ALL-CAPS tokens (U*_API, FINAL_CLASS, leftover macro names).
  t = t.replace(/\b[A-Z][A-Z0-9_]*\b/g, ' ');
  // Remove access specifiers.
  t = t.replace(/^\s*(?:public|private|protected)\s*:/gm, ' ');
  const isVirtual = /\bvirtual\b/.test(t);
  const isStatic = /\bstatic\b/.test(t);
  t = t
    .replace(/\b(virtual|static|constexpr|consteval|constinit|inline|explicit|friend|export)\b/g, ' ')
    .replace(/::+\s*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { text: t, isVirtual, isStatic };
}

function cleanSuffix(raw: string): string {
  return raw
    .replace(/=\s*(?:0|default|delete)\b[\s\S]*$/, '')
    .replace(/\b(?:override|final)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function suffixIsPureOrSpecial(raw: string): boolean {
  return /=\s*(?:0|default|delete)\b/.test(raw);
}

function signatureOf(name: string, params: string, suffixRaw: string): string {
  const head = suffixRaw.split('->')[0]!;
  const c = /\bconst\b/.test(head) ? 'c' : '';
  const rm = /(&&|&)/.exec(suffixRaw);
  const r = rm ? rm[1]! : '';
  return `${name.toLowerCase()}|${normalizeParams(params)}|${c}|${r}`;
}

function normalizeParams(params: string): string {
  return splitTop(params, ',')
    .map((p) => {
      let s = cutDefault(p).trim();
      const toks = s.split(/\s+/).filter(Boolean);
      if (toks.length > 1) {
        // Last token may carry the name with */& attached (`UWorld *World`)
        // or be the name itself (`UWorld* World`). Strip leading */& and
        // check for a plain identifier that isn't a type keyword.
        const last = toks[toks.length - 1]!;
        const m = /^([*&]*)([A-Za-z_]\w*)$/.exec(last);
        if (m && !NAME_KEYWORDS.has(m[2]!)) {
          const ptr = m[1] ?? '';
          toks.pop();
          // Re-attach the pointer/ref sigil to the type so `UWorld *World`
          // and `UWorld* World` normalize identically.
          s = (toks.join(' ') + ptr).trim();
        }
      }
      return s.replace(/\s+/g, '').toLowerCase();
    })
    .join(',');
}

export function cutDefault(param: string): string {
  let par = 0, br = 0, ang = 0;
  for (let i = 0; i < param.length; i++) {
    const c = param[i]!;
    if (c === '(') par++;
    else if (c === ')') par = Math.max(0, par - 1);
    else if (c === '[') br++;
    else if (c === ']') br = Math.max(0, br - 1);
    else if (c === '<') ang++;
    else if (c === '>') ang = Math.max(0, ang - 1);
    else if (c === '=' && par === 0 && br === 0 && ang === 0) return param.slice(0, i);
  }
  return param;
}

export function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let par = 0, br = 0, ang = 0, cur = '';
  for (const c of text) {
    if (c === '(') par++;
    else if (c === ')') par = Math.max(0, par - 1);
    else if (c === '[') br++;
    else if (c === ']') br = Math.max(0, br - 1);
    else if (c === '<') ang++;
    else if (c === '>') ang = Math.max(0, ang - 1);
    if (c === sep && par === 0 && br === 0 && ang === 0) {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

/**
 * Parses a chunk header (text up to but excluding `;` or `{`) into a
 * ParsedFunction, or null. `chunkStart` = absolute offset of the header.
 */
function parseFnHeader(
  header: string,
  chunkStart: number,
  kind: 'semi' | 'brace',
  endOffset: number,
): ParsedFunction | null {
  for (const open of topLevelParens(header)) {
    const nb = nameBefore(header, open);
    if (!nb) continue;
    if (NAME_KEYWORDS.has(nb.simple) || isAllCapsSegments(nb.qualified)) continue;
    const close = matchParen(header, open);
    if (close < 0) return null;

    // What follows ')' must look like a declarator suffix or boundary.
    let k = close + 1;
    while (k < header.length && /\s/.test(header[k]!)) k++;
    const c = header[k];
    const wordMatch = /^[A-Za-z_]+/.exec(header.slice(k));
    const word = wordMatch ? wordMatch[0] : '';
    const ok =
      k >= header.length ||
      c === ';' || c === '{' || c === ':' || c === ',' || c === '=' ||
      c === '&' || c === '~' ||
      (c === '-' && header[k + 1] === '>') ||
      SUFFIX_WORDS.has(word);
    if (!ok) continue;

    const prefix = header.slice(0, nb.qualifiedStart);
    if (hasTopLevelEquals(prefix)) continue; // `int x = foo()` initializer

    const { text: retType, isVirtual, isStatic } = cleanReturnType(prefix);
    const params = header.slice(open + 1, close);
    const suffixRaw = header.slice(close + 1);
    const bni =
      kind === 'semi' &&
      (/UFUNCTION\s*\([^)]*\bBlueprintNativeEvent\b/.test(header) ||
        /UFUNCTION\s*\([^)]*\bBlueprintImplementableEvent\b/.test(header));
    const bniImpl = /UFUNCTION\s*\([^)]*\bBlueprintImplementableEvent\b/.test(header);

    return {
      name: nb.simple,
      qualifiedName: nb.qualified,
      className: nb.className,
      returnType: retType,
      params,
      suffix: cleanSuffix(suffixRaw),
      rawSuffix: suffixRaw.trim(),
      signature: signatureOf(nb.simple, params, suffixRaw),
      needsImpl: kind === 'semi' && !suffixIsPureOrSpecial(suffixRaw) && !bniImpl,
      hasBody: kind === 'brace',
      isFree: false,
      isVirtual,
      isStatic,
      isBlueprintNativeEvent: bni,
      offset: chunkStart + nb.nameStart,
      endOffset: chunkStart + endOffset,
    };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Chunk scanner                                                       */
/* ------------------------------------------------------------------ */

interface Chunk {
  header: string;
  start: number;
  kind: 'semi' | 'brace';
  /** Absolute offset just past `;` or the matching `}`. */
  end: number;
  /** Absolute offset of `{` for brace chunks (suffix ends here). */
  braceAt?: number;
}

/**
 * Splits text into declaration chunks. `skipBrace` maps an opening-brace
 * offset to its matching close — used to jump over class bodies in headers
 * (their members are scanned separately).
 */
function scanChunks(
  text: string,
  start: number,
  end: number,
  skipBrace?: Map<number, number>,
): Chunk[] {
  const chunks: Chunk[] = [];
  let i = start;
  let stmt = start;
  let par = 0, br = 0, brace = 0;
  while (i < end) {
    const c = text[i]!;
    if (c === '(') par++;
    else if (c === ')') par = Math.max(0, par - 1);
    else if (c === '[') br++;
    else if (c === ']') br = Math.max(0, br - 1);
    else if (c === '{') {
      if (par === 0 && br === 0) {
        if (brace === 0 && skipBrace?.has(i)) {
          i = Math.min(skipBrace.get(i)! + 1, end);
          stmt = i;
          continue;
        }
        if (brace === 0) {
          const header = text.slice(stmt, i);
          if (parseFnHeader(header, stmt, 'brace', i - stmt)) {
            const close = matchBrace(text, i);
            chunks.push({ header, start: stmt, kind: 'brace', end: close + 1, braceAt: i });
            i = close + 1;
            stmt = i;
            continue;
          }
        }
        brace++;
        stmt = i + 1;
      }
      i++;
      continue;
    } else if (c === '}') {
      if (par === 0 && br === 0 && brace > 0) brace--;
      stmt = i + 1;
      i++;
      continue;
    } else if (c === ';' && par === 0 && br === 0 && brace === 0) {
      chunks.push({ header: text.slice(stmt, i), start: stmt, kind: 'semi', end: i + 1 });
      stmt = i + 1;
    }
    i++;
  }
  return chunks;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

export function parseClassSpans(text: string): ParsedClass[] {
  const clean = stripNoise(text);
  const classes: ParsedClass[] = [];
  const re = /\b(class|struct)\s+((?:[A-Z][A-Z0-9_]*\s+)*)\s*([A-Za-z_]\w*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    const name = m[3]!;
    const nameEnd = m.index + m[0].length;
    let i = nameEnd;
    let open = -1;
    while (i < clean.length && i < nameEnd + 4000) {
      const c = clean[i]!;
      if (c === '{') { open = i; break; }
      if (c === ';') break;
      i++;
    }
    if (open < 0) continue;
    const close = matchBrace(clean, open);
    if (close >= clean.length) continue;
    // Base list sits between the class name and '{' — `: public A, B`.
    const bases: string[] = [];
    const headerText = clean.slice(nameEnd, open);
    const colon = headerText.indexOf(':');
    if (colon >= 0) {
      for (const part of headerText.slice(colon + 1).split(',')) {
        const ids = part.match(/[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*/g);
        if (ids) bases.push(ids[ids.length - 1]!);
      }
    }
    classes.push({ name, isStruct: m[1] === 'struct', bases, bodyStart: open, bodyEnd: close });
    re.lastIndex = close;
  }
  return classes;
}

function chunkToFunction(chunk: Chunk, clean: string, className: string | undefined): ParsedFunction | null {
  const fn = parseFnHeader(chunk.header, chunk.start, chunk.kind, chunk.end - chunk.start);
  if (!fn) return null;
  // For cpp `Class::Name` defs, nameBefore already found className — only
  // fall back to the enclosing-class parameter for unqualified names.
  const effectiveClass = fn.className ?? className;
  fn.className = effectiveClass;
  fn.isFree = effectiveClass === undefined;
  fn.qualifiedName = effectiveClass ? `${effectiveClass}::${fn.name}` : fn.name;
  if (chunk.kind === 'brace') {
    fn.hasBody = true;
    fn.needsImpl = false;
  }
  return fn;
}

/** Parses a header: member decls inside each class + free decls outside. */
export function analyzeHeader(text: string): FileAnalysis {
  const clean = stripNoise(text);
  const classes = parseClassSpans(clean);
  const functions: ParsedFunction[] = [];

  const skip = new Map<number, number>();
  for (const c of classes) skip.set(c.bodyStart, c.bodyEnd);

  for (const cls of classes) {
    for (const chunk of scanChunks(clean, cls.bodyStart + 1, cls.bodyEnd)) {
      const fn = chunkToFunction(chunk, clean, cls.name);
      if (fn) functions.push(fn);
    }
  }

  // Free functions: scan whole file but jump over every class body.
  for (const chunk of scanChunks(clean, 0, clean.length, skip)) {
    const fn = chunkToFunction(chunk, clean, undefined);
    if (fn) functions.push(fn);
  }

  return { functions, classes };
}

/** Parses a .cpp: only brace-bodied definitions count as implementations. */
export function analyzeCpp(text: string): FileAnalysis {
  const clean = stripNoise(text);
  const functions: ParsedFunction[] = [];
  for (const chunk of scanChunks(clean, 0, clean.length)) {
    if (chunk.kind !== 'brace') continue;
    const fn = chunkToFunction(chunk, clean, undefined);
    if (fn) functions.push(fn);
  }
  return { functions, classes: [] };
}

/* ------------------------------------------------------------------ */
/* Matching                                                             */
/* ------------------------------------------------------------------ */

/**
 * Pairs header decls with cpp definitions.
 * A cpp `Foo_Implementation` matches a header `Foo` declared with
 * BlueprintNativeEvent; a literal `Foo_Implementation` decl also matches.
 */
export function matchPairs(header: FileAnalysis, cpp: FileAnalysis): SyncResult {
  const decls = header.functions.filter((f) => f.needsImpl);
  const impls = cpp.functions;

  const usedDecl = new Set<ParsedFunction>();
  const usedImpl = new Set<ParsedFunction>();

  for (const impl of impls) {
    const implName = impl.name.toLowerCase();
    const baseName = implName.endsWith('_implementation')
      ? implName.slice(0, -'_implementation'.length)
      : implName;
    const isImplSuffix = baseName !== implName;

    const candidates = decls.filter((d) => {
      if (usedDecl.has(d) || d.className !== impl.className) return false;
      const dn = d.name.toLowerCase();
      if (d.isBlueprintNativeEvent) {
        // BNE decls are ONLY satisfied by Name_Implementation impls — a
        // plain `OnEvent` cpp def does not satisfy the generated thunk.
        return implName === `${dn}_implementation`;
      }
      return dn === implName;
    });
    // Strict signature match — name-only pairing would hide real
    // mismatches (const dropped, wrong overload, changed params). For
    // _Implementation impls the signature's name part is the base name.
    const implSig = isImplSuffix
      ? `${baseName}${impl.signature.slice(implName.length)}`
      : impl.signature;
    const hit = candidates.find((d) => d.signature === implSig);
    if (hit) {
      usedDecl.add(hit);
      usedImpl.add(impl);
    }
  }

  return {
    missingImpl: decls.filter((d) => !usedDecl.has(d)),
    missingDecl: impls.filter((i) => !usedImpl.has(i)),
  };
}
