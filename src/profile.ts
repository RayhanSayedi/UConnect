import { getConfig } from './core/config';

export type UConnectProfile = 'full' | 'basic';

/**
 * Resolve the active profile. 'full' is the default and gets all new
 * UClangd-powered features; 'basic' is the frozen legacy experience that
 * works with any stock clangd. First-run setup (Phase C) may set the
 * profile before providers register.
 */
export function resolveProfile(): UConnectProfile {
  return getConfig().profile === 'basic' ? 'basic' : 'full';
}
