import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { Logger } from '../core/logger';
import { PlatformInfo } from '../platform/paths';
import { whichOnPath } from '../tools/portable';

const log = new Logger('uclangd.source');

/** UClangd fork (UE-focused clangd) — tag tracks the UE 5.9 line. */
export const UCLANGD_REPO = 'RayhanSayedi/UClangd';
export const UCLANGD_REF = 'uclangd-ue59';

/** Sparse-checkout dirs required for a clangd build (mirrors our local clone). */
const SPARSE_DIRS = ['clang', 'clang-tools-extra', 'cmake', 'llvm', 'utils', 'third-party'];

export type ProgressFn = (msg: string) => void;

function run(cmd: string, args: string[], opts: { cwd?: string; signal?: AbortSignal } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: opts.cwd, signal: opts.signal, timeout: 30 * 60 * 1000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.slice(0, 3).join(' ')}… failed: ${(stderr || err.message).slice(0, 500)}`));
      else resolve(stdout);
    });
  });
}

export function isCheckout(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'llvm', 'CMakeLists.txt'))
    && fs.existsSync(path.join(dir, 'clang-tools-extra', 'clangd'));
}

/** Download + extract a GitHub tarball for repo@ref. */
async function fetchTarball(repo: string, ref: string, destDir: string, onProgress?: ProgressFn, signal?: AbortSignal): Promise<void> {
  const url = `https://codeload.github.com/${repo}/tar.gz/refs/tags/${ref}`;
  onProgress?.(`Downloading ${repo}@${ref} (full tree, ~400 MB)…`);
  const { downloadToFile } = await import('../tools/portable');
  const staging = `${destDir}.dl`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const archive = path.join(staging, 'src.tar.gz');
  await downloadToFile(url, archive, onProgress, signal);
  onProgress?.('Extracting source…');
  // Windows bsdtar cannot create symlinks (LLVM keeps them in test fixture
  // trees) and exits non-zero even though every required file extracted —
  // tolerate the failure and verify the checkout below instead.
  try {
    await run('tar', ['-xzf', archive, '-C', staging], { signal });
  } catch (e) {
    onProgress?.(`tar reported errors (usually harmless symlink fixtures): ${e instanceof Error ? e.message.slice(0, 140) : e}`);
  }
  fs.rmSync(archive, { force: true });
  const inner = fs.readdirSync(staging).find((d) => d !== 'src.tar.gz' && fs.statSync(path.join(staging, d)).isDirectory());
  if (!inner) throw new Error('tarball extraction produced no source directory');
  if (!isCheckout(path.join(staging, inner))) {
    throw new Error('source extraction incomplete — llvm/CMakeLists.txt or clang-tools-extra/clangd missing');
  }
  fs.renameSync(path.join(staging, inner), destDir);
  fs.rmSync(staging, { recursive: true, force: true });
}

/**
 * Ensure a UClangd/llvm-project checkout exists at destDir.
 * - Existing valid checkout → reused as-is
 * - git available → sparse partial clone (blob:none, only needed dirs)
 * - no git → full tarball download (larger, but zero prerequisites)
 */
export async function ensureSource(
  destDir: string,
  opts: { repo?: string; ref?: string; preferGit?: boolean } = {},
  onProgress?: ProgressFn,
  signal?: AbortSignal,
): Promise<{ path: string; method: 'existing' | 'git' | 'tarball' }> {
  const repo = opts.repo ?? UCLANGD_REPO;
  const ref = opts.ref ?? UCLANGD_REF;

  if (isCheckout(destDir)) {
    onProgress?.(`Using existing source at ${destDir}`);
    return { path: destDir, method: 'existing' };
  }

  const parent = path.dirname(destDir);
  fs.mkdirSync(parent, { recursive: true });
  const staging = `${destDir}.partial`;
  fs.rmSync(staging, { recursive: true, force: true });

  const git = whichOnPath('git');
  const useGit = opts.preferGit !== false && git !== null;

  try {
    if (useGit) {
      onProgress?.(`Cloning ${repo}@${ref} (sparse, partial)…`);
      await run(git!, ['clone', '--filter=blob:none', '--no-checkout', '--branch', ref,
        `https://github.com/${repo}.git`, staging], { signal });
      const gitIn = (args: string[]) => run(git!, args, { cwd: staging, signal });
      await gitIn(['sparse-checkout', 'init', '--cone']);
      await gitIn(['sparse-checkout', 'set', ...SPARSE_DIRS]);
      await gitIn(['checkout']);
      fs.rmSync(destDir, { recursive: true, force: true });
      fs.renameSync(staging, destDir);
      return { path: destDir, method: 'git' };
    }

    await fetchTarball(repo, ref, staging, onProgress, signal);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.renameSync(staging, destDir);
    return { path: destDir, method: 'tarball' };
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}
