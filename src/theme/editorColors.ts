import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

export type EditorColorScheme =
  | 'default'
  | 'riderDark'
  | 'riderLight'
  | 'riderMelonDark'
  | 'riderMelonLight'
  | 'githubDark'
  | 'githubLight'
  | 'oneDark'
  | 'oneLight'
  | 'monokai'
  | 'solarizedDark'
  | 'solarizedLight';

export const EDITOR_COLOR_SCHEMES: { id: EditorColorScheme; label: string; description: string }[] = [
  { id: 'default', label: 'Default', description: 'No custom code colors — use your theme as-is' },
  { id: 'riderDark', label: 'Rider Dark', description: 'JetBrains dark: green comments, tan strings, teal functions' },
  { id: 'riderLight', label: 'Rider Light', description: 'JetBrains light: blue keywords, green functions — needs a light theme' },
  { id: 'riderMelonDark', label: 'Rider Melon Dark', description: 'JetBrains variant: gray comments, cyan strings, light-green variables' },
  { id: 'riderMelonLight', label: 'Rider Melon Light', description: 'JetBrains variant light — needs a light theme' },
  { id: 'githubDark', label: 'GitHub Dark', description: 'GitHub dark palette: warm keywords, periwinkle functions' },
  { id: 'githubLight', label: 'GitHub Light', description: 'GitHub light palette — needs a light theme' },
  { id: 'oneDark', label: 'One Dark', description: 'Atom One Dark palette: purple keywords, blue functions' },
  { id: 'oneLight', label: 'One Light', description: 'Atom One Light palette — needs a light theme' },
  { id: 'monokai', label: 'Monokai', description: 'Classic Monokai: pink keywords, green functions, cyan types' },
  { id: 'solarizedDark', label: 'Solarized Dark', description: 'Solarized dark: muted, low-contrast earthy palette' },
  { id: 'solarizedLight', label: 'Solarized Light', description: 'Solarized light palette — needs a light theme' },
];

const SCHEME_FILES: Record<Exclude<EditorColorScheme, 'default'>, string> = {
  riderDark: 'uconnect-rider-dark.json',
  riderLight: 'uconnect-rider-light.json',
  riderMelonDark: 'uconnect-rider-melon-dark.json',
  riderMelonLight: 'uconnect-rider-melon-light.json',
  githubDark: 'uconnect-github-dark.json',
  githubLight: 'uconnect-github-light.json',
  oneDark: 'uconnect-one-dark.json',
  oneLight: 'uconnect-one-light.json',
  monokai: 'uconnect-monokai.json',
  solarizedDark: 'uconnect-solarized-dark.json',
  solarizedLight: 'uconnect-solarized-light.json',
};

const APPLIED_KEY = 'uconnect.appliedEditorColors';
const LEGACY_FLAG_KEY = 'uconnect.tokenColors.applied';

interface SchemeFile {
  tokenColorCustomizations?: {
    textMateRules?: { scope: unknown; settings: unknown }[];
    [k: string]: unknown;
  };
  semanticTokenColorCustomizations?: {
    enabled?: boolean;
    rules?: Record<string, unknown>;
  };
}

/** Exactly what we injected into editor settings — used to remove only our rules. */
interface AppliedColors {
  tokenRules: unknown[];
  semRules: Record<string, unknown>;
}

function canon(v: unknown): string {
  return JSON.stringify(v);
}

function loadSchemeFile(extensionPath: string, scheme: Exclude<EditorColorScheme, 'default'>): SchemeFile | null {
  try {
    const p = path.join(extensionPath, 'themes', SCHEME_FILES[scheme]);
    return JSON.parse(fs.readFileSync(p, 'utf8')) as SchemeFile;
  } catch {
    return null;
  }
}

function allSchemeFiles(extensionPath: string): [Exclude<EditorColorScheme, 'default'>, SchemeFile][] {
  return (Object.keys(SCHEME_FILES) as Exclude<EditorColorScheme, 'default'>[])
    .map((s) => [s, loadSchemeFile(extensionPath, s)] as [Exclude<EditorColorScheme, 'default'>, SchemeFile])
    .filter(([, f]) => f !== null) as [Exclude<EditorColorScheme, 'default'>, SchemeFile][];
}

/** If our rules are already present in settings (legacy one-shot apply), detect which scheme. */
function detectAppliedScheme(
  tokenRules: unknown[],
  semRules: Record<string, unknown>,
  extensionPath: string,
): AppliedColors | undefined {
  const curTok = new Set(tokenRules.map(canon));
  const curSem = new Map(Object.entries(semRules).map(([k, v]) => [k, canon(v)]));
  for (const [, file] of allSchemeFiles(extensionPath)) {
    const rules = file.tokenColorCustomizations?.textMateRules ?? [];
    const sem = file.semanticTokenColorCustomizations?.rules ?? {};
    const tokOk = rules.length > 0 && rules.every((r) => curTok.has(canon(r)));
    const semOk = Object.entries(sem).every(([k, v]) => curSem.get(k) === canon(v));
    if (tokOk && semOk) {
      return { tokenRules: rules, semRules: sem };
    }
  }
  return undefined;
}

function stripApplied(
  curTok: Record<string, unknown> | undefined,
  curSem: { enabled?: boolean; rules?: Record<string, unknown> } | undefined,
  applied: AppliedColors,
): { tok: Record<string, unknown>; semRules: Record<string, unknown> } {
  const appliedTok = new Set(applied.tokenRules.map(canon));
  const tok: Record<string, unknown> = { ...(curTok ?? {}) };
  if (Array.isArray(tok.textMateRules)) {
    tok.textMateRules = (tok.textMateRules as unknown[]).filter((r) => !appliedTok.has(canon(r)));
  }
  const semRules: Record<string, unknown> = { ...(curSem?.rules ?? {}) };
  for (const [k, v] of Object.entries(applied.semRules)) {
    if (canon(semRules[k]) === canon(v)) delete semRules[k];
  }
  return { tok, semRules };
}

/**
 * Apply (or remove, for 'default') the bundled editor token color scheme.
 * Only rules we previously injected are touched — user rules are preserved.
 */
export async function applyEditorColorScheme(
  context: vscode.ExtensionContext,
  scheme: EditorColorScheme,
): Promise<void> {
  const editorCfg = vscode.workspace.getConfiguration('editor');
  const curTok = editorCfg.get<Record<string, unknown>>('tokenColorCustomizations');
  const curSem = editorCfg.get<{ enabled?: boolean; rules?: Record<string, unknown> }>(
    'semanticTokenColorCustomizations');

  // Determine what we previously injected: explicit state, else detect the
  // legacy one-shot apply by matching scheme rules already in settings.
  let prev = context.globalState.get<AppliedColors>(APPLIED_KEY);
  if (!prev && context.globalState.get<boolean>(LEGACY_FLAG_KEY) === true) {
    const tokRules = Array.isArray(curTok?.textMateRules) ? (curTok.textMateRules as unknown[]) : [];
    prev = detectAppliedScheme(tokRules, curSem?.rules ?? {}, context.extensionUri.fsPath);
  }

  const { tok, semRules } = stripApplied(curTok, curSem, prev ?? { tokenRules: [], semRules: {} });

  let next: AppliedColors | undefined;
  if (scheme !== 'default') {
    const file = loadSchemeFile(context.extensionUri.fsPath, scheme);
    if (!file) {
      // Missing theme file — leave settings at stripped state rather than fail.
      await context.globalState.update(APPLIED_KEY, undefined);
      if (prev) {
        await editorCfg.update('tokenColorCustomizations', tok, vscode.ConfigurationTarget.Global);
        await editorCfg.update('semanticTokenColorCustomizations',
          { ...(curSem ?? {}), rules: semRules }, vscode.ConfigurationTarget.Global);
      }
      return;
    }
    const newRules = file.tokenColorCustomizations?.textMateRules ?? [];
    const newSem = file.semanticTokenColorCustomizations?.rules ?? {};
    const newTokSet = new Set(newRules.map(canon));
    const existing = Array.isArray(tok.textMateRules) ? (tok.textMateRules as unknown[]) : [];
    tok.textMateRules = [...newRules, ...existing.filter((r) => !newTokSet.has(canon(r)))];
    Object.assign(semRules, newSem);
    next = { tokenRules: newRules, semRules: newSem };
  }

  await editorCfg.update('tokenColorCustomizations', tok, vscode.ConfigurationTarget.Global);
  await editorCfg.update('semanticTokenColorCustomizations',
    { ...(curSem ?? {}), enabled: curSem?.enabled ?? true, rules: semRules },
    vscode.ConfigurationTarget.Global);
  await context.globalState.update(APPLIED_KEY, next);
}
