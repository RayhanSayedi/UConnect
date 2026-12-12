import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  parseGeneratedHeader,
  expectedThunkName,
  maskNonCode,
  ReflectionSite,
  ThunkSuffix,
} from './uht';

/**
 * Phase 2 — clangd VFS "thunk bridge".
 *
 * Instead of regenerating .generated.h (Phase 1 / UHT), we give clangd a
 * virtual copy of each stale .generated.h via -ivfsoverlay. The virtual copy
 * is the original text plus appended alias defines:
 *
 *   #define FID_<file>_<NEW_LINE>_<SUFFIX> FID_<file>_<OLD_LINE>_<SUFFIX>
 *
 * so a shifted GENERATED_BODY()/UCLASS() expands to the thunk name that
 * already exists in the generated header. clangd resolves Super/StaticClass/
 * completion instantly while typing — no squiggles, no UHT wait.
 *
 * Matching is by (suffix, owner-type-name, ordinal) — NOT pure ordinal —
 * so reordering classes in the header can't produce wrong aliases. Any
 * ambiguity disables the overlay for that file (Phase-1 UHT still covers it).
 */

export const ENTRY_SUFFIXES: ReadonlySet<string> = new Set([
  'PROLOG',
  'VINTERFACES',
  'GENERATED_BODY',
  'GENERATED_BODY_LEGACY',
]);

// Longest first so GENERATED_BODY_LEGACY wins over GENERATED_BODY.
const SUFFIX_TAIL_RE = /_(\d+)_([A-Z][A-Z0-9_]*)$/;

interface OwnerSite extends ReflectionSite {
  owner: string | null;
}

interface GenDefine {
  name: string;
  line: number;      // line inside .generated.h
  lineKey: number;   // the UE source line baked into the name
  suffix: string;
  owner: string | null;
}

export interface ThunkAlias {
  /** New FID key the shifted macro expands to. */
  defineName: string;
  /** Existing FID key it aliases to. */
  targetName: string;
}

export interface AliasResult {
  aliases: ThunkAlias[];
  /** True when matching wasn't confident — caller must not overlay this file. */
  ambiguous: boolean;
  reason?: string;
}

// ── Header side: sites + owning type names ────────────────────────────────

const MARKER_RE = /\b(UCLASS|USTRUCT|UINTERFACE|VINTERFACES|GENERATED_BODY_LEGACY|GENERATED_UINTERFACE_BODY|GENERATED_IINTERFACE_BODY|GENERATED_UCLASS_BODY|GENERATED_USTRUCT_BODY|GENERATED_BODY)\s*\(/g;

/** Find the type name declared shortly after a UCLASS/USTRUCT/UINTERFACE line. */
function typeNameAfter(lines: string[], siteLineIdx: number): string | null {
  for (let i = siteLineIdx + 1; i < Math.min(lines.length, siteLineIdx + 8); i++) {
    const m = lines[i]!.match(/\b(?:class|struct)\s+(?:(?:[A-Za-z_]\w*)_API\s+|UINTERFACE\s+|final\s+|abstract\s+)*([A-Za-z_]\w*)/);
    if (m) return m[1]!;
    // Bail if we hit the class body or another declaration first.
    if (/[;{}]/.test(lines[i]!)) return null;
  }
  return null;
}

const BODY_MACROS = new Set([
  'GENERATED_BODY', 'GENERATED_BODY_LEGACY',
  'GENERATED_USTRUCT_BODY', 'GENERATED_UCLASS_BODY',
  'GENERATED_UINTERFACE_BODY', 'GENERATED_IINTERFACE_BODY',
]);

/**
 * Scan a header into thunk sites annotated with the owning type name.
 * UCLASS/USTRUCT/UINTERFACE act as owner markers (the type name follows on
 * the next lines); GENERATED_BODY-family and VINTERFACES inherit the current
 * owner. Returns null-owner sites when no owner precedes them.
 */
export function scanSitesWithOwners(text: string): OwnerSite[] | null {
  const maskedLines = maskToLines(text);
  const sites: OwnerSite[] = [];
  let currentOwner: string | null = null;

  for (let li = 0; li < maskedLines.length; li++) {
    const line = maskedLines[li]!;
    // Skip preprocessor directive lines (e.g. #define wrapping a macro).
    const firstNonWs = line.search(/\S/);
    if (firstNonWs >= 0 && line[firstNonWs] === '#') continue;
    MARKER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MARKER_RE.exec(line)) !== null) {
      const macro = m[1]!;
      const lineNo = li + 1;
      if (macro === 'UCLASS' || macro === 'UINTERFACE' || macro === 'USTRUCT') {
        const owner = typeNameAfter(maskedLines, li);
        if (macro === 'USTRUCT') {
          // USTRUCT is an empty macro — owner marker only, no thunk site.
          currentOwner = owner;
          continue;
        }
        currentOwner = owner;
        sites.push({ line: lineNo, macro, suffix: 'PROLOG', owner });
        continue;
      }
      if (macro === 'VINTERFACES') {
        sites.push({ line: lineNo, macro, suffix: 'VINTERFACES', owner: currentOwner });
        continue;
      }
      if (BODY_MACROS.has(macro)) {
        const suffix = macro === 'GENERATED_BODY' || macro === 'GENERATED_USTRUCT_BODY'
          ? 'GENERATED_BODY'
          : 'GENERATED_BODY_LEGACY';
        sites.push({ line: lineNo, macro, suffix, owner: currentOwner });
      }
    }
  }
  return sites;
}

/** Mask comments/strings, then split into lines (count stays aligned). */
function maskToLines(text: string): string[] {
  return maskNonCode(text).split('\n');
}

// ── Generated.h side: defines + owning type names ─────────────────────────

const OWNER_MARKER_RE = /Begin (?:Class|Struct|Interface|Enum) ([A-Za-z_]\w*)/g;

function lineOffsets(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineOf(starts: number[], offset: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

/** Parse .generated.h into entry-suffix defines annotated with owner + line. */
export function parseGeneratedDefines(text: string): { fileId: string | null; defines: GenDefine[] } {
  const { fileId, defineNames } = parseGeneratedHeader(text);
  const starts = lineOffsets(text);
  const defines: GenDefine[] = [];

  // Owner markers with their line numbers.
  const markers: Array<{ line: number; owner: string }> = [];
  OWNER_MARKER_RE.lastIndex = 0;
  let mm: RegExpExecArray | null;
  while ((mm = OWNER_MARKER_RE.exec(text)) !== null) {
    markers.push({ line: lineOf(starts, mm.index), owner: mm[1]! });
  }
  markers.sort((a, b) => a.line - b.line);

  const ownerAt = (line: number): string | null => {
    let owner: string | null = null;
    for (const mk of markers) {
      if (mk.line <= line) owner = mk.owner; else break;
    }
    return owner;
  };

  // Map define name -> line in file (defines appear once; first occurrence).
  const nameLine = new Map<string, number>();
  const defineRe = /^[ \t]*#[ \t]*define[ \t]+(FID_\S+)/gm;
  let dm: RegExpExecArray | null;
  while ((dm = defineRe.exec(text)) !== null) {
    if (!nameLine.has(dm[1]!)) nameLine.set(dm[1]!, lineOf(starts, dm.index));
  }

  for (const name of defineNames) {
    const tail = name.match(SUFFIX_TAIL_RE);
    if (!tail) continue;
    const suffix = tail[2]!;
    if (!ENTRY_SUFFIXES.has(suffix)) continue; // aux keys need no alias
    const fileLine = nameLine.get(name) ?? 0;
    defines.push({
      name,
      line: fileLine,
      lineKey: parseInt(tail[1]!, 10),
      suffix,
      owner: ownerAt(fileLine),
    });
  }
  return { fileId, defines };
}

// ── Matching ──────────────────────────────────────────────────────────────

/**
 * Compute alias defines bridging line-shifted thunk names to the existing
 * generated definitions. Returns ambiguous=true (no aliases) whenever any
 * site/define can't be matched confidently.
 */
export function buildThunkAliases(headerText: string, generatedText: string): AliasResult {
  const sites = scanSitesWithOwners(headerText);
  if (!sites || sites.length === 0) {
    return { aliases: [], ambiguous: sites === null };
  }
  const { fileId, defines } = parseGeneratedDefines(generatedText);
  if (!fileId) {
    return { aliases: [], ambiguous: true, reason: 'no CURRENT_FILE_ID' };
  }

  // Any site without an owner can't be matched safely.
  if (sites.some((s) => s.owner === null)) {
    return { aliases: [], ambiguous: true, reason: 'site without owner type' };
  }
  // Any entry-suffix define without an owner can't be matched safely.
  if (defines.some((d) => d.owner === null)) {
    return { aliases: [], ambiguous: true, reason: 'define without owner type' };
  }

  // Group by (suffix, owner); pair k-th site with k-th define per group.
  const siteGroups = new Map<string, OwnerSite[]>();
  for (const s of sites) {
    const key = `${s.suffix}|${s.owner}`;
    const arr = siteGroups.get(key) ?? [];
    arr.push(s);
    siteGroups.set(key, arr);
  }
  const defGroups = new Map<string, GenDefine[]>();
  for (const d of defines) {
    const key = `${d.suffix}|${d.owner}`;
    const arr = defGroups.get(key) ?? [];
    arr.push(d);
    defGroups.set(key, arr);
  }

  // Every group must have equal counts — a mismatch means a class/struct was
  // added, removed, or renamed, which only UHT can resolve correctly.
  for (const [key, siteArr] of siteGroups) {
    const defArr = defGroups.get(key);
    if (!defArr || defArr.length !== siteArr.length) {
      return { aliases: [], ambiguous: true, reason: `group ${key} count mismatch` };
    }
  }
  for (const key of defGroups.keys()) {
    if (!siteGroups.has(key)) {
      return { aliases: [], ambiguous: true, reason: `orphan define group ${key}` };
    }
  }

  const defineSet = new Set(defines.map((d) => d.name));
  // Also treat every FID define (incl. aux) as taken — never redefine.
  const allDefines = new Set(parseGeneratedHeader(generatedText).defineSet);

  const aliases: ThunkAlias[] = [];
  for (const [key, siteArr] of siteGroups) {
    const defArr = defGroups.get(key)!;
    for (let i = 0; i < siteArr.length; i++) {
      const site = siteArr[i]!;
      const def = defArr[i]!;
      const newKey = expectedThunkName(fileId, site.line, site.suffix as ThunkSuffix);
      if (allDefines.has(newKey)) continue; // already fresh — no alias needed
      if (!defineSet.has(def.name)) continue; // safety
      aliases.push({ defineName: newKey, targetName: def.name });
    }
  }
  return { aliases, ambiguous: false };
}

// ── Overlay file generation ────────────────────────────────────────────────

export function uhtOverlayDir(projectDir: string): string {
  return path.join(projectDir, '.vscode', 'uconnect', 'uht-overlay');
}

export function uhtOverlayYamlPath(projectDir: string): string {
  return path.join(uhtOverlayDir(projectDir), 'overlay.yaml');
}

export interface OverlayEntry {
  /** Absolute path of the real .generated.h on disk. */
  realPath: string;
  /** Virtual copy content (original + alias block). */
  virtualContent: string;
}

export interface OverlayBuildOutcome {
  yamlPath: string;
  /** Real generated.h paths now covered by the overlay. */
  coveredPaths: string[];
  /** Header paths that were ambiguous and got no overlay. */
  skipped: string[];
}

/**
 * Build overlay entries for a set of stale headers.
 * `headerTexts`: current buffer/disk text per header path.
 * For each header, every candidate .generated.h gets its own virtual copy
 * (targets may have drifted at different times).
 */
export function buildOverlayEntries(
  projectDir: string,
  headerTexts: Map<string, string>,
  findCandidates: (headerPath: string) => Array<{ path: string; fileId: string | null }>,
  readFile: (p: string) => string | null,
): { entries: OverlayEntry[]; skipped: string[] } {
  const entries: OverlayEntry[] = [];
  const skipped: string[] = [];
  const seenReal = new Set<string>();

  for (const [headerPath, headerText] of headerTexts) {
    const candidates = findCandidates(headerPath);
    if (candidates.length === 0) { skipped.push(headerPath); continue; }
    let anyOk = false;
    for (const cand of candidates) {
      if (seenReal.has(cand.path)) continue;
      const genText = readFile(cand.path);
      if (genText === null) continue;
      const result = buildThunkAliases(headerText, genText);
      if (result.ambiguous || result.aliases.length === 0) continue;
      const aliasBlock = result.aliases
        .map((a) => `#define ${a.defineName} ${a.targetName}`)
        .join('\n');
      entries.push({
        realPath: cand.path,
        virtualContent: `${genText.replace(/\n?$/, '\n')}\n// UConnect thunk bridge — aliases for line-shifted reflection thunks\n${aliasBlock}\n`,
      });
      seenReal.add(cand.path);
      anyOk = true;
    }
    if (!anyOk) skipped.push(headerPath);
  }
  return { entries, skipped };
}

/**
 * Write virtual copies + overlay.yaml atomically. Returns the yaml path.
 * Prunes stale virtual copies from previous runs.
 */
export function writeOverlayFiles(projectDir: string, entries: OverlayEntry[]): string {
  const dir = uhtOverlayDir(projectDir);
  const filesDir = path.join(dir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const roots: Array<{ type: string; name: string; 'external-contents': string }> = [];
  const wanted = new Set<string>();
  for (const e of entries) {
    const hash = crypto.createHash('sha1').update(e.realPath).digest('hex').slice(0, 16);
    const virtPath = path.join(filesDir, `${hash}.generated.h`);
    wanted.add(virtPath);
    const tmp = `${virtPath}.tmp`;
    fs.writeFileSync(tmp, e.virtualContent);
    fs.renameSync(tmp, virtPath);
    roots.push({ type: 'file', name: e.realPath, 'external-contents': virtPath });
  }

  // Prune virtual copies no longer referenced.
  try {
    for (const f of fs.readdirSync(filesDir)) {
      const full = path.join(filesDir, f);
      if (!wanted.has(full)) fs.rmSync(full, { force: true });
    }
  } catch { /* ignore */ }

  const yamlPath = uhtOverlayYamlPath(projectDir);
  const yaml = JSON.stringify({
    version: 0,
    'case-sensitive': true,
    'use-external-names': false,
    roots,
  }, null, 2);
  const tmpYaml = `${yamlPath}.tmp`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tmpYaml, yaml);
  fs.renameSync(tmpYaml, yamlPath);
  return yamlPath;
}

/** Read a file's text (null on failure/oversize). */
export function readTextFile(p: string, maxBytes = 4 * 1024 * 1024): string | null {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > maxBytes) return null;
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}
