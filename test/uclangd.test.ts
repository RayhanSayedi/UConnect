import { describe, it, expect } from 'vitest';
import { renderClangdConfig, managedClangdConfigPath } from '../src/uclangd/clangdConfig';
import { uclangdDirs } from '../src/uclangd/discovery';
import * as path from 'path';

describe('renderClangdConfig', () => {
  it('contains the managed marker and suppresses unused-parameter', () => {
    const out = renderClangdConfig({ backgroundIndex: true });
    expect(out).toContain('Managed by UConnect');
    expect(out).toContain('- unused-parameter');
    expect(out).toContain('Background: Index');
  });

  it('maps backgroundIndex=false to Index.Background: Skip', () => {
    const out = renderClangdConfig({ backgroundIndex: false });
    expect(out).toContain('Background: Skip');
  });
});

describe('managedClangdConfigPath', () => {
  it('places .clangd at the project root', () => {
    expect(managedClangdConfigPath('/proj')).toBe(path.join('/proj', '.clangd'));
  });
});

describe('uclangdDirs', () => {
  it('returns per-platform install dirs', () => {
    const linux = uclangdDirs({ platform: 'linux', isLinux: true, isWindows: false, isMac: false, homeDir: '/home/u', exeSuffix: '' });
    expect(linux[0]).toBe('/home/u/.local/share/uclangd/bin');
    const win = uclangdDirs({ platform: 'win32', isLinux: false, isWindows: true, isMac: false, homeDir: 'C:\\Users\\u', exeSuffix: '.exe' });
    expect(win[0]).toContain('uclangd');
  });
});
