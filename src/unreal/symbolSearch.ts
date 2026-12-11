import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../core/logger';

const log = new Logger('unreal.symbols');

export interface SymbolLocation {
  /** Absolute path to the header declaring the type. */
  headerPath: string;
  /** UE module name owning the header (e.g. "Engine", "GameplayAbilities"). */
  moduleName: string | null;
  /** Plugin name when the header lives under Engine/Plugins (e.g. "GameplayAbilities"). */
  pluginName: string | null;
  /** True when found inside the engine tree (vs project source). */
  engineOwned: boolean;
}

const SKIP_DIRS = new Set([
  'Intermediate', 'Binaries', 'DerivedDataCache', 'Saved', '.git',
  'node_modules', '.vs', '.vscode', 'Build', 'Programs',
]);

/** Derive module + plugin names from a header path using UE's directory layout. */
export function deriveModuleAndPlugin(headerPath: string): { moduleName: string | null; pluginName: string | null } {
  const normalized = headerPath.split(path.sep).join('/');
  const parts = normalized.split('/');

  // Plugin: .../Engine/Plugins/<Group>/<Plugin>/Source/<Module>/...
  const pluginsIdx = parts.lastIndexOf('Plugins');
  let pluginName: string | null = null;
  if (pluginsIdx >= 0) {
    const sourceIdx = parts.indexOf('Source', pluginsIdx);
    if (sourceIdx > pluginsIdx + 1) {
      pluginName = parts[sourceIdx - 1] ?? null;
    }
  }

  // Module: nearest ancestor dir (at/below a 'Source' segment) that contains
  // Public/, Classes/, or Private/ — that's the module root.
  let moduleName: string | null = null;
  let dir = path.dirname(headerPath);
  const root = path.parse(headerPath).root;
  while (dir !== root) {
    const base = path.basename(dir);
    if (base === 'Source') break;
    try {
      const entries = fs.readdirSync(dir);
      if (entries.includes('Public') || entries.includes('Classes') || entries.includes('Private')) {
        moduleName = base;
        break;
      }
    } catch {
      // unreadable — keep walking up
    }
    dir = path.dirname(dir);
  }
  return { moduleName, pluginName };
}

/** Candidate header file names for a UE type name (UCameraComponent -> CameraComponent.h). */
export function headerCandidatesForType(typeName: string): string[] {
  const names = new Set<string>();
  names.add(`${typeName}.h`);
  // Strip common UE prefixes: U A F E I (class/actor/struct/enum/interface).
  if (typeName.length > 1 && 'UAFEI'.includes(typeName[0]!)) {
    const stripped = typeName.slice(1);
    names.add(`${stripped}.h`);
    names.add(`${stripped}.hpp`);
  }
  return [...names];
}

/**
 * Resolves UE type names to their declaring headers/modules/plugins.
 * Engine headers are indexed once per engine (lazy, cached in memory);
 * project headers are searched on demand (cheap).
 */
export class EngineSymbolSearch {
  private engineIndex: Map<string, string> | null = null;
  private indexPromise: Promise<Map<string, string>> | null = null;
  private readonly resultCache = new Map<string, SymbolLocation | null>();

  constructor(private readonly engineRoot: string | null) {}

  /** Kick off background indexing; safe to call repeatedly. */
  warm(): void {
    void this.getEngineIndex().catch(() => undefined);
  }

  private getEngineIndex(): Promise<Map<string, string>> {
    if (this.engineIndex) return Promise.resolve(this.engineIndex);
    if (this.indexPromise) return this.indexPromise;
    this.indexPromise = this.buildEngineIndex().then((idx) => {
      this.engineIndex = idx;
      return idx;
    });
    return this.indexPromise;
  }

  private async buildEngineIndex(): Promise<Map<string, string>> {
    const start = Date.now();
    const index = new Map<string, string>();
    if (!this.engineRoot) return index;

    const roots = [
      path.join(this.engineRoot, 'Engine', 'Source'),
      path.join(this.engineRoot, 'Engine', 'Plugins'),
    ];

    // Iterative DFS with periodic event-loop yields to stay friendly on 4 threads.
    const stack = [...roots];
    let sinceYield = 0;
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) stack.push(full);
        } else if (e.isFile() && (e.name.endsWith('.h') || e.name.endsWith('.hpp'))) {
          if (!index.has(e.name)) index.set(e.name, full);
        }
      }
      if (++sinceYield % 200 === 0) {
        await new Promise((r) => setImmediate(r)); // yield to event loop
      }
    }

    log.info(`Engine symbol index built: ${index.size} headers in ${Date.now() - start}ms`);
    return index;
  }

  /** Search project Source dir for a type's header (cheap, synchronous). */
  private findInProject(projectDir: string, typeName: string): SymbolLocation | null {
    const sourceDir = path.join(projectDir, 'Source');
    const candidates = headerCandidatesForType(typeName);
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
          if (!SKIP_DIRS.has(e.name)) stack.push(full);
        } else if (e.isFile() && candidates.includes(e.name)) {
          const { moduleName, pluginName } = deriveModuleAndPlugin(full);
          return { headerPath: full, moduleName, pluginName, engineOwned: false };
        }
      }
    }
    return null;
  }

  /**
   * Resolve a UE type name (e.g. "UAbilitySystemComponent") to its header,
   * module, and plugin. Returns null when unknown.
   */
  async find(typeName: string, projectDir: string | null): Promise<SymbolLocation | null> {
    if (this.resultCache.has(typeName)) return this.resultCache.get(typeName)!;

    // Project headers first (fast path).
    if (projectDir) {
      const proj = this.findInProject(projectDir, typeName);
      if (proj) {
        this.resultCache.set(typeName, proj);
        return proj;
      }
    }

    // Engine index.
    try {
      const index = await this.getEngineIndex();
      for (const candidate of headerCandidatesForType(typeName)) {
        const hit = index.get(candidate);
        if (hit) {
          const { moduleName, pluginName } = deriveModuleAndPlugin(hit);
          const loc: SymbolLocation = { headerPath: hit, moduleName, pluginName, engineOwned: true };
          this.resultCache.set(typeName, loc);
          return loc;
        }
      }
    } catch (e) {
      log.warn(`Engine symbol search failed for ${typeName}`, e);
    }

    this.resultCache.set(typeName, null);
    return null;
  }
}
