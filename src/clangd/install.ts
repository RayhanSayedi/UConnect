import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { spawn } from 'child_process';
import { getPlatform } from '../platform/paths';
import { Logger } from '../core/logger';

const log = new Logger('clangd.install');

export class ManagedClangdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManagedClangdError';
  }
}

interface GithubRelease {
  tag_name: string;
  assets: Array<{ name: string; browser_download_url: string }>;
}

export interface DownloadProgress {
  received: number;
  total: number | null;
}

function httpsGet(url: string, dest?: string, onProgress?: (p: DownloadProgress) => void): Promise<Buffer | void> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'uconnect' } }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        res.resume();
        const loc = res.headers.location;
        if (!loc) return reject(new ManagedClangdError('Redirect without location'));
        return resolve(httpsGet(loc, dest, onProgress));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new ManagedClangdError(`HTTP ${res.statusCode} for ${url}`));
      }
      const totalHeader = res.headers['content-length'];
      const total = totalHeader ? parseInt(totalHeader, 10) : null;
      let received = 0;
      res.on('data', (chunk: Buffer) => {
        received += chunk.length;
        onProgress?.({ received, total });
      });
      if (dest) {
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on('finish', () => { out.close(); resolve(); });
        out.on('error', reject);
      } else {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      }
    });
    req.on('error', reject);
    req.setTimeout(300000, () => req.destroy(new ManagedClangdError('Request timed out')));
  });
}

/** Resolve the download URL for the latest (or pinned) clangd Linux binary. */
export async function resolveClangdDownload(version?: string): Promise<{ url: string; tag: string }> {
  const platform = getPlatform();
  if (!platform.isLinux) {
    throw new ManagedClangdError('Managed clangd install currently supports Linux only.');
  }
  const apiUrl = version
    ? `https://api.github.com/repos/clangd/clangd/releases/tags/clangd_${version}`
    : 'https://api.github.com/repos/clangd/clangd/releases/latest';
  const body = (await httpsGet(apiUrl)) as Buffer;
  const release = JSON.parse(body.toString('utf8')) as GithubRelease;
  const asset = release.assets.find((a) =>
    /^clangd-linux-.*x86_64\.(tar\.xz|zip)$/.test(a.name)
    || /^clangd-linux-.*amd64\.(tar\.xz|zip)$/.test(a.name)
    || /^clangd-linux-.*\.zip$/.test(a.name));
  if (!asset) {
    throw new ManagedClangdError(`No Linux x86_64 asset found in release ${release.tag_name}`);
  }
  return { url: asset.browser_download_url, tag: release.tag_name };
}

/** Resolve the download URL for the clangd indexing tools (clangd-indexer). */
export async function resolveClangdIndexerDownload(version?: string): Promise<{ url: string; tag: string }> {
  const platform = getPlatform();
  if (!platform.isLinux) {
    throw new ManagedClangdError('Managed clangd-indexer install currently supports Linux only.');
  }
  const apiUrl = version
    ? `https://api.github.com/repos/clangd/clangd/releases/tags/clangd_${version}`
    : 'https://api.github.com/repos/clangd/clangd/releases/latest';
  const body = (await httpsGet(apiUrl)) as Buffer;
  const release = JSON.parse(body.toString('utf8')) as GithubRelease;
  const asset = release.assets.find((a) => /^clangd_indexing_tools-linux-.*\.zip$/.test(a.name));
  if (!asset) {
    throw new ManagedClangdError(`No Linux indexing-tools asset found in release ${release.tag_name}`);
  }
  return { url: asset.browser_download_url, tag: release.tag_name };
}

/**
 * Download and install a managed clangd binary at targetBinaryPath
 * (e.g. <globalStorage>/clangd). Uses the system `tar` for extraction —
 * no new runtime dependencies.
 */
export async function installManagedClangd(
  targetBinaryPath: string,
  version?: string,
  onProgress?: (p: DownloadProgress) => void,
): Promise<{ path: string; version: string }> {
  const storageDir = path.dirname(targetBinaryPath);
  fs.mkdirSync(storageDir, { recursive: true });
  const { url, tag } = await resolveClangdDownload(version);
  log.info(`Downloading clangd ${tag} from ${url}`);

  const tmpDir = fs.mkdtempSync(path.join(storageDir, '.clangd-download-'));
  const isZip = /\.zip$/i.test(url);
  const archive = path.join(tmpDir, isZip ? 'clangd.zip' : 'clangd.tar.xz');
  try {
    await httpsGet(url, archive, onProgress);
    const archiveSize = fs.statSync(archive).size;
    log.info(`Downloaded ${(archiveSize / 1024 / 1024).toFixed(1)} MB`);
    // Extract only the clangd binary. unzip exits non-zero (e.g. 11) when any
    // pattern doesn't match even if others extracted fine — success is
    // determined by finding the binary below, not the exit code.
    const extractResult = await new Promise<{ code: number | null; err: string }>((resolve) => {
      const proc = isZip
        ? spawn('unzip', ['-o', archive, '*/bin/clangd', 'bin/clangd', '-d', tmpDir], { stdio: 'pipe' })
        : spawn('tar', ['-xJf', archive, '--wildcards', '*/bin/clangd', '-C', tmpDir], { stdio: 'pipe' });
      let err = '';
      proc.stderr?.on('data', (d) => { err += d.toString(); });
      proc.on('error', (e) => resolve({ code: null, err: e.message }));
      proc.on('close', (code) => resolve({ code, err }));
    });
    if (extractResult.code === null) {
      throw new ManagedClangdError(`extractor failed to start: ${extractResult.err}`);
    }
    if (extractResult.err.trim()) log.debug(`extractor stderr: ${extractResult.err.slice(0, 300)}`);

    // Locate extracted binary (tar preserves the archive's internal path).
    const found = findFile(tmpDir, 'clangd');
    if (!found) {
      throw new ManagedClangdError(`clangd binary not found inside archive (extractor exit ${extractResult.code}: ${extractResult.err.slice(0, 300)})`);
    }

    fs.copyFileSync(found, targetBinaryPath);
    fs.chmodSync(targetBinaryPath, 0o755);
    log.info(`Installed managed clangd to ${targetBinaryPath}`);
    return { path: targetBinaryPath, version: tag };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Download and install clangd-indexer into targetDir, preserving the
 * bin/+lib/ layout the binary needs to locate its resource dir.
 * Result binary: <targetDir>/bin/clangd-indexer.
 */
export async function installManagedClangdIndexer(
  targetDir: string,
  version?: string,
  onProgress?: (p: DownloadProgress) => void,
): Promise<{ path: string; version: string }> {
  const { url, tag } = await resolveClangdIndexerDownload(version);
  log.info(`Downloading clangd-indexer ${tag} from ${url}`);

  const tmpDir = fs.mkdtempSync(path.join(targetDir, '.indexer-download-'));
  const archive = path.join(tmpDir, 'indexer.zip');
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    await httpsGet(url, archive, onProgress);
    const archiveSize = fs.statSync(archive).size;
    log.info(`Downloaded ${(archiveSize / 1024 / 1024).toFixed(1)} MB`);

    const extract = await new Promise<{ code: number | null; err: string }>((resolve) => {
      const proc = spawn('unzip', ['-o', archive, '-d', tmpDir], { stdio: 'pipe' });
      let err = '';
      proc.stderr?.on('data', (d) => { err += d.toString(); });
      proc.on('error', (e) => resolve({ code: null, err: e.message }));
      proc.on('close', (code) => resolve({ code, err }));
    });
    if (extract.code === null) {
      throw new ManagedClangdError(`unzip failed to start: ${extract.err}`);
    }

    // Archive contains a single clangd_<ver>/ tree — move bin/+lib/ up.
    const inner = fs.readdirSync(tmpDir, { withFileTypes: true })
      .find((e) => e.isDirectory() && /^clangd_/.test(e.name));
    if (!inner) {
      throw new ManagedClangdError(`clangd_<version> directory not found in indexing-tools archive`);
    }
    const innerDir = path.join(tmpDir, inner.name);
    for (const part of ['bin', 'lib']) {
      const src = path.join(innerDir, part);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(targetDir, part), { recursive: true });
      }
    }

    const binary = path.join(targetDir, 'bin', 'clangd-indexer');
    if (!fs.existsSync(binary)) {
      throw new ManagedClangdError('clangd-indexer binary not found inside indexing-tools archive');
    }
    fs.chmodSync(binary, 0o755);
    log.info(`Installed clangd-indexer to ${binary}`);
    return { path: binary, version: tag };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function findFile(root: string, name: string): string | null {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.name === name) return full;
    }
  }
  return null;
}
