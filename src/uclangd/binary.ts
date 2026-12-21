import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { execFileSync } from 'child_process';
import { Logger } from '../core/logger';
import { PlatformInfo } from '../platform/paths';
import { downloadToFile, extract, DownloadProgress } from '../tools/portable';

const log = new Logger('uclangd.binary');

/**
 * Prebuilt UClangd binaries from GitHub releases. The UClangd CI publishes a
 * rolling 'uclangd-latest' release with one archive per platform containing
 * bin/clangd + bin/clangd-indexer + lib/clang resource headers.
 */
const UCLANGD_REPO = 'RayhanSayedi/UClangd';
const UCLANGD_RELEASE_TAG = 'uclangd-latest';

interface GithubRelease {
  tag_name: string;
  assets: Array<{ name: string; browser_download_url: string }>;
}

export interface UclangdDownloadResult {
  clangdPath: string;
  indexerPath: string | null;
  tag: string;
  assetName: string;
}

/** Asset-name suffix — must match UCLANGD_VER in the UClangd CI workflow. */
const UCLANGD_ASSET_VER = 'ue-5.9';

/** Release manifest published alongside the assets by the UClangd CI. */
const MANIFEST_URL = 'https://github.com/RayhanSayedi/UClangd/releases/download/uclangd-latest/latest.json';

export interface UclangdManifest {
  tag?: string;
  commit?: string;
  published_at?: string;
  assets?: string[];
}

export interface InstallStamp {
  method: 'prebuilt' | 'archive' | 'source';
  commit?: string | null;
  publishedAt?: string | null;
  at: string;
}

export interface UclangdUpdateInfo {
  available: boolean;
  remoteCommit?: string;
  remoteAt?: string;
  localCommit?: string | null;
}

/** Fetch latest.json — null while the release predates the manifest. */
export async function fetchUclangdManifest(): Promise<UclangdManifest | null> {
  try {
    return (await httpsJson(MANIFEST_URL)) as UclangdManifest;
  } catch {
    return null;
  }
}

export function installStampPath(installDir: string): string {
  return path.join(installDir, '.uconnect-install.json');
}

export function writeInstallStamp(installDir: string, stamp: InstallStamp): void {
  try {
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(installStampPath(installDir), JSON.stringify(stamp, null, 2));
  } catch { /* stamp is best-effort */ }
}

function readInstallStamp(installDir: string): InstallStamp | null {
  try {
    return JSON.parse(fs.readFileSync(installStampPath(installDir), 'utf8')) as InstallStamp;
  } catch {
    return null;
  }
}

/**
 * Compare the installed prebuilt against the release manifest. Only
 * prebuilt installs are tracked — archive/source installs manage their
 * own versions. A prebuilt with no stamp (installed before stamping
 * existed) is treated as outdated once, then stamped on next download.
 */
export async function checkUclangdUpdate(installDir: string): Promise<UclangdUpdateInfo | null> {
  const manifest = await fetchUclangdManifest();
  if (!manifest?.commit) return null;
  const stamp = readInstallStamp(installDir);
  const hasPrebuilt = fs.existsSync(path.join(installDir, 'bin', `clangd`))
    || fs.existsSync(path.join(installDir, 'bin', `clangd.exe`));
  const method = stamp?.method ?? (hasPrebuilt ? 'prebuilt' : null);
  if (method !== 'prebuilt') return { available: false };
  return {
    available: stamp?.commit ? stamp.commit !== manifest.commit : true,
    remoteCommit: manifest.commit,
    remoteAt: manifest.published_at,
    localCommit: stamp?.commit ?? null,
  };
}

/** Prebuilt Linux binaries are built on ubuntu-24.04 → require glibc >= 2.39. */
const LINUX_MIN_GLIBC = { major: 2, minor: 39 };

function linuxGlibcTooOld(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const out = execFileSync('ldd', ['--version'], { encoding: 'utf8', timeout: 5000 }).split('\n')[0] ?? '';
    const m = out.match(/(\d+)\.(\d+)/);
    if (!m) return false; // can't determine — don't block
    const major = Number(m[1]);
    const minor = Number(m[2]);
    return major < LINUX_MIN_GLIBC.major || (major === LINUX_MIN_GLIBC.major && minor < LINUX_MIN_GLIBC.minor);
  } catch {
    return false;
  }
}

/** Expected release-asset name for this platform, or null when unsupported. */
export function uclangdReleaseAssetName(info: PlatformInfo): string | null {
  const ver = `-${UCLANGD_ASSET_VER}`;
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x86_64' : null;
  if (!arch) return null;
  if (info.isWindows) return `uclangd-windows-${arch}${ver}.zip`;
  if (info.isMac) return arch === 'arm64' ? `uclangd-macos-arm64${ver}.tar.gz` : null;
  if (info.isLinux) {
    if (linuxGlibcTooOld()) return null; // prebuilt needs glibc >= 2.39 — source build instead
    return `uclangd-linux-${arch}${ver}.tar.gz`;
  }
  return null;
}

function httpsJson(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'uconnect', Accept: 'application/vnd.github+json' } }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        res.resume();
        return resolve(httpsJson(res.headers.location!));
      }
      if (res.statusCode === 404) return reject(new Error('not found'));
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

/** Resolve the release asset URL for this platform. Throws when unavailable. */
export async function resolveUclangdRelease(info: PlatformInfo): Promise<{ url: string; tag: string; assetName: string }> {
  const wanted = uclangdReleaseAssetName(info);
  if (!wanted) throw new Error(`No prebuilt UClangd for this platform (${info.platform}/${process.arch}) — use the source build instead.`);

  // Prefer the rolling tag; fall back to whatever GitHub considers latest.
  const urls = [
    `https://api.github.com/repos/${UCLANGD_REPO}/releases/tags/${UCLANGD_RELEASE_TAG}`,
    `https://api.github.com/repos/${UCLANGD_REPO}/releases/latest`,
  ];
  let lastErr: unknown = null;
  for (const api of urls) {
    try {
      const release = (await httpsJson(api)) as GithubRelease;
      const asset = release.assets.find((a) => a.name === wanted)
        ?? release.assets.find((a) => a.name.startsWith('uclangd-') && (a.name.endsWith('.zip') || a.name.endsWith('.tar.gz')) && a.name.includes(wanted.replace('uclangd-', '').replace(/\.(zip|tar\.gz)$/, '')));
      if (asset) return { url: asset.browser_download_url, tag: release.tag_name, assetName: asset.name };
      throw new Error(`release ${release.tag_name} has no asset for this platform`);
    } catch (e) {
      lastErr = e;
      if ((e as Error).message === 'not found') continue;
      // A release existed but lacked our asset — still try 'latest'.
      continue;
    }
  }
  throw new Error(`No prebuilt UClangd release found yet (${(lastErr as Error)?.message ?? 'unknown'}) — use the source build, or try again after CI publishes.`);
}

export interface InstallHooks {
  /** Awaited right before bin/+lib/ merge into installDir — use to stop a
      running clangd so overwriting its binaries doesn't hit ETXTBSY
      (Linux) or file locks (Windows). */
  onBeforeInstall?: () => void | Promise<void>;
}

/**
 * Merge an extracted payload's bin/+lib/ into installDir. Each top-level
 * dir is swapped aside before the new one moves in — a running clangd
 * locks its binary (ETXTBSY on Linux, file lock on Windows), and renaming
 * the old dir away first makes the install immune to in-use binaries.
 * The old dir is removed best-effort afterwards.
 */
async function installPayload(root: string, installDir: string, hooks?: InstallHooks): Promise<void> {
  fs.mkdirSync(installDir, { recursive: true });
  await hooks?.onBeforeInstall?.();
  for (const part of ['bin', 'lib']) {
    const src = path.join(root, part);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(installDir, part);
    let oldDir = `${dst}.uc-old`;
    try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch { /* locked leftovers */ }
    if (fs.existsSync(oldDir)) oldDir = `${oldDir}-${process.pid}`;
    const hadOld = fs.existsSync(dst);
    if (hadOld) fs.renameSync(dst, oldDir);
    try {
      try { fs.renameSync(src, dst); }
      catch { fs.cpSync(src, dst, { recursive: true }); } // cross-device fallback
    } catch (e) {
      if (hadOld) { try { fs.renameSync(oldDir, dst); } catch { /* oldDir left behind */ } }
      throw e;
    }
    if (hadOld) { try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch { /* binaries still running */ } }
  }
}

/**
 * Download + install prebuilt UClangd into installDir (bin/+lib/ layout,
 * same as the source-build installer). Returns the binary paths.
 */
export async function downloadUclangd(
  info: PlatformInfo,
  installDir: string,
  onProgress?: (msg: string) => void,
  onDlProgress?: (info: DownloadProgress) => void,
  signal?: AbortSignal,
  hooks?: InstallHooks,
): Promise<UclangdDownloadResult> {
  const { url, tag, assetName } = await resolveUclangdRelease(info);
  log.info(`Downloading UClangd ${tag} asset ${assetName}`);
  onProgress?.(`release: ${tag} — ${assetName}`);

  const staging = `${installDir}.dl-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  try {
    const archive = path.join(staging, assetName);
    onProgress?.('download: fetching archive…');
    await downloadToFile(url, archive, (pct, info) => {
      onProgress?.(`download: ${pct}`);
      if (info) onDlProgress?.(info);
    }, signal);
    onProgress?.('download: extracting…');
    const payload = path.join(staging, 'payload');
    await extract(archive, payload);

    // Archive layout: bin/clangd*, lib/clang/** — swap into installDir.
    await installPayload(payload, installDir, hooks);
    const suffix = info.exeSuffix;
    const clangdPath = path.join(installDir, 'bin', `clangd${suffix}`);
    if (!fs.existsSync(clangdPath)) throw new Error(`clangd binary missing after install (${clangdPath})`);
    const indexerPath = path.join(installDir, 'bin', `clangd-indexer${suffix}`);
    onProgress?.(`done: ${clangdPath}`);
    const manifest = await fetchUclangdManifest();
    writeInstallStamp(installDir, {
      method: 'prebuilt',
      commit: manifest?.commit ?? null,
      publishedAt: manifest?.published_at ?? null,
      at: new Date().toISOString(),
    });
    return {
      clangdPath,
      indexerPath: fs.existsSync(indexerPath) ? indexerPath : null,
      tag,
      assetName,
    };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Install a UClangd release archive the user already downloaded (.zip /
 * .tar.gz) into installDir — same bin/+lib/ merge as downloadUclangd.
 */
export async function installUclangdArchive(
  archivePath: string,
  installDir: string,
  info: PlatformInfo,
  onProgress?: (msg: string) => void,
  hooks?: InstallHooks,
): Promise<UclangdDownloadResult> {
  const staging = `${installDir}.local-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  try {
    const payload = path.join(staging, 'payload');
    onProgress?.('extract: unpacking archive…');
    await extract(archivePath, payload);

    // Tolerate archives that wrap everything in a single top-level dir.
    let root = payload;
    if (!fs.existsSync(path.join(root, 'bin'))) {
      const subs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
      const withBin = subs.find((e) => fs.existsSync(path.join(root, e.name, 'bin')));
      if (withBin) root = path.join(root, withBin.name);
    }

    await installPayload(root, installDir, hooks);
    const suffix = info.exeSuffix;
    const clangdPath = path.join(installDir, 'bin', `clangd${suffix}`);
    if (!fs.existsSync(clangdPath)) {
      throw new Error(`clangd binary missing after install (${clangdPath}) — is this a UClangd release archive?`);
    }
    const indexerPath = path.join(installDir, 'bin', `clangd-indexer${suffix}`);
    onProgress?.(`done: ${clangdPath}`);
    writeInstallStamp(installDir, { method: 'archive', at: new Date().toISOString() });
    return {
      clangdPath,
      indexerPath: fs.existsSync(indexerPath) ? indexerPath : null,
      tag: 'local-archive',
      assetName: path.basename(archivePath),
    };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
