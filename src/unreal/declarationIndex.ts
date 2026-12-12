import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../core/logger';
import { engineHeaderFiles } from './includePaths';
import { deriveModuleAndPlugin } from './symbolSearch';

const log = new Logger('unreal.declindex');

export type DeclKind = 'class' | 'struct' | 'enum' | 'interface';

export interface DeclInfo {
  name: string;
  headerPath: string;
  moduleName: string | null;
  pluginName: string | null;
  kind: DeclKind;
  engineOwned: boolean;
}

// Matches `class|struct|enum [class|struct] <tokens> <term>` where <term>
// is ':', '{', or ';'. The type name is the last UE-prefixed identifier in
// the token list (API macros, `final`, etc. are skipped). Matches ending in
// ';' are forward declarations (`class X;`) and are skipped — they point at
// the wrong header.
const DECL_RE = /\b(class|struct|enum\s+class|enum\s+struct|enum)\s+([A-Za-z_][\w\s]*?)\s*([:;{])/g;
const NAME_RE = /\b([UAFEIT][A-Z]\w*)\b/g;
const MAX_FILE_BYTES = 512 * 1024;

function platformDirName(): string {
  return process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Mac' : 'Linux';
}

function scanHeader(file: string, engineOwned: boolean, out: Map<string, DeclInfo>): void {
  let text: string;
  try {
    const stat = fs.statSync(file);
    if (stat.size > MAX_FILE_BYTES) return;
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  DECL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DECL_RE.exec(text)) !== null) {
    if (m[3] === ';') continue; // forward declaration — not the defining header
    const keyword = m[1]!.replace(/\s+/g, ' ');
    const tokens = m[2]!;
    NAME_RE.lastIndex = 0;
    let name: string | null = null;
    let nm: RegExpExecArray | null;
    while ((nm = NAME_RE.exec(tokens)) !== null) name = nm[1] ?? null;
    if (!name || out.has(name)) continue;
    const { moduleName, pluginName } = deriveModuleAndPlugin(file);
    const kind: DeclKind = keyword.startsWith('enum') ? 'enum'
      : keyword === 'struct' ? 'struct'
      : name.startsWith('I') && /Interface/.test(name) ? 'interface'
      : 'class';
    out.set(name, { name, headerPath: file, moduleName, pluginName, kind, engineOwned });
  }
}

interface IndexFile {
  version: 2; // v2: forward declarations excluded
  engineRoot: string;
  projectDir: string | null;
  builtAt: number;
  /** Sorted-by-lowercase-name tuples: [name, headerPath, module, plugin, kind, engineOwned] */
  symbols: Array<[string, string, string | null, string | null, DeclKind, boolean]>;
}

/**
 * Lightweight symbol index over engine + project headers — the cheap
 * "name index" tier (Rider does the same even with engine indexing off).
 * Powers type-name completion without paying for full AST indexing.
 * Persisted to disk so repeat sessions load in ~100ms instead of rescanning.
 */
export class DeclarationIndex {
  private symbols = new Map<string, DeclInfo>();
  private sorted: DeclInfo[] = [];
  private readyPromise: Promise<void> | null = null;

  constructor(
    private readonly engineRoot: string | null,
    private readonly projectDir: string | null,
    private readonly storagePath: string | null,
  ) {}

  warm(): void {
    void this.ensure().catch((e) => log.warn('Declaration index warm-up failed', e));
  }

  async ensure(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = this.build().catch((e) => {
      this.readyPromise = null;
      throw e;
    });
    return this.readyPromise;
  }

  private async build(): Promise<void> {
    const start = Date.now();
    const out = new Map<string, DeclInfo>();

    // Engine symbols: disk cache when it matches this engine root.
    const cached = this.loadCache();
    if (cached) {
      for (const s of cached) if (s.engineOwned) out.set(s.name, s);
      log.info(`Declaration index: ${out.size} engine symbols from cache`);
    } else if (this.engineRoot) {
      const headers = engineHeaderFiles(this.engineRoot, platformDirName());
      log.info(`Declaration index scanning ${headers.length} engine headers`);
      let sinceYield = 0;
      for (const h of headers) {
        scanHeader(h, true, out);
        if (++sinceYield % 500 === 0) await new Promise((r) => setImmediate(r));
      }
      this.saveCache([...out.values()]);
    }

    // Project headers are few — always scan fresh so edits/new files show up.
    if (this.projectDir) {
      const sourceDir = path.join(this.projectDir, 'Source');
      const stack = [sourceDir];
      while (stack.length > 0) {
        const dir = stack.pop()!;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (!['Intermediate', 'Binaries'].includes(e.name)) stack.push(full);
          } else if (/\.(h|hpp)$/i.test(e.name) && !e.name.endsWith('.generated.h')) {
            scanHeader(full, false, out);
          }
        }
      }
    }

    for (const [k, v] of out) this.symbols.set(k, v);
    this.rebuildSorted();
    log.info(`Declaration index ready: ${this.symbols.size} symbols in ${Date.now() - start}ms`);
  }

  private rebuildSorted(): void {
    this.sorted = [...this.symbols.values()].sort((a, b) =>
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  /** Case-insensitive prefix search; returns up to `limit` best matches. */
  prefixSearch(prefix: string, limit = 60): DeclInfo[] {
    if (!prefix) return [];
    const lower = prefix.toLowerCase();
    // Binary search for the lower bound.
    let lo = 0;
    let hi = this.sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.sorted[mid]!.name.toLowerCase() < lower) lo = mid + 1;
      else hi = mid;
    }
    const out: DeclInfo[] = [];
    for (let i = lo; i < this.sorted.length && out.length < limit; i++) {
      const s = this.sorted[i]!;
      if (!s.name.toLowerCase().startsWith(lower)) break;
      out.push(s);
    }
    return out;
  }

  size(): number {
    return this.symbols.size;
  }

  /** Exact-name lookup (e.g. "UAbilitySystemComponent"). */
  find(name: string): DeclInfo | null {
    return this.symbols.get(name) ?? null;
  }

  private loadCache(): DeclInfo[] | null {
    if (!this.storagePath) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf8')) as IndexFile;
      if (parsed.version !== 2 || parsed.engineRoot !== (this.engineRoot ?? '')) return null;
      return parsed.symbols.map(([name, headerPath, moduleName, pluginName, kind, engineOwned]) => ({
        name, headerPath, moduleName, pluginName, kind, engineOwned,
      }));
    } catch {
      return null;
    }
  }

  /** Persist only engine-owned symbols (project headers are rescanned each session). */
  private saveCache(engineSymbols: DeclInfo[]): void {
    if (!this.storagePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
      const symbols = engineSymbols
        .map((s): IndexFile['symbols'][number] => [s.name, s.headerPath, s.moduleName, s.pluginName, s.kind, s.engineOwned])
        .sort((a, b) => a[0].toLowerCase().localeCompare(b[0].toLowerCase()));
      const file: IndexFile = {
        version: 2,
        engineRoot: this.engineRoot ?? '',
        projectDir: this.projectDir,
        builtAt: Date.now(),
        symbols,
      };
      const tmp = `${this.storagePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(file));
      fs.renameSync(tmp, this.storagePath);
    } catch (e) {
      log.warn('Failed to save declaration index cache', e);
    }
  }
}
