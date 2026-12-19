import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { Logger } from '../core/logger';
import { PlatformInfo } from '../platform/paths';
import { whichOnPath } from '../tools/portable';

const log = new Logger('uclangd.source');

/** UClangd fork (UE-focused clangd) — tag tracks the UE 5.9 line. */
export const UCLANGD_REPO = 'RayhanSayedi/UClangd';
export const UCLANGD_REF = 'uclangd-ue-5.9';

/** Sparse-checkout dirs required for a clangd build (mirrors our local clone). */
const SPARSE_DIRS = ['clang', 'clang-tools-extra', 'cmake', 'llvm', 'utils', 'third-party'];

export type ProgressFn = (msg: string) => void;

/**
 * Run a command, streaming stderr lines to onLine (git writes progress to
 * stderr: "Receiving objects: 45%…"). stdout is captured for the result;
 * on failure the stderr tail is included in the error.
 */
function run(cmd: string, args: string[], opts: { cwd?: string; signal?: AbortSignal; onLine?: (l: string) => void } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new Error('cancelled'));
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderrTail = '';
    let pending = '';
    const feed = (chunk: Buffer, isErr: boolean) => {
      const s = chunk.toString('utf8');
      if (!isErr) { stdout += s; return; }
      stderrTail = (stderrTail + s).slice(-4000);
      // git progress uses \r — treat both as line breaks.
      pending += s;
      const parts = pending.split(/[\r\n]+/);
      pending = parts.pop() ?? '';
      for (const l of parts) {
        const t = l.trim();
        if (t && opts.onLine) opts.onLine(t);
      }
    };
    child.stdout?.on('data', (c: Buffer) => feed(c, false));
    child.stderr?.on('data', (c: Buffer) => feed(c, true));
    const onAbort = () => child.kill('SIGKILL');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    // Generous ceiling — sparse LLVM clones can run long on slow links.
    const timer = setTimeout(() => child.kill('SIGKILL'), 90 * 60 * 1000);
    child.on('error', (e) => { clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${cmd} ${args.slice(0, 3).join(' ')}… failed (exit ${code}): ${stderrTail.trim().slice(-600) || 'no output'}`));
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
  await downloadToFile(url, archive, (msg, info) => {
    if (!info) { onProgress?.(msg); return; }
    const mb = (n: number) => `${(n / 1048576).toFixed(0)} MB`;
    const parts = [`${info.pct}%`, `${mb(info.got)} / ${mb(info.total)}`];
    if (info.speedBps > 0) parts.push(`${mb(info.speedBps)}/s`);
    if (info.etaSec !== null && info.etaSec > 5) parts.push(`ETA ~${Math.round(info.etaSec / 60)}m`);
    onProgress?.(`download: ${parts.join(' · ')}`);
  }, signal);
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
      const gitLine = (l: string) => onProgress?.(`clone: ${l.slice(0, 140)}`);
      onProgress?.(`Cloning ${repo}@${ref} (sparse, partial)…`);
      await run(git!, ['clone', '--progress', '--filter=blob:none', '--no-checkout', '--branch', ref,
        `https://github.com/${repo}.git`, staging], { signal, onLine: gitLine });
      const gitIn = (args: string[]) => run(git!, args, { cwd: staging, signal, onLine: gitLine });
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
