import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../core/logger';

const log = new Logger('uclangd.config');

export const CLANGD_CONFIG_NAME = '.clangd';
const MANAGED_MARKER = '# Managed by UConnect';

export interface ClangdConfigOptions {
  /** Maps to Index.Background — false disables clangd's background index. */
  backgroundIndex: boolean;
}

/**
 * Generate the .clangd content for a UE project. Written at the project root
 * so it is an ancestor of Source/** and picked up by clangd's per-file
 * config search. Conservative v1: suppression names are clang warning-option
 * names (verified against clangd's isDiagnosticSuppressed).
 */
export function renderClangdConfig(opts: ClangdConfigOptions): string {
  const lines = [
    `${MANAGED_MARKER} — regenerated automatically; safe to delete.`,
    '# UE-aware clangd configuration (UConnect Full profile).',
    'CompileFlags:',
    '  Add: []',
    '  Remove: []',
    'Diagnostics:',
    '  Suppress:',
    '    # UE style permits unnamed/unused parameters; clangd only emits',
    '    # this when -Wunused-parameter is active.',
    '    - unused-parameter',
    'Index:',
    `  Background: ${opts.backgroundIndex ? 'Index' : 'Skip'}`,
    '',
  ];
  return lines.join('\n');
}

export function managedClangdConfigPath(projectDir: string): string {
  return path.join(projectDir, CLANGD_CONFIG_NAME);
}

/**
 * Ensure <projectDir>/.clangd exists with UConnect-managed content.
 * Never clobbers a user-owned .clangd (no marker) — logs and skips instead.
 * Returns the path when written/current, null when skipped or failed.
 */
export function ensureClangdConfig(
  projectDir: string,
  opts: ClangdConfigOptions,
): string | null {
  const dest = managedClangdConfigPath(projectDir);
  const content = renderClangdConfig(opts);
  try {
    if (fs.existsSync(dest)) {
      const existing = fs.readFileSync(dest, 'utf8');
      if (!existing.includes(MANAGED_MARKER)) {
        log.warn(`${dest} exists and is not UConnect-managed — leaving it untouched`);
        return null;
      }
      if (existing === content) return dest;
    }
    const tmp = `${dest}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, dest);
    log.info(`Wrote managed .clangd: ${dest}`);
    return dest;
  } catch (e) {
    log.warn(`Failed to write .clangd for ${projectDir}`, e);
    return null;
  }
}
