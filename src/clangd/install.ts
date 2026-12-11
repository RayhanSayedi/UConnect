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

function httpsGet(url: string, dest?: string): Promise<Buffer | void> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'uconnect' } }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        res.resume();
        const loc = res.headers.location;
        if (!loc) return reject(new ManagedClangdError('Redirect without location'));
        return resolve(httpsGet(loc, dest));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new ManagedClangdError(`HTTP ${res.statusCode} for ${url}`));
      }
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
    req.setTimeout(120000, () => req.destroy(new ManagedClangdError('Request timed out')));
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

/**
 * Download and install a managed clangd binary at targetBinaryPath
 * (e.g. <globalStorage>/clangd). Uses the system `tar` for extraction —
 * no new runtime dependencies.
 */
export async function installManagedClangd(targetBinaryPath: string, version?: string): Promise<{ path: string; version: string }> {
  const storageDir = path.dirname(targetBinaryPath);
  fs.mkdirSync(storageDir, { recursive: true });
  const { url, tag } = await resolveClangdDownload(version);
  log.info(`Downloading clangd ${tag} from ${url}`);

  const tmpDir = fs.mkdtempSync(path.join(storageDir, '.clangd-download-'));
  const isZip = /\.zip$/i.test(url);
  const archive = path.join(tmpDir, isZip ? 'clangd.zip' : 'clangd.tar.xz');
  try {
    await httpsGet(url, archive);
    // Extract only the clangd binary.
    await new Promise<void>((resolve, reject) => {
      const proc = isZip
        ? spawn('unzip', ['-o', archive, '*/bin/clangd', 'bin/clangd', '-d', tmpDir], { stdio: 'pipe' })
        : spawn('tar', ['-xJf', archive, '--wildcards', '*/bin/clangd', '-C', tmpDir], { stdio: 'pipe' });
      let err = '';
      proc.stderr?.on('data', (d) => { err += d.toString(); });
      proc.on('error', reject);
      proc.on('close', (code) => (code === 0 ? resolve() : reject(new ManagedClangdError(`extractor exited ${code}: ${err.slice(0, 500)}`))));
    });

    // Locate extracted binary (tar preserves the archive's internal path).
    const found = findFile(tmpDir, 'clangd');
    if (!found) throw new ManagedClangdError('clangd binary not found inside archive');

    fs.copyFileSync(found, targetBinaryPath);
    fs.chmodSync(targetBinaryPath, 0o755);
    log.info(`Installed managed clangd to ${targetBinaryPath}`);
    return { path: targetBinaryPath, version: tag };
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
