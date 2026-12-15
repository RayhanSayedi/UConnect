import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { Logger } from '../core/logger';
import { PlatformInfo } from '../platform/paths';
import { whichOnPath } from '../tools/portable';

const log = new Logger('uclangd.source');

/** Upstream pin matching UE 5.9's clang generation. Switch to the UClangd
 *  fork repo/tag once it exists on GitHub. */
export const UCLANGD_REPO = 'llvm/llvm-project';
export const UCLANGD_REF = 'llvmorg-20.1.8';

/** Sparse-checkout dirs required for a clangd build (mirrors our local clone). */
const SPARSE_DIRS = ['clang', 'clang-tools-extra', 'cmake', 'llvm', 'utils', 'third-party'];

export type ProgressFn = (msg: string) => void;

function run(cmd: string, args: string[], opts: { cwd?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: opts.cwd, timeout: 30 * 60 * 1000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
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
async function fetchTarball(repo: string, ref: string, destDir: string, onProgress?: ProgressFn): Promise<void> {
  const url = `https://codeload.github.com/${repo}/tar.gz/refs/tags/${ref}`;
  onProgress?.(`Downloading ${repo}@${ref} (full tree, ~400 MB)…`);
  const { downloadToFile } = await import('../tools/portable');
  const staging = `${destDir}.dl`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const archive = path.join(staging, 'src.tar.gz');
  await downloadToFile(url, archive, onProgress);
  onProgress?.('Extracting source…');
  await run('tar', ['-xzf', archive, '-C', staging]);
  fs.rmSync(archive, { force: true });
  const inner = fs.readdirSync(staging).find((d) => d !== 'src.tar.gz' && fs.statSync(path.join(staging, d)).isDirectory());
  if (!inner) throw new Error('tarball extraction produced no source directory');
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
        `https://github.com/${repo}.git`, staging]);
      const gitIn = (args: string[]) => run(git!, args, { cwd: staging });
      await gitIn(['sparse-checkout', 'init', '--cone']);
      await gitIn(['sparse-checkout', 'set', ...SPARSE_DIRS]);
      await gitIn(['checkout']);
      fs.rmSync(destDir, { recursive: true, force: true });
      fs.renameSync(staging, destDir);
      return { path: destDir, method: 'git' };
    }

    await fetchTarball(repo, ref, staging, onProgress);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.renameSync(staging, destDir);
    return { path: destDir, method: 'tarball' };
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}
