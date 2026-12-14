import * as fs from 'fs';
import * as path from 'path';
import { projectUhtDirs } from './includePaths';

/**
 * UE reflection macros expand to line-number-keyed thunk identifiers:
 *   UCLASS()            -> FID_<file>_<LINE>_PROLOG
 *   VINTERFACES()       -> FID_<file>_<LINE>_VINTERFACES
 *   GENERATED_BODY()    -> FID_<file>_<LINE>_GENERATED_BODY
 *   GENERATED_BODY_LEGACY() / GENERATED_UCLASS_BODY() /
 *   GENERATED_UINTERFACE_BODY() / GENERATED_IINTERFACE_BODY()
 *                        -> FID_<file>_<LINE>_GENERATED_BODY_LEGACY
 *   GENERATED_USTRUCT_BODY() -> GENERATED_BODY() -> _GENERATED_BODY
 *   UINTERFACE()        -> UCLASS() -> _PROLOG
 * (USTRUCT/UENUM/UDELEGATE/UPROPERTY/UFUNCTION are empty macros — no thunk.)
 *
 * UHT bakes these names into <Name>.generated.h with the __LINE__ values seen
 * at generation time. Editing lines above the macros shifts __LINE__ and the
 * expanded identifiers no longer match any #define -> hard clang errors.
 * These helpers detect that drift cheaply so UHT can be re-run (or, in
 * Phase 2, aliased via a clangd VFS overlay).
 */

export type ThunkSuffix = 'PROLOG' | 'VINTERFACES' | 'GENERATED_BODY' | 'GENERATED_BODY_LEGACY';

export interface ReflectionSite {
  /** 1-based line of the macro invocation. */
  line: number;
  /** Source macro name, e.g. 'GENERATED_BODY'. */
  macro: string;
  /** FID key suffix this macro expands to. */
  suffix: ThunkSuffix;
}

export interface StaleSite extends ReflectionSite {
  /** The FID key the current source expects, e.g. FID_..._h_25_PROLOG. */
  expectedKey: string;
}

export type StalenessVerdict = 'fresh' | 'stale' | 'missing' | 'unverifiable';

export interface StalenessResult {
  verdict: StalenessVerdict;
  sites: ReflectionSite[];
  staleSites: StaleSite[];
  /** UFUNCTION names whose `exec<Name>` thunk is absent from generated.h. */
  missingFunctions: string[];
  /** CURRENT_FILE_ID value parsed from the generated header, if any. */
  fileId: string | null;
  reason?: string;
}

export interface GeneratedHeaderMatch {
  path: string;
  fileId: string | null;
  /** UBT target dir name this file belongs to (e.g. 'UConnectProbeEditor'). */
  targetName: string | null;
}

// Longest names first so alternation prefers them (regex backtracking would
// handle it anyway because \s*\( must follow, but this is clearer).
const MACRO_SUFFIXES: ReadonlyArray<readonly [string, ThunkSuffix]> = [
  ['GENERATED_BODY_LEGACY', 'GENERATED_BODY_LEGACY'],
  ['GENERATED_UINTERFACE_BODY', 'GENERATED_BODY_LEGACY'],
  ['GENERATED_IINTERFACE_BODY', 'GENERATED_BODY_LEGACY'],
  ['GENERATED_UCLASS_BODY', 'GENERATED_BODY_LEGACY'],
  ['GENERATED_USTRUCT_BODY', 'GENERATED_BODY'],
  ['GENERATED_BODY', 'GENERATED_BODY'],
  ['VINTERFACES', 'VINTERFACES'],
  ['UINTERFACE', 'PROLOG'],
  ['UCLASS', 'PROLOG'],
];

const SITE_RE = new RegExp(
  `\\b(${MACRO_SUFFIXES.map(([m]) => m).join('|')})\\s*\\(`,
  'g',
);

const CURRENT_FILE_ID_RE = /^[ \t]*#[ \t]*define[ \t]+CURRENT_FILE_ID[ \t]+(FID_\S+)/gm;
const FID_DEFINE_RE = /^[ \t]*#[ \t]*define[ \t]+(FID_\S+)/gm;

/**
 * Replace comments and string/char literals with spaces (preserving length
 * and newlines) so macro scanning can't match inside them.
 * Exported for the overlay scanner which works line-wise.
 */
export function maskNonCode(text: string): string {
  const out = text.split('');
  let i = 0;
  const n = text.length;
  let state: 'code' | 'line' | 'block' | 'str' | 'chr' = 'code';
  let strQuote = '';
  while (i < n) {
    const c = text[i]!;
    const next = i + 1 < n ? text[i + 1]! : '';
    if (state === 'code') {
      if (c === '/' && next === '/') { state = 'line'; out[i] = ' '; out[i + 1] = ' '; i += 2; continue; }
      if (c === '/' && next === '*') { state = 'block'; out[i] = ' '; out[i + 1] = ' '; i += 2; continue; }
      if (c === '"' || c === "'") { state = c === '"' ? 'str' : 'chr'; strQuote = c; out[i] = ' '; i++; continue; }
      i++;
      continue;
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; continue; }
      out[i] = ' ';
      i++;
      continue;
    }
    if (state === 'block') {
      if (c === '*' && next === '/') { state = 'code'; out[i] = ' '; out[i + 1] = ' '; i += 2; continue; }
      if (c !== '\n') out[i] = ' ';
      i++;
      continue;
    }
    // string or char literal
    if (c === '\\') { out[i] = ' '; if (next !== '\n') out[i + 1] = ' '; i += 2; continue; }
    if (c === strQuote) { state = 'code'; out[i] = ' '; i++; continue; }
    if (c !== '\n') out[i] = ' ';
    i++;
  }
  return out.join('');
}

/** Line-start offsets for offset -> line-number conversion. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineOfOffset(starts: number[], offset: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

/** First non-whitespace char of the line containing `offset`, or '#' check. */
function isPreprocessorLine(masked: string, starts: number[], line: number): boolean {
  const start = starts[line - 1]!;
  let i = start;
  while (i < masked.length && (masked[i] === ' ' || masked[i] === '\t')) i++;
  return masked[i] === '#';
}

/**
 * Scan a header for line-number-keyed reflection macro invocations.
 * Returns sites in file order. Comments, strings, and preprocessor
 * directive lines are ignored.
 */
export function scanReflectionSites(text: string): ReflectionSite[] {
  const masked = maskNonCode(text);
  const starts = lineStarts(masked);
  const sites: ReflectionSite[] = [];
  SITE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SITE_RE.exec(masked)) !== null) {
    const line = lineOfOffset(starts, m.index);
    if (isPreprocessorLine(masked, starts, line)) continue;
    const macro = m[1]!;
    const suffix = MACRO_SUFFIXES.find(([name]) => name === macro)?.[1];
    if (!suffix) continue;
    sites.push({ line, macro, suffix });
  }
  return sites;
}

export interface ParsedGeneratedHeader {
  fileId: string | null;
  /** Every `#define FID_...` identifier, in file order. */
  defineNames: string[];
  defineSet: Set<string>;
}

/** Parse a .generated.h: CURRENT_FILE_ID plus all FID_* #define names. */
export function parseGeneratedHeader(text: string): ParsedGeneratedHeader {
  let fileId: string | null = null;
  let fm: RegExpExecArray | null;
  CURRENT_FILE_ID_RE.lastIndex = 0;
  while ((fm = CURRENT_FILE_ID_RE.exec(text)) !== null) {
    fileId = fm[1]!;
  }
  const defineNames: string[] = [];
  const defineSet = new Set<string>();
  FID_DEFINE_RE.lastIndex = 0;
  let dm: RegExpExecArray | null;
  while ((dm = FID_DEFINE_RE.exec(text)) !== null) {
    const name = dm[1]!;
    if (!defineSet.has(name)) {
      defineSet.add(name);
      defineNames.push(name);
    }
  }
  return { fileId, defineNames, defineSet };
}

export function expectedThunkName(fileId: string, line: number, suffix: ThunkSuffix): string {
  return `${fileId}_${line}_${suffix}`;
}

const UFUNC_RE = /\bUFUNCTION\s*\(/g;
/** Identifiers followed by `(` that are never a declared function name. */
const UFUNC_NOT_NAMES = new Set([
  'noexcept', 'decltype', 'sizeof', 'alignof', 'typeof', 'static_assert',
  'if', 'for', 'while', 'switch', 'return', 'co_await', 'co_yield',
  'co_return', 'new', 'delete', 'throw', 'UFUNCTION',
]);

/**
 * Extract declared function names from UFUNCTION(...) decls in a header.
 * UFUNCTIONs are line-keyed-thunk-free, but every one gets an
 * `exec<Name>` thunk in .generated.h — a name missing there means UHT
 * hasn't run since the decl was added.
 */
export function scanUfunctionNames(text: string): string[] {
  const masked = maskNonCode(text);
  const names: string[] = [];
  const seen = new Set<string>();
  UFUNC_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = UFUNC_RE.exec(masked)) !== null) {
    // Skip the macro's own (...) argument list.
    let i = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (; i < masked.length; i++) {
      if (masked[i] === '(') depth++;
      else if (masked[i] === ')') {
        depth--;
        if (depth === 0) { close = i; break; }
      }
    }
    if (close < 0) continue;
    // First `name(` after the macro args is the declared function —
    // keywords like noexcept(/decltype( are skipped.
    const window = masked.slice(close + 1, close + 601);
    const nm = /([A-Za-z_]\w*)\s*\(/g;
    let nm2: RegExpExecArray | null;
    while ((nm2 = nm.exec(window)) !== null) {
      const cand = nm2[1]!;
      if (!UFUNC_NOT_NAMES.has(cand) && !seen.has(cand)) {
        seen.add(cand);
        names.push(cand);
        break;
      }
    }
  }
  return names;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Check whether the reflection sites in `headerText` are satisfied by the
 * FID_* defines in `generatedText` (null = no generated header found).
 */
export function checkStaleness(headerText: string, generatedText: string | null): StalenessResult {
  const sites = scanReflectionSites(headerText);
  const missingFunctions =
    generatedText === null
      ? []
      : scanUfunctionNames(headerText).filter(
          (n) => !new RegExp(`\\bexec${escapeRegExp(n)}\\b`).test(generatedText),
        );
  // No line-keyed thunks -> nothing can drift, regardless of .generated.h.
  if (sites.length === 0) {
    return {
      verdict: missingFunctions.length > 0 ? 'stale' : 'fresh',
      sites, staleSites: [], missingFunctions, fileId: null,
      reason: 'no reflection sites',
    };
  }
  if (generatedText === null) {
    return { verdict: 'missing', sites, staleSites: [], missingFunctions: [], fileId: null, reason: 'no .generated.h found' };
  }
  const parsed = parseGeneratedHeader(generatedText);
  if (!parsed.fileId) {
    return { verdict: 'unverifiable', sites, staleSites: [], missingFunctions, fileId: null, reason: 'no CURRENT_FILE_ID in .generated.h' };
  }
  const staleSites: StaleSite[] = [];
  for (const site of sites) {
    const expectedKey = expectedThunkName(parsed.fileId, site.line, site.suffix);
    if (!parsed.defineSet.has(expectedKey)) {
      staleSites.push({ ...site, expectedKey });
    }
  }
  return {
    verdict: staleSites.length > 0 || missingFunctions.length > 0 ? 'stale' : 'fresh',
    sites,
    staleSites,
    missingFunctions,
    fileId: parsed.fileId,
  };
}

/** Mangled tail of a header path as it appears in FID_* names. */
function mangledHeaderPath(headerPath: string, projectDir: string): string | null {
  const rel = path.relative(projectDir, headerPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('_').replace(/\./g, '_');
}

/** UBT target dir name from a .generated.h path under Intermediate/Build. */
export function targetNameFromGeneratedPath(generatedPath: string): string | null {
  const parts = generatedPath.split(path.sep);
  const buildIdx = parts.lastIndexOf('Build');
  // .../Intermediate/Build/<Platform>/<Target>/Inc/<Module>/UHT/x.generated.h
  if (buildIdx >= 0 && parts.length > buildIdx + 3 && parts[buildIdx + 3] === 'Inc') {
    return parts[buildIdx + 2]!;
  }
  return null;
}

function readHead(file: string, maxBytes = 2 * 1024 * 1024): string | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Find candidate .generated.h files for a project header across all UHT dirs
 * (one per UBT target). Candidates are validated by checking that the file's
 * CURRENT_FILE_ID ends with the header's project-relative mangled path —
 * this disambiguates same-named headers in different modules.
 */
export function findGeneratedHeaders(headerPath: string, projectDir: string, platformDir: string): GeneratedHeaderMatch[] {
  const ext = path.extname(headerPath);
  const base = path.basename(headerPath, ext) + '.generated.h';
  const relMangled = mangledHeaderPath(headerPath, projectDir);
  const out: GeneratedHeaderMatch[] = [];
  for (const dir of projectUhtDirs(projectDir, platformDir)) {
    const cand = path.join(dir, base);
    const text = readHead(cand);
    if (text === null) continue;
    const { fileId } = parseGeneratedHeader(text);
    if (relMangled && fileId) {
      if (!(fileId === relMangled || fileId.endsWith('_' + relMangled))) continue;
    }
    out.push({ path: cand, fileId, targetName: targetNameFromGeneratedPath(cand) });
  }
  return out;
}

/** Aggregate staleness across all candidate generated headers for a header. */
export function analyzeHeader(headerText: string, candidates: GeneratedHeaderMatch[]): StalenessResult & { checkedTargets: string[] } {
  if (candidates.length === 0) {
    const r = checkStaleness(headerText, null);
    return { ...r, checkedTargets: [] };
  }
  const allSites = scanReflectionSites(headerText);
  const staleSites: StaleSite[] = [];
  const missingFunctions = new Set<string>();
  const checkedTargets: string[] = [];
  let sawUnverifiable = false;
  let sawMissing = false;
  for (const cand of candidates) {
    const text = readHead(cand.path);
    const r = checkStaleness(headerText, text);
    if (cand.targetName) checkedTargets.push(cand.targetName);
    if (r.verdict === 'stale') staleSites.push(...r.staleSites);
    for (const fn of r.missingFunctions) missingFunctions.add(fn);
    if (r.verdict === 'unverifiable') sawUnverifiable = true;
    else if (r.verdict === 'missing') sawMissing = true;
  }
  // De-duplicate stale sites (same line+macro reported once per target).
  const seen = new Set<string>();
  const deduped = staleSites.filter((s) => {
    const k = `${s.line}|${s.macro}|${s.suffix}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const verdict: StalenessVerdict = deduped.length > 0 || missingFunctions.size > 0 ? 'stale'
    : sawMissing ? 'missing'
    : sawUnverifiable ? 'unverifiable'
    : 'fresh';
  return {
    verdict,
    sites: allSites,
    staleSites: deduped,
    missingFunctions: [...missingFunctions],
    fileId: candidates[0]?.fileId ?? null,
    checkedTargets,
  };
}
