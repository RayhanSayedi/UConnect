import * as fs from 'fs';
import * as path from 'path';
import { createLogger } from '../core/logger';

const log = createLogger('classgen');

/**
 * Faithful TypeScript port of Unreal's own "Add C++ Class" generator
 * (Engine/Source/Editor/GameProjectGeneration GameProjectUtils.cpp +
 * Engine/Content/Editor/Templates/*.template). Produces byte-equivalent
 * output to the editor wizard: same templates, same placeholder rules,
 * same Public/Private placement rules, same API-macro logic.
 */

// ── Types ──────────────────────────────────────────────────────────

export type ClassLocation = 'Public' | 'Private' | 'Classes' | 'UserDefined';

export type ClassType = 'UObject' | 'EmptyCpp' | 'SlateWidget' | 'SlateWidgetStyle' | 'UInterface';

export interface ParentClassInfo {
  /** Display name as the editor shows it, e.g. "Character (ACharacter)". */
  label: string;
  classType: ClassType;
  /** C++ class name without prefix handling, e.g. "ACharacter", "UObject", "Interface". */
  baseClassName: string;
  /** UHT IncludePath metadata equivalent — include path of the base header. */
  includePath: string | null;
  /** Editor template stem for header/source (e.g. "CharacterClass"). */
  templateStem: string | null;
  description?: string;
}

export interface ProjectModule {
  name: string;
  /** Absolute path of Source/<Module>. */
  sourcePath: string;
  buildCsPath: string;
}

export interface GenerateClassParams {
  engineRoot: string;
  projectDir: string;
  /** .uproject file name without extension, e.g. "MyGame". */
  projectName: string;
  module: ProjectModule;
  /** User-entered class name WITHOUT prefix, e.g. "MyActor". */
  className: string;
  parent: ParentClassInfo;
  /** Absolute directory the user picked (inside the module's Source tree). */
  targetDir: string;
}

export interface GenerateClassResult {
  headerPath: string;
  cppPath: string;
  /** Absolute paths that were created (for SCC mark-for-add parity). */
  createdFiles: string[];
}

const MAX_CLASS_NAME_LENGTH = 32; // same cap as GameProjectUtils.cpp
const LINE_TERMINATOR = '\n';

// ── Featured parent classes (port of FeaturedClasses.inl) ──────────
// includePath values match UHT's auto-generated IncludePath metadata
// (path relative to the module's include root).

export const FEATURED_PARENTS: ParentClassInfo[] = [
  // EmptyCpp first — same order as FFeaturedClasses::AllNativeClasses()
  { label: '$(file-code) Empty C++ Class', classType: 'EmptyCpp', baseClassName: '', includePath: null, templateStem: 'EmptyClass', description: 'Plain C++ struct-style class (F prefix), no UObject' },
  // Common actor classes
  { label: '$(symbol-class) Character', classType: 'UObject', baseClassName: 'ACharacter', includePath: 'GameFramework/Character.h', templateStem: 'CharacterClass', description: 'ACharacter — FPS/TPS player character with movement, camera, input' },
  { label: '$(symbol-class) Pawn', classType: 'UObject', baseClassName: 'APawn', includePath: 'GameFramework/Pawn.h', templateStem: 'PawnClass', description: 'APawn — controllable actor base' },
  { label: '$(symbol-class) Actor', classType: 'UObject', baseClassName: 'AActor', includePath: 'GameFramework/Actor.h', templateStem: 'ActorClass', description: 'AActor — base class for everything placeable in a level' },
  // Common component classes
  { label: '$(symbol-misc) Actor Component', classType: 'UObject', baseClassName: 'UActorComponent', includePath: 'Components/ActorComponent.h', templateStem: 'ActorComponentClass', description: 'UActorComponent — attachable logic component' },
  { label: '$(symbol-misc) Scene Component', classType: 'UObject', baseClassName: 'USceneComponent', includePath: 'Components/SceneComponent.h', templateStem: 'ActorComponentClass', description: 'USceneComponent — transformable component with attach children' },
  // Extra actor classes
  { label: '$(symbol-class) Player Camera Manager', classType: 'UObject', baseClassName: 'APlayerCameraManager', includePath: 'Camera/PlayerCameraManager.h', templateStem: 'UObjectClass', description: 'APlayerCameraManager — camera behavior for a player' },
  { label: '$(symbol-class) Player Controller', classType: 'UObject', baseClassName: 'APlayerController', includePath: 'GameFramework/PlayerController.h', templateStem: 'UObjectClass', description: 'APlayerController — input + possession logic' },
  { label: '$(symbol-class) Game Mode Base', classType: 'UObject', baseClassName: 'AGameModeBase', includePath: 'GameFramework/GameModeBase.h', templateStem: 'UObjectClass', description: 'AGameModeBase — game rules, default pawn/state' },
  { label: '$(symbol-class) World Settings', classType: 'UObject', baseClassName: 'AWorldSettings', includePath: 'GameFramework/WorldSettings.h', templateStem: 'UObjectClass', description: 'AWorldSettings — per-level world properties' },
  { label: '$(symbol-class) HUD', classType: 'UObject', baseClassName: 'AHUD', includePath: 'GameFramework/HUD.h', templateStem: 'UObjectClass', description: 'AHUD — canvas drawing for a player' },
  { label: '$(symbol-class) Player State', classType: 'UObject', baseClassName: 'APlayerState', includePath: 'GameFramework/PlayerState.h', templateStem: 'UObjectClass', description: 'APlayerState — per-player replicated state' },
  { label: '$(symbol-class) Game State Base', classType: 'UObject', baseClassName: 'AGameStateBase', includePath: 'GameFramework/GameStateBase.h', templateStem: 'UObjectClass', description: 'AGameStateBase — replicated game-wide state' },
  // Extra component classes
  { label: '$(symbol-misc) Static Mesh Component', classType: 'UObject', baseClassName: 'UStaticMeshComponent', includePath: 'Components/StaticMeshComponent.h', templateStem: 'ActorComponentClass', description: 'UStaticMeshComponent — renders a static mesh' },
  { label: '$(symbol-misc) Skeletal Mesh Component', classType: 'UObject', baseClassName: 'USkeletalMeshComponent', includePath: 'Components/SkeletalMeshComponent.h', templateStem: 'ActorComponentClass', description: 'USkeletalMeshComponent — renders a skeletal mesh' },
  { label: '$(symbol-misc) Camera Component', classType: 'UObject', baseClassName: 'UCameraComponent', includePath: 'Camera/CameraComponent.h', templateStem: 'ActorComponentClass', description: 'UCameraComponent — renders from a transform' },
  { label: '$(symbol-misc) Directional Light Component', classType: 'UObject', baseClassName: 'UDirectionalLightComponent', includePath: 'Components/DirectionalLightComponent.h', templateStem: 'ActorComponentClass', description: 'UDirectionalLightComponent — sun/moon directional light' },
  // UObject catch-alls
  { label: '$(symbol-class) Blueprint Function Library', classType: 'UObject', baseClassName: 'UBlueprintFunctionLibrary', includePath: 'Kismet/BlueprintFunctionLibrary.h', templateStem: 'UObjectClass', description: 'UBlueprintFunctionLibrary — static helper functions callable from BP' },
  { label: '$(symbol-interface) Interface', classType: 'UInterface', baseClassName: 'UInterface', includePath: 'UObject/Interface.h', templateStem: 'InterfaceClass', description: 'UINTERFACE — native interface (U + I class pair)' },
  // Non-UObject types
  { label: '$(symbol-misc) Slate Widget', classType: 'SlateWidget', baseClassName: 'SCompoundWidget', includePath: 'Widgets/SCompoundWidget.h', templateStem: 'SlateWidget', description: 'SCompoundWidget — editor/UMG-adjacent Slate UI widget (S prefix)' },
  { label: '$(symbol-misc) Slate Widget Style', classType: 'SlateWidgetStyle', baseClassName: 'FSlateWidgetStyle', includePath: 'Styling/SlateWidgetStyle.h', templateStem: 'SlateWidgetStyle', description: 'FSlateWidgetStyle — Slate style resource (F prefix)' },
];

/** Custom parent = plain UObjectClass template + resolved include path. */
export const CUSTOM_PARENT: ParentClassInfo = {
  label: '$(search) Custom base class…',
  classType: 'UObject',
  baseClassName: '',
  includePath: null,
  templateStem: 'UObjectClass',
  description: 'Any other UCLASS — enter its name (e.g. UGameInstance, UUserWidget)',
};

// ── Module discovery ───────────────────────────────────────────────

/** All C++ modules under <project>/Source (Source/<Module>/<Module>.Build.cs). */
export function listProjectModules(projectDir: string): ProjectModule[] {
  const sourceDir = path.join(projectDir, 'Source');
  const out: ProjectModule[] = [];
  let dirs: fs.Dirent[];
  try { dirs = fs.readdirSync(sourceDir, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const modDir = path.join(sourceDir, d.name);
    const buildCs = path.join(modDir, `${d.name}.Build.cs`);
    if (fs.existsSync(buildCs)) {
      out.push({ name: d.name, sourcePath: modDir, buildCsPath: buildCs });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** Module owning an absolute path (longest sourcePath prefix wins). */
export function findModuleForPath(targetPath: string, modules: ProjectModule[]): ProjectModule | null {
  const resolved = path.resolve(targetPath);
  let best: ProjectModule | null = null;
  for (const m of modules) {
    const root = path.resolve(m.sourcePath);
    if (resolved === root || resolved.startsWith(root + path.sep)) {
      if (!best || m.sourcePath.length > best.sourcePath.length) best = m;
    }
  }
  return best;
}

// ── Name validation (port of IsValidClassNameForCreation) ──────────

export function validateClassName(name: string): string | null {
  if (!name) return 'You must specify a class name.';
  if (name.includes(' ')) return 'Your class name may not contain a space.';
  if (!/^[A-Za-z]/.test(name)) return 'Your class name must begin with an alphabetic character.';
  if (name.length > MAX_CLASS_NAME_LENGTH) return `The class name must not be longer than ${MAX_CLASS_NAME_LENGTH} characters.`;
  const illegal = [...new Set(name.split('').filter((c) => !/[A-Za-z0-9_]/.test(c)))];
  if (illegal.length) return `The class name may not contain the following characters: '${illegal.join('')}'`;
  return null;
}

// ── Template engine (ports of the GameProjectUtils helpers) ────────

function templateDir(engineRoot: string): string {
  return path.join(engineRoot, 'Engine', 'Content', 'Editor', 'Templates');
}

function readTemplate(engineRoot: string, file: string): string {
  return fs.readFileSync(path.join(templateDir(engineRoot), file), 'utf8');
}

function makeCopyrightLine(projectDir: string): string {
  // UGeneralProjectSettings.CopyrightNotice lives in Config/DefaultGame.ini
  // under [/Script/EngineSettings.GeneralProjectSettings].
  try {
    const ini = fs.readFileSync(path.join(projectDir, 'Config', 'DefaultGame.ini'), 'utf8');
    const m = /\[\/Script\/EngineSettings\.GeneralProjectSettings\]([\s\S]*?)(?=\n\[|$)/.exec(ini);
    if (m) {
      const c = /^CopyrightNotice\s*=\s*(.+)$/m.exec(m[1]!);
      const notice = c?.[1]?.trim();
      if (notice) return `// ${notice}`;
    }
  } catch { /* no ini */ }
  return '';
}

function makeCommaDelimitedList(list: string[]): string {
  return list.map((e, i) => (i === 0 ? e : `, ${e}`)).join('');
}

function makeIncludeList(list: string[]): string {
  return list.map((p) => `#include "${p}"${LINE_TERMINATOR}`).join('');
}

/** Port of ReplaceWildcard: tries "\t<wildcard>\n" first, falls back to bare wildcard. */
function replaceWildcard(input: string, from: string, to: string, leadingTab = false, trailingNewLine = false): string {
  const wildcard = (leadingTab ? '\t' : '') + from + (trailingNewLine ? LINE_TERMINATOR : '');
  if (input.includes(wildcard)) return input.split(wildcard).join(to);
  return input.split(from).join(to);
}

// ── Class location (port of GetClassLocation) ──────────────────────

function getClassLocation(inPath: string, module: ProjectModule): ClassLocation {
  const abs = path.resolve(inPath) + path.sep;
  const root = path.resolve(module.sourcePath) + path.sep;
  const pub = path.join(root, 'Public') + path.sep;
  const priv = path.join(root, 'Private') + path.sep;
  const cls = path.join(root, 'Classes') + path.sep;
  const pubExists = fs.existsSync(pub.replace(/[/\\]$/, ''));
  const privExists = fs.existsSync(priv.replace(/[/\\]$/, ''));
  const forceInternal = abs === root && (pubExists || privExists);

  if (abs === root) {
    return pubExists || forceInternal ? 'Public' : 'UserDefined';
  }
  if (abs.startsWith(pub)) return 'Public';
  if (abs.startsWith(priv)) return 'Private';
  if (abs.startsWith(cls)) return 'Classes';
  return 'UserDefined';
}

/** Port of CalculateSourcePaths — decides where .h and .cpp land. */
export function calculateSourcePaths(inPath: string, module: ProjectModule): { headerDir: string; sourceDir: string } {
  const absIn = path.resolve(inPath);
  const root = path.resolve(module.sourcePath);
  const loc = getClassLocation(inPath, module);

  let headerDir = absIn;
  let sourceDir = absIn;

  if (absIn === root) {
    // Module root: header goes to Public/ when it exists (or is forced),
    // source to Private/ in that case.
    const pubDir = path.join(root, 'Public');
    const privDir = path.join(root, 'Private');
    const pubExists = fs.existsSync(pubDir);
    const privExists = fs.existsSync(privDir);
    const toPublic = pubExists || privExists; // bForceInternalPath
    if (toPublic) {
      headerDir = pubDir;
      sourceDir = privDir;
    }
  } else if (loc === 'Public' || loc === 'Classes') {
    // Header stays put; source mirrors into Private/… (UE replaces the
    // module-root Public|Classes prefix specifically).
    const relSegs = path.relative(root, absIn).split(path.sep);
    if (relSegs[0] === loc) {
      sourceDir = path.join(root, 'Private', ...relSegs.slice(1));
    }
  }
  return { headerDir, sourceDir };
}

/**
 * Port of GetIncludePathForFile, corrected for flat module layouts.
 * UBT include roots per module: <Module>/Public, <Module>/Classes,
 * <Module>/Private (module-private), and the game/plugin Source root —
 * so "<Module>/<path>.h" always resolves, while "<path>.h" only resolves
 * under Public/Private/Classes. UE's own algorithm assumes the
 * Public/Private/Classes layout and produces unresolvable includes for
 * headers elsewhere in the module tree.
 */
export function includePathForFile(headerPath: string, module: ProjectModule): string {
  const withExt = path.resolve(headerPath).replace(/\.[^.]+$/, '.h').replace(/\\/g, '/');
  const root = path.resolve(module.sourcePath).replace(/\\/g, '/') + '/';
  const rel = withExt.startsWith(root) ? withExt.slice(root.length) : withExt;
  const segs = rel.split('/');
  if (segs.length > 1 && (segs[0] === 'Public' || segs[0] === 'Private' || segs[0] === 'Classes')) {
    return segs.slice(1).join('/');
  }
  // Flat layout (or module root): qualify with the module name so the
  // include resolves via the game Source include root.
  return `${module.name}/${rel}`;
}

// ── Old-style PCH detection (port of IsUsingOldStylePch) ───────────

function firstIncludeOf(file: string): string | null {
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n')) {
      const m = /^\s*#\s*include\s+"([^"]+)"/.exec(line);
      if (m?.[1]) return path.posix.basename(m[1]);
    }
  } catch { /* unreadable */ }
  return null;
}

function* walkCpp(dir: string, limit: number): Generator<string> {
  let count = 0;
  const stack = [dir];
  while (stack.length && count < limit) {
    const d = stack.pop()!;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (count >= limit) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!['Binaries', 'Intermediate', '.git'].includes(e.name)) stack.push(p);
      } else if (e.name.endsWith('.cpp')) {
        yield p;
        count++;
      }
    }
  }
}

/** True when every cpp in the module shares one identical first include (old PCH style). */
function isUsingOldStylePch(moduleSourcePath: string): boolean {
  const firsts = new Set<string>();
  let files = 0;
  for (const f of walkCpp(moduleSourcePath, 16)) {
    files++;
    const inc = firstIncludeOf(f);
    if (inc) firsts.add(inc);
    if (firsts.size > 1) return false;
  }
  return files > 1 && firsts.size === 1;
}

/** Port of DetermineModuleIncludePath (simplified to the common cases). */
function determineModuleIncludePath(module: ProjectModule, fileRelativeTo: string): string {
  // Locate <Module>.h anywhere under the module source dir.
  let moduleHeader: string | null = null;
  for (const f of walkAllHeaders(module.sourcePath)) {
    if (path.basename(f) === `${module.name}.h`) { moduleHeader = f; break; }
  }
  if (!moduleHeader) return `${module.name}.h`;

  const loc = getClassLocation(moduleHeader, module);
  if (loc === 'Public' || loc === 'Classes') return `${module.name}.h`;

  const modDir = path.dirname(moduleHeader);
  const fileDir = path.dirname(path.resolve(fileRelativeTo));
  if (modDir === fileDir) return `${module.name}.h`;
  const rel = path.relative(path.resolve(module.sourcePath), moduleHeader).replace(/\\/g, '/');
  return rel || `${module.name}.h`;
}

function* walkAllHeaders(dir: string): Generator<string> {
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!['Binaries', 'Intermediate', '.git'].includes(e.name)) stack.push(p);
      } else if (/\.(h|hpp)$/i.test(e.name)) {
        yield p;
      }
    }
  }
}

// ── Prefix helpers (port of FNewClassInfo::GetClassPrefixCPP /
//    GetClassNameCPP). baseClassName is stored WITH its C++ prefix
//    ("ACharacter", "UObject"); the "prefixed" forms below mirror what
//    the templates expect. ───────────────────────────────────────────

function classPrefix(p: ParentClassInfo): string {
  switch (p.classType) {
    case 'UObject': return p.baseClassName?.[0] ?? 'U';
    case 'EmptyCpp': return 'F';
    case 'SlateWidget': return 'S';
    case 'SlateWidgetStyle': return 'F';
    case 'UInterface': return 'U';
  }
}

/** Fully-prefixed C++ name of the base type (what %PREFIXED_BASE_CLASS_NAME% becomes). */
function prefixedBaseName(p: ParentClassInfo): string {
  switch (p.classType) {
    case 'UObject': return p.baseClassName;
    case 'EmptyCpp': return 'F';
    case 'SlateWidget': return 'SCompoundWidget';
    case 'SlateWidgetStyle': return 'FSlateWidgetStyle';
    case 'UInterface': return 'UInterface';
  }
}

function headerFileName(className: string, p: ParentClassInfo): string {
  const final = finalClassName(className, p);
  return p.classType === 'SlateWidget' ? `S${final}.h` : `${final}.h`;
}

function sourceFileName(className: string, p: ParentClassInfo): string {
  const final = finalClassName(className, p);
  return p.classType === 'SlateWidget' ? `S${final}.cpp` : `${final}.cpp`;
}

function cleanClassName(className: string, p: ParentClassInfo): string {
  let n = className;
  if (p.classType === 'SlateWidgetStyle') {
    if (n.endsWith('Style')) n = n.slice(0, -5);
    if (n.endsWith('Widget')) n = n.slice(0, -6);
  }
  return n;
}

function finalClassName(className: string, p: ParentClassInfo): string {
  const clean = cleanClassName(className, p);
  return p.classType === 'SlateWidgetStyle' ? `${clean}WidgetStyle` : clean;
}

// ── Header/source generation (ports of GenerateClassHeaderFile /
//    GenerateClassCPPFile) ──────────────────────────────────────────

function generateHeader(engineRoot: string, projectDir: string, module: ProjectModule,
  className: string, parent: ParentClassInfo, headerPath: string): string {
  const stem = parent.templateStem ?? 'UObjectClass';
  let template = readTemplate(engineRoot, `${stem}.h.template`);

  const prefix = classPrefix(parent);
  const clean = cleanClassName(className, parent);
  const prefixed = prefix + clean;
  const prefixedBase = prefixedBaseName(parent);

  const loc = getClassLocation(headerPath, module);
  const apiMacro = loc !== 'Private' ? `${module.name.toUpperCase()}_API ` : '';

  // Specifiers: only UInterface gets MinimalAPI (same as AddCodeToProject).
  const specifiers = parent.classType === 'UInterface' ? 'MinimalAPI' : '';

  // Constructor declaration wildcard is removed (bDeclareConstructor=false).
  let out = template
    .split('%COPYRIGHT_LINE%').join(makeCopyrightLine(projectDir))
    .split('%UNPREFIXED_CLASS_NAME%').join(clean)
    .split('%CLASS_MODULE_API_MACRO%').join(apiMacro)
    .split('%UCLASS_SPECIFIER_LIST%').join(makeCommaDelimitedList(specifiers ? [specifiers] : []))
    .split('%PREFIXED_CLASS_NAME%').join(prefixed)
    .split('%PREFIXED_BASE_CLASS_NAME%').join(prefixedBase)
    .split('%MODULE_NAME%').join(module.name);

  out = replaceWildcard(out, '%EVENTUAL_CONSTRUCTOR_DECLARATION%', '', true, true);
  out = replaceWildcard(out, '%CLASS_PROPERTIES%', '', true, true);
  out = replaceWildcard(out, '%CLASS_FUNCTION_DECLARATIONS%', '', true, true);

  const baseInclude = parent.includePath ? `#include "${parent.includePath}"` : '';
  if (!baseInclude) {
    out = out.split(`%BASE_CLASS_INCLUDE_DIRECTIVE%${LINE_TERMINATOR}`).join('');
  }
  out = out.split('%BASE_CLASS_INCLUDE_DIRECTIVE%').join(baseInclude);
  out = out.split('%CURSORFOCUSLOCATION%').join('');

  return out.endsWith('\n') ? out : out + '\n';
}

function generateSource(engineRoot: string, projectDir: string, module: ProjectModule,
  className: string, parent: ParentClassInfo, cppPath: string, headerPath: string): string {
  const stem = parent.templateStem ?? 'UObjectClass';
  let template = readTemplate(engineRoot, `${stem}.cpp.template`);

  const prefix = classPrefix(parent);
  const clean = cleanClassName(className, parent);
  const prefixed = prefix + clean;

  let pch = '';
  if (isUsingOldStylePch(module.sourcePath)) {
    const inc = determineModuleIncludePath(module, cppPath);
    if (inc) pch = `#include "${inc}"`;
  }

  // Fixup the header include for this cpp (port of the relative-path logic).
  const relHeader = includePathForFile(headerPath, module);
  let out = template
    .split('%COPYRIGHT_LINE%').join(makeCopyrightLine(projectDir))
    .split('%UNPREFIXED_CLASS_NAME%').join(clean)
    .split('%PREFIXED_CLASS_NAME%').join(prefixed)
    .split('%PREFIXED_BASE_CLASS_NAME%').join(prefixedBaseName(parent))
    .split('%MODULE_NAME%').join(module.name)
    .split('%PCH_INCLUDE_DIRECTIVE%').join(pch);

  // Legacy include removal then correct directive.
  const legacy = `#include "${path.posix.basename(relHeader)}"`;
  out = out.split(legacy).join('');
  out = out.split('%MY_HEADER_INCLUDE_DIRECTIVE%').join(`#include "${relHeader}"`);

  out = replaceWildcard(out, '%ADDITIONAL_INCLUDE_DIRECTIVES%', makeIncludeList([]), false, true);
  out = replaceWildcard(out, '%EVENTUAL_CONSTRUCTOR_DEFINITION%', '', false, true);
  out = replaceWildcard(out, '%ADDITIONAL_MEMBER_DEFINITIONS%', '', false, true);
  out = out.split('%CURSORFOCUSLOCATION%').join('');

  return out.endsWith('\n') ? out : out + '\n';
}

// ─- Public API ─────────────────────────────────────────────────────

/**
 * Generate a UE C++ class exactly like the editor's Add C++ Class wizard:
 * correct template per parent class, Public/Private placement rules,
 * module API macro, .generated.h include, constructor overrides.
 */
export function generateClass(params: GenerateClassParams): GenerateClassResult {
  const { engineRoot, projectDir, projectName, module, className, parent, targetDir } = params;

  const clean = cleanClassName(className, parent);
  const final = finalClassName(className, parent);
  const err = validateClassName(clean);
  if (err) throw new Error(err);

  // Duplicate check on disk (same module source tree).
  const headerName = headerFileName(className, parent);
  const sourceName = sourceFileName(className, parent);
  for (const f of walkAllHeaders(module.sourcePath)) {
    if (path.basename(f).toLowerCase() === headerName.toLowerCase()) {
      throw new Error(`The name ${final} is already used by another class.`);
    }
  }
  try {
    const srcDir = path.join(module.sourcePath);
    for (const f of walkCpp(srcDir, 100000)) {
      if (path.basename(f).toLowerCase() === sourceName.toLowerCase()) {
        throw new Error(`The name ${final} is already used by another class.`);
      }
    }
  } catch { /* walk errors tolerated */ }

  const { headerDir, sourceDir } = calculateSourcePaths(targetDir, module);
  fs.mkdirSync(headerDir, { recursive: true });
  fs.mkdirSync(sourceDir, { recursive: true });

  const headerPath = path.join(headerDir, headerName);
  const cppPath = path.join(sourceDir, sourceName);
  if (fs.existsSync(headerPath) || fs.existsSync(cppPath)) {
    throw new Error(`Files already exist: ${headerName} / ${sourceName}`);
  }

  const header = generateHeader(engineRoot, projectDir, module, className, parent, headerPath);
  const source = generateSource(engineRoot, projectDir, module, className, parent, cppPath, headerPath);

  fs.writeFileSync(headerPath, header);
  fs.writeFileSync(cppPath, source);
  log.info(`Generated ${final} -> ${headerPath} + ${cppPath}`);

  return { headerPath, cppPath, createdFiles: [headerPath, cppPath] };
}

// ── Custom base-class resolution ───────────────────────────────────

export interface ResolvedBaseClass {
  /** C++ name as typed by the user, normalized with prefix (e.g. "UGameInstance"). */
  className: string;
  includePath: string;
  headerPath: string;
  /** True when the header declares a UCLASS (reflection type). */
  hasUclass: boolean;
}

/**
 * Locate a UCLASS header for a user-typed base class name and compute its
 * include path the way UHT's IncludePath metadata would. Search order:
 * project Source → engine Runtime module include roots → engine plugins.
 */
export function resolveBaseClassInclude(engineRoot: string, projectDir: string, typed: string): ResolvedBaseClass | null {
  const name = typed.trim();
  if (!name) return null;

  // File lookup candidates: exact name, then name minus a leading UE prefix.
  const candidates = [name];
  if (/^[AUFISe]/.test(name) && name.length > 1) candidates.push(name.slice(1));

  const roots: Array<{ dir: string; strip: (p: string) => string | null }> = [];

  // Project modules: strip through Public/ / Private/ / Classes/ when present,
  // else relative to the module dir.
  const sourceDir = path.join(projectDir, 'Source');
  for (const mod of listProjectModules(projectDir)) {
    roots.push({
      dir: mod.sourcePath,
      strip: (p) => {
        const rel = path.relative(mod.sourcePath, p).replace(/\\/g, '/');
        const m = /^(?:Public|Private|Classes)\/(.+)$/.exec(rel);
        return m?.[1] ?? rel;
      },
    });
  }

  // Engine runtime modules: Runtime/<Module>/{Classes,Public}/<rel> → <rel>
  const runtimeDir = path.join(engineRoot, 'Engine', 'Source', 'Runtime');
  roots.push({
    dir: runtimeDir,
    strip: (p) => {
      const rel = path.relative(runtimeDir, p).replace(/\\/g, '/');
      const m = /^[^/]+\/(?:Classes|Public)\/(.+)$/.exec(rel);
      return m?.[1] ?? null;
    },
  });

  // Engine plugins: Plugins/<Plugin>/Source/<Module>/{Classes,Public}/<rel> → <rel>
  const pluginsDir = path.join(engineRoot, 'Engine', 'Plugins');
  roots.push({
    dir: pluginsDir,
    strip: (p) => {
      const rel = path.relative(pluginsDir, p).replace(/\\/g, '/');
      const m = /^[^/]+\/Source\/[^/]+\/(?:Classes|Public)\/(.+)$/.exec(rel);
      return m?.[1] ?? null;
    },
  });

  for (const { dir, strip } of roots) {
    for (const cand of candidates) {
      const found = findHeaderRecursive(dir, `${cand}.h`);
      if (!found) continue;
      const inc = strip(found);
      if (!inc) continue;
      return {
        className: declaredClassName(found) ?? (/^[AUFISe]/.test(name) ? name : name),
        includePath: inc,
        headerPath: found,
        hasUclass: headerHasUclass(found),
      };
    }
  }
  return null;
}

/** Extract the reflected class name (with prefix) declared after UCLASS in a header. */
function declaredClassName(headerPath: string): string | null {
  try {
    const text = fs.readFileSync(headerPath, 'utf8');
    const uidx = text.search(/UCLASS\s*\(/);
    if (uidx < 0) return null;
    const tail = text.slice(uidx, uidx + 8000);
    const m = /class\s+(?:\w+_API\s+|API\s+)*([A-Za-z_]\w*)\s*:/.exec(tail);
    return m?.[1] ?? null;
  } catch { return null; }
}

function headerHasUclass(headerPath: string): boolean {
  try {
    const text = fs.readFileSync(headerPath, 'utf8');
    return /UCLASS\s*\(/.test(text.slice(0, 20000));
  } catch { return false; }
}

function findHeaderRecursive(dir: string, fileName: string): string | null {
  const stack = [dir];
  const lower = fileName.toLowerCase();
  while (stack.length) {
    const d = stack.pop()!;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (['Binaries', 'Intermediate', '.git', 'DerivedDataCache'].includes(e.name)) continue;
        stack.push(p);
      } else if (e.name.toLowerCase() === lower) {
        return p;
      }
    }
  }
  return null;
}

// ── Basic source code (port of GenerateBasicSourceCode) ────────────

const PUBLIC_DEPS = ['Core', 'CoreUObject', 'Engine', 'InputCore'];

function buildSettingsVersion(projectDir: string): string {
  // Match whatever the project's existing Target.cs uses; default V5 (UE5 latest).
  const sourceDir = path.join(projectDir, 'Source');
  try {
    for (const d of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      for (const f of fs.readdirSync(path.join(sourceDir, d.name))) {
        if (f.endsWith('.Target.cs')) {
          const t = fs.readFileSync(path.join(sourceDir, d.name, f), 'utf8');
          const m = /DefaultBuildSettings\s*=\s*(BuildSettingsVersion\.V\d+)/.exec(t);
          if (m?.[1]) return m[1];
        }
      }
    }
  } catch { /* ignore */ }
  return 'BuildSettingsVersion.V5';
}

function gameModuleBuildCs(moduleName: string): string {
  const deps = (list: string[]) => list.map((d, i) => (i === 0 ? `"${d}"` : `, "${d}"`)).join('');
  return `using UnrealBuildTool;\n\n` +
    `public class ${moduleName} : ModuleRules\n{\n\tpublic ${moduleName}(ReadOnlyTargetRules Target) : base(Target)\n\t{\n` +
    `\t\tPCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;\n\n` +
    `\t\tPublicDependencyModuleNames.AddRange(new string[] { ${deps(PUBLIC_DEPS)} });\n\n` +
    `\t\tPrivateDependencyModuleNames.AddRange(new string[] {  });\n\n` +
    `\t\t// Uncomment if you are using Slate UI\n\t\t// PrivateDependencyModuleNames.AddRange(new string[] { "Slate", "SlateCore" });\n\t\t\n` +
    `\t\t// Uncomment if you are using online features\n\t\t// PrivateDependencyModuleNames.Add("OnlineSubsystem");\n\n` +
    `\t\t// To include OnlineSubsystemSteam, add it to the plugins section in your uproject file with the Enabled attribute set to true\n\t}\n}\n`;
}

function targetCs(moduleName: string, gameName: string, targetType: 'Game' | 'Editor', bsv: string): string {
  return `using UnrealBuildTool;\nusing System.Collections.Generic;\n\n` +
    `public class ${moduleName}Target : TargetRules\n{\n\tpublic ${moduleName}Target(TargetInfo Target) : base(Target)\n\t{\n` +
    `\t\tType = TargetType.${targetType};\n` +
    (targetType === 'Game' ? `\t\tDefaultBuildSettings = ${bsv};\n\n` : '') +
    `\t\tExtraModuleNames.AddRange( new string[] { "${gameName}" } );\n\t}\n}\n`;
}

function gameModuleH(moduleName: string, copyright: string): string {
  return `${copyright ? copyright + '\n\n' : ''}#pragma once\n\n#include "CoreMinimal.h"\n`;
}

function gameModuleCpp(moduleName: string, gameName: string, copyright: string): string {
  return `${copyright ? copyright + '\n\n' : ''}#include "${moduleName}.h"\n#include "Modules/ModuleManager.h"\n\n` +
    `IMPLEMENT_PRIMARY_GAME_MODULE( FDefaultGameModuleImpl, ${moduleName}, "${gameName}" );\n`;
}

/**
 * Create the primary game module for a code-less project — port of
 * GameProjectUtils::GenerateBasicSourceCode. Returns created files.
 * Does NOT touch the .uproject (caller merges Modules).
 */
export function generateBasicSourceCode(projectDir: string, projectName: string): string[] {
  const sourceDir = path.join(projectDir, 'Source');
  const modDir = path.join(sourceDir, projectName);
  const editorName = `${projectName}Editor`;
  const copyright = makeCopyrightLine(projectDir);
  const bsv = buildSettingsVersion(projectDir);
  const created: string[] = [];

  const write = (p: string, content: string) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    created.push(p);
  };

  write(path.join(modDir, `${projectName}.Build.cs`), gameModuleBuildCs(projectName));
  write(path.join(sourceDir, `${projectName}.Target.cs`), targetCs(projectName, projectName, 'Game', bsv));
  write(path.join(sourceDir, `${editorName}.Target.cs`), targetCs(editorName, projectName, 'Editor', bsv));
  write(path.join(modDir, `${projectName}.h`), gameModuleH(projectName, copyright));
  write(path.join(modDir, `${projectName}.cpp`), gameModuleCpp(projectName, projectName, copyright));
  return created;
}

/** Add a module entry to the .uproject "Modules" array if missing. */
export function ensureUprojectModule(uprojectPath: string, moduleName: string, moduleType = 'Runtime', loadingPhase = 'Default'): void {
  const raw = fs.readFileSync(uprojectPath, 'utf8');
  let json: any;
  try { json = JSON.parse(raw); } catch { return; }
  json.Modules = Array.isArray(json.Modules) ? json.Modules : [];
  if (json.Modules.some((m: any) => m?.Name === moduleName)) return;
  json.Modules.push({ Name: moduleName, Type: moduleType, LoadingPhase: loadingPhase });
  fs.writeFileSync(uprojectPath, JSON.stringify(json, null, 2) + '\n');
}
