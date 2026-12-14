/**
 * UE reflection-macro specifier database + argument-list scanner.
 *
 * Source of truth: UE 5.9 UnrealHeaderTool specifier tables
 * (Engine/Source/Programs/Shared/EpicGames.UHT/Specifiers/*.cs). Table
 * inheritance: every macro table merges in "Default"; Class/Interface share
 * ClassBase (which has no own specifiers). Specifier names are
 * case-insensitive in UHT.
 *
 * clangd can't see inside UPROPERTY(...)/etc. — the arguments are UHT
 * keywords, not C++ — so UConnect provides specifier completion and
 * misspelling diagnostics itself.
 */

export type SpecArgKind = 'quoted' | 'ident' | 'meta' | 'list';

export interface SpecifierInfo {
  /** Specifier name without any `=...` suffix (e.g. `Category`). */
  name: string;
  /** One-line description shown in completion detail/hover. */
  doc: string;
  /** Present when the specifier takes a value (`Category="..."`). */
  arg?: SpecArgKind;
  /** Snippet placeholder inside the value position. */
  placeholder?: string;
  /** Literal text inserted before the placeholder (e.g. `OnRep_`). */
  valuePrefix?: string;
}

const f = (name: string, doc: string): SpecifierInfo => ({ name, doc });
const q = (name: string, doc: string, placeholder = 'Value'): SpecifierInfo => ({ name, doc, arg: 'quoted', placeholder });
const i = (name: string, doc: string, placeholder = 'Name', valuePrefix?: string): SpecifierInfo => ({ name, doc, arg: 'ident', placeholder, valuePrefix });
const m = (name: string, doc: string): SpecifierInfo => ({ name, doc, arg: 'meta' });
const l = (name: string, doc: string): SpecifierInfo => ({ name, doc, arg: 'list', placeholder: 'Item1,Item2' });

// Specifiers in the UHT "Default" table — merged into every macro.
const DEFAULT_SPECS: SpecifierInfo[] = [
  m('meta', 'Editor metadata key=value pairs, e.g. meta=(ClampMin=0)'),
  q('Category', 'Details-panel category path, e.g. Category="Combat|Melee"', 'CategoryName'),
  q('DisplayName', 'Blueprint-facing display name.'),
  q('FriendlyName', 'User-facing friendly name (blueprint/UMG).'),
  q('DocumentationPolicy', 'Controls where documentation is shown.'),
  q('SparseClassDataType', 'Sparse-class-data type for this declaration.'),
  f('BlueprintType', 'Can be used as a variable type in Blueprints.'),
  f('NotBlueprintType', 'Cannot be used as a Blueprint variable type.'),
  f('Blueprintable', 'Blueprint classes can derive from this.'),
  f('NotBlueprintable', 'Blueprint classes cannot derive from this.'),
  f('CallInEditor', 'Callable from a button in the editor details panel.'),
  f('BlueprintInternalUseOnly', 'Hidden from normal Blueprint menus.'),
  f('BlueprintInternalUseOnlyHierarchical', 'Hidden from Blueprint menus, including derived classes.'),
  f('Experimental', 'Marks the feature as experimental.'),
  f('EarlyAccessPreview', 'Marks the feature as early-access preview.'),
  f('StateStreamStaticState', 'StateTree state-stream: static state.'),
  f('StateStreamDynamicState', 'StateTree state-stream: dynamic state.'),
  f('StateStreamHandle', 'StateTree state-stream handle.'),
];

export const UPROPERTY_SPECS: SpecifierInfo[] = [
  // Edit/visibility group (only one allowed)
  f('EditAnywhere', 'Editable in the editor details panel for every instance.'),
  f('EditInstanceOnly', 'Editable per-instance, not in class defaults.'),
  f('EditDefaultsOnly', 'Editable only in the class defaults (CDO).'),
  f('VisibleAnywhere', 'Visible in the editor details panel but not editable.'),
  f('VisibleInstanceOnly', 'Deprecated — visible per-instance only.'),
  f('VisibleDefaultsOnly', 'Visible only in the class defaults.'),
  // Blueprint access
  f('BlueprintReadWrite', 'Readable and writable from Blueprints.'),
  f('BlueprintReadOnly', 'Readable from Blueprints; not writable.'),
  i('BlueprintSetter', 'Blueprint setter function for this property.', 'SetFunctionName'),
  i('BlueprintGetter', 'Blueprint getter function for this property.', 'GetFunctionName'),
  f('BlueprintAssignable', 'Can be assigned to in Blueprints (delegates).'),
  f('BlueprintCallable', 'Callable from Blueprints (delegate properties).'),
  f('BlueprintAuthorityOnly', 'Only executes on the authority (server).'),
  // Serialization / lifetime
  f('Config', 'Property is stored in the class config ini.'),
  f('GlobalConfig', 'Property is stored in the global (engine) config ini.'),
  f('Localized', 'Property is localized text.'),
  f('Transient', 'Not serialized or saved.'),
  f('DuplicateTransient', 'Not copied when the object is duplicated.'),
  f('TextExportTransient', 'Not exported to text (e.g. copy/paste, diffs).'),
  f('NonPIETransient', 'Not serialized in PIE sessions.'),
  f('NonPIEDuplicateTransient', 'Not duplicated in PIE sessions.'),
  f('Export', 'Object reference is a subobject exported with its owner.'),
  f('EditInline', 'Object reference can be edited inline in the details panel.'),
  f('NoClear', 'Reference cannot be cleared to None in the editor.'),
  f('EditFixedSize', 'Array elements cannot be added or removed in the editor.'),
  // Replication
  f('Replicated', 'Replicated from server to clients.'),
  i('ReplicatedUsing', 'Replicated; calls the named OnRep_ function on clients.', 'FunctionName', 'OnRep_'),
  f('NotReplicated', 'Explicitly excluded from replication.'),
  f('RepRetry', 'Replication is retried until acknowledged.'),
  f('Interp', 'Property supports interpolation.'),
  // Editor display
  f('NonTransactional', 'Changes are excluded from undo/transactions.'),
  f('Instanced', 'Object reference is instanced — created per owning object.'),
  f('AssetRegistrySearchable', 'Included in asset-registry searches.'),
  f('SimpleDisplay', 'Deprecated — for the simple display mode.'),
  f('AdvancedDisplay', 'Hidden under the "Advanced" section of the details panel.'),
  f('SaveGame', 'Serialized as part of save games.'),
  f('SkipSerialization', 'Skipped by the serializer entirely.'),
  // Overrides / misc
  f('ExperimentalOverridableLogic', 'Experimental: property logic can be overridden.'),
  f('ExperimentalAlwaysOverriden', 'Experimental: always uses the override.'),
  f('ExperimentalNeverOverriden', 'Experimental: never uses the override.'),
  f('ExperimentalExternalObjects', 'Experimental: allows external object references.'),
  f('ForcePostConstructLink', 'Forces a post-construct link for this property.'),
  f('Getter', 'Optional accessor function name for this property.'),
  f('Setter', 'Optional mutator function name for this property.'),
  f('FieldNotify', 'Property has a field-notify callback.'),
  f('AllowSelfReference', 'Allows the property to reference its own object.'),
  ...DEFAULT_SPECS,
];

export const UFUNCTION_SPECS: SpecifierInfo[] = [
  f('BlueprintCallable', 'Callable from Blueprint graphs.'),
  f('BlueprintImplementableEvent', 'Implemented in Blueprint; callable from C++.'),
  f('BlueprintNativeEvent', 'C++ default implementation, overridable in Blueprint.'),
  f('BlueprintAuthorityOnly', 'Only executes on the authority (server).'),
  f('BlueprintCosmetic', 'Also runs on simulated proxies (visual-only effects).'),
  f('BlueprintPure', 'Pure function — no side effects, no execution pins.'),
  f('BlueprintGetter', 'Marks this function as a Blueprint property getter.'),
  f('BlueprintSetter', 'Marks this function as a Blueprint property setter.'),
  f('CallInEditor', 'Callable from a button in the editor details panel.'),
  f('Exec', 'Exposed as a console command.'),
  // RPC specifiers (values optional — name the client/server variant function)
  f('Server', 'RPC executed on the server.'),
  f('Client', 'RPC executed on the owning client.'),
  f('NetMulticast', 'RPC executed on the server and all clients.'),
  f('Remote', 'RPC executed remotely.'),
  f('Reliable', 'RPC is guaranteed delivery (ordered, acked).'),
  f('Unreliable', 'RPC may be dropped (unordered, unacked).'),
  f('WithValidation', 'Server→client RPC is validated on the server first.'),
  f('CustomThunk', 'Uses a custom thunk for Blueprint invocation.'),
  f('SealedEvent', 'BlueprintImplementableEvent that cannot be overridden further.'),
  f('FieldNotify', 'Function is a field-notify callback.'),
  ...DEFAULT_SPECS,
];

export const UCLASS_SPECS: SpecifierInfo[] = [
  f('NoExport', 'Not exported outside its package.'),
  f('Intrinsic', 'Compiler-intrinsic class.'),
  f('ComponentWrapperClass', 'Wrapper class for a component.'),
  // Placeable / ownership
  f('Placeable', 'Can be placed in levels.'),
  f('NotPlaceable', 'Cannot be placed in levels.'),
  i('Within', 'Instances must be owned by an object of the given class.', 'ClassName'),
  f('EditInlineNew', 'Can be created inline in the details panel.'),
  f('NotEditInlineNew', 'Cannot be created inline in the details panel.'),
  f('DefaultToInstanced', 'Object references default to instanced.'),
  // Blueprint exposure (Default table also provides Blueprintable etc.)
  f('HideDropdown', 'Hidden from class-picker dropdowns.'),
  f('Hidden', 'Hidden from the editor.'),
  f('DependsOn', 'Depends on another class.'),
  f('MinimalAPI', 'Exports only the minimal set of API symbols.'),
  f('Const', 'Marks the class const.'),
  f('Partial', 'Partial (sparse) class definition.'),
  // Config
  i('Config', 'Class reads configuration from the named ini hierarchy.', 'ConfigName'),
  f('PerObjectConfig', 'Each object instance gets its own config.'),
  f('PerPlatformConfig', 'Config is per-platform.'),
  f('ConfigDoNotCheckDefaults', 'Skips config default checking.'),
  f('DefaultConfig', 'Uses the default config file.'),
  f('GlobalUserConfig', 'Uses the global user config.'),
  f('ProjectUserConfig', 'Uses the project user config.'),
  i('EditorConfig', 'Editor-only config hierarchy.', 'ConfigName'),
  // Class behavior
  f('Abstract', 'Cannot be instantiated directly.'),
  f('Deprecated', 'Class is deprecated.'),
  f('Transient', 'Not serialized with the outer.'),
  f('NonTransient', 'Serialized with the outer even if Transient default.'),
  f('Optional', 'Class is optional.'),
  f('CustomConstructor', 'Uses a custom constructor.'),
  // Details-panel categories
  f('CollapseCategories', 'Collapses all categories by default.'),
  f('DontCollapseCategories', 'Does not collapse categories by default.'),
  l('ShowCategories', 'Only these categories are shown.'),
  l('HideCategories', 'These categories are hidden.'),
  l('ShowFunctions', 'Only these functions are shown.'),
  l('HideFunctions', 'These functions are hidden.'),
  l('ClassGroup', 'Class picker grouping.'),
  l('AutoExpandCategories', 'Categories expanded by default.'),
  l('AutoCollapseCategories', 'Categories collapsed by default.'),
  l('PrioritizeCategories', 'Categories shown first.'),
  l('DontAutoCollapseCategories', 'Categories not auto-collapsed.'),
  f('AdvancedClassDisplay', 'Class shown under Advanced display.'),
  f('ConversionRoot', 'Root of an automatic type-conversion chain.'),
  f('NeedsDeferredDependencyLoading', 'Defers dependency loading.'),
  f('MatchedSerializers', 'Uses matched serializers.'),
  f('Interface', 'Class is an interface.'),
  f('CustomFieldNotify', 'Custom field-notify handling.'),
  i('SparseClassDataTypes', 'Sparse-class-data types.', 'TypeName'),
  ...DEFAULT_SPECS,
];

export const USTRUCT_SPECS: SpecifierInfo[] = [
  f('NoExport', 'Not exported outside its package.'),
  f('Atomic', 'Struct is atomic (single memory block).'),
  f('Immutable', 'Struct is immutable.'),
  f('HasDefaults', 'Struct has meaningful default values.'),
  f('HasNoOpConstructor', 'Struct has a no-op constructor.'),
  f('IsAlwaysAccessible', 'Struct is always accessible.'),
  f('IsCoreType', 'Struct is a core type.'),
  f('MinimalAPI', 'Exports only the minimal set of API symbols.'),
  ...DEFAULT_SPECS,
];

export const UENUM_SPECS: SpecifierInfo[] = [
  f('Flags', 'Enum is a bitfield (values combinable).'),
  f('MinimalAPI', 'Exports only the minimal set of API symbols.'),
  ...DEFAULT_SPECS,
];

export const UINTERFACE_SPECS: SpecifierInfo[] = [
  f('DependsOn', 'Depends on another interface.'),
  f('MinimalAPI', 'Exports only the minimal set of API symbols.'),
  f('ConversionRoot', 'Root of an automatic type-conversion chain.'),
  ...DEFAULT_SPECS,
];

export const SPECIFIERS: Record<string, SpecifierInfo[]> = {
  UPROPERTY: UPROPERTY_SPECS,
  UFUNCTION: UFUNCTION_SPECS,
  UCLASS: UCLASS_SPECS,
  USTRUCT: USTRUCT_SPECS,
  UENUM: UENUM_SPECS,
  UINTERFACE: UINTERFACE_SPECS,
};

/** Case-insensitive name sets (UHT specifier lookup is OrdinalIgnoreCase). */
export const SPECIFIER_NAMES: Record<string, Set<string>> = Object.fromEntries(
  Object.entries(SPECIFIERS).map(([k, v]) => [k, new Set(v.map((s) => s.name.toLowerCase()))]),
);

export interface MacroArg {
  /** Specifier name as written (before any `=value`). */
  name: string;
  /** Offset of `name` in the document text. */
  start: number;
  /** Offset just past `name`. */
  end: number;
}

export interface MacroArgs {
  macro: string;
  /** Offset of the macro name in the document text. */
  nameStart: number;
  /** Offset of the `(` opening the argument list. */
  open: number;
  /** Offset of the matching `)` (or text.length if unclosed). */
  close: number;
  /** All top-level specifier-like segments inside the parens. */
  args: MacroArg[];
}

/**
 * Finds every UE reflection-macro(...) invocation in `text` and returns the
 * leading identifier of each top-level comma-separated argument. String
 * literals and nested parens (meta=(...)) are skipped.
 */
export function parseMacroArgs(text: string): MacroArgs[] {
  const results: MacroArgs[] = [];
  const macroRe = /\b(UPROPERTY|UFUNCTION|UCLASS|USTRUCT|UENUM|UINTERFACE)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = macroRe.exec(text)) !== null) {
    const openParen = text.indexOf('(', m.index + m[1]!.length);
    if (openParen < 0) break;
    let closeParen = text.length;
    const args: MacroArg[] = [];
    let i = openParen + 1;
    let segStart = i;
    let depth = 1;
    let inStr = false;
    const pushSeg = (segEnd: number) => {
      // Extract leading identifier of the segment.
      let j = segStart;
      while (j < segEnd && /\s/.test(text[j]!)) j++;
      const idStart = j;
      while (j < segEnd && /[A-Za-z_]/.test(text[j]!)) j++;
      if (j > idStart) args.push({ name: text.slice(idStart, j), start: idStart, end: j });
    };
    while (i < text.length && depth > 0) {
      const c = text[i]!;
      if (inStr) {
        if (c === '\\') i++;
        else if (c === '"') inStr = false;
      } else if (c === '"') {
        inStr = true;
      } else if (c === '(') {
        depth++;
      } else if (c === ')') {
        depth--;
        if (depth === 0) {
          pushSeg(i);
          closeParen = i;
          break;
        }
      } else if (c === ',' && depth === 1) {
        pushSeg(i);
        segStart = i + 1;
      }
      i++;
    }
    results.push({ macro: m[1]!, nameStart: m.index, open: openParen, close: closeParen, args });
    macroRe.lastIndex = Math.max(macroRe.lastIndex, i);
  }
  return results;
}

/**
 * "Did you mean" candidates for a specifier name: prefix matches first
 * (incomplete tokens like `Blu`), then nearest by edit distance.
 */
export function suggestSpecifiers(macro: string, name: string, limit = 3): string[] {
  const known = SPECIFIER_NAMES[macro];
  if (!known) return [];
  const lower = name.toLowerCase();
  const prefixMatches = [...SPECIFIERS[macro]!]
    .map((s) => s.name)
    .filter((s) => {
      const sl = s.toLowerCase();
      return sl.startsWith(lower) && sl !== lower;
    });
  if (prefixMatches.length > 0) return prefixMatches.slice(0, limit);
  return [...SPECIFIERS[macro]!]
    .map((s) => ({ s: s.name, d: editDistance(lower, s.name.toLowerCase()) }))
    .filter((x) => x.d <= Math.max(2, Math.floor(lower.length / 3)))
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map((x) => x.s);
}

/** Levenshtein distance — for "did you mean" suggestions. */
export function editDistance(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length]!;
}
