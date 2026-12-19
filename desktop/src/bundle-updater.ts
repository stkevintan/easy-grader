import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveServerOrigin } from './config';

export const BUNDLE_FILES = ['insert.js', 'content.js'] as const;
export type BundleFileName = (typeof BUNDLE_FILES)[number];

const MAX_SCRIPT_BYTES = 4 * 1024 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;

export interface RemoteFileEntry {
  url: string;
  sha256: string;
  size?: number;
}

export interface RemoteManifest {
  version: string;
  files: Record<BundleFileName, RemoteFileEntry>;
}

export interface LoadedBundle {
  version: string;
  bundleKey: string;
  insertCode: string;
  contentCode: string;
  source: 'remote' | 'cache';
}

export interface UpdateResult {
  bundle: LoadedBundle | null;
  updated: boolean;
  error?: string;
}

interface ActivePointer {
  version: string;
  bundleKey: string;
  hashes: Record<BundleFileName, string>;
  updatedAt: string;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function readScriptBytesWithLimit(res: Response, name: string, maxBytes: number): Promise<Buffer> {
  const cl = Number(res.headers.get('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error(`${name} 文件大小超过上限（${cl} 字节）`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
      throw new Error(`${name} 文件大小异常（${buf.byteLength} 字节）`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${name} 文件大小超过上限（>${maxBytes} 字节）`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) {
    throw new Error(`${name} 文件为空`);
  }
  return Buffer.concat(chunks, total);
}

function computeBundleKey(version: string, hashes: Record<BundleFileName, string>): string {
  const safeVer = version.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32) || 'unknown';
  const combined = sha256Hex(`${hashes['insert.js']}:${hashes['content.js']}`).slice(0, 12);
  return `${safeVer}-${combined}`;
}

/** 严格校验远端 manifest 结构、文件名白名单与同源 URL，杜绝跨源脚本注入 */
export function parseAndValidateManifest(raw: unknown, serverOrigin: string): RemoteManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('远端热更新清单格式无效');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.version !== 'string' || !obj.version.trim()) {
    throw new Error('热更新清单缺少 version');
  }
  if (!obj.files || typeof obj.files !== 'object' || Array.isArray(obj.files)) {
    throw new Error('热更新清单缺少 files');
  }
  const rawFiles = obj.files as Record<string, unknown>;
  const files = {} as Record<BundleFileName, RemoteFileEntry>;

  for (const name of BUNDLE_FILES) {
    const entry = rawFiles[name];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`热更新清单缺少必需文件：${name}`);
    }
    const e = entry as Record<string, unknown>;
    if (typeof e.url !== 'string' || !e.url.trim()) {
      throw new Error(`热更新清单 ${name} 缺少 url`);
    }
    if (typeof e.sha256 !== 'string' || !SHA256_RE.test(e.sha256.toLowerCase())) {
      throw new Error(`热更新清单 ${name} 的 sha256 格式无效`);
    }
    const resolved = new URL(e.url, serverOrigin);
    if (resolved.origin !== serverOrigin) {
      throw new Error(`拒绝加载非同源热更新脚本：${resolved.origin}`);
    }
    if (!resolved.pathname.startsWith('/client/')) {
      throw new Error(`热更新脚本路径不在 /client/ 目录下：${resolved.pathname}`);
    }
    files[name] = {
      url: resolved.toString(),
      sha256: e.sha256.toLowerCase(),
      ...(typeof e.size === 'number' ? { size: e.size } : {}),
    };
  }

  return { version: obj.version.trim(), files };
}

export class BundleUpdater {
  private readonly serverOrigin: string;
  private readonly baseDir: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: {
    serverUrl?: string;
    allowInsecureDev?: boolean;
    cacheDir: string;
    fetchImpl?: typeof fetch;
  }) {
    this.serverOrigin = resolveServerOrigin(opts.serverUrl, opts.allowInsecureDev);
    this.baseDir = opts.cacheDir;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get origin(): string {
    return this.serverOrigin;
  }

  private activePath(): string {
    return join(this.baseDir, 'active.json');
  }

  private bundleDir(bundleKey: string): string {
    return join(this.baseDir, 'bundles', bundleKey);
  }

  private hasValidBundleFiles(dir: string, hashes: Record<BundleFileName, string>): boolean {
    try {
      for (const name of BUNDLE_FILES) {
        const filePath = join(dir, name);
        if (!existsSync(filePath)) return false;
        if (sha256Hex(readFileSync(filePath)) !== hashes[name]) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** 读取当前已激活且通过完整性校验的本地缓存 bundle */
  loadCached(): LoadedBundle | null {
    const activeFile = this.activePath();
    if (!existsSync(activeFile)) return null;
    try {
      const pointer = JSON.parse(readFileSync(activeFile, 'utf8')) as ActivePointer;
      if (!pointer?.bundleKey || !pointer?.version || !pointer?.hashes) return null;
      const dir = this.bundleDir(pointer.bundleKey);
      const insertBuf = readFileSync(join(dir, 'insert.js'));
      const contentBuf = readFileSync(join(dir, 'content.js'));
      if (
        sha256Hex(insertBuf) !== pointer.hashes['insert.js'] ||
        sha256Hex(contentBuf) !== pointer.hashes['content.js']
      ) {
        return null;
      }
      return {
        version: pointer.version,
        bundleKey: pointer.bundleKey,
        insertCode: insertBuf.toString('utf8'),
        contentCode: contentBuf.toString('utf8'),
        source: 'cache',
      };
    } catch {
      return null;
    }
  }

  /** 检查并拉取远端热更新；任何失败均保留并回退本地缓存 */
  async checkAndUpdate(timeoutMs = 15_000): Promise<UpdateResult> {
    const cached = this.loadCached();
    try {
      const manifestRes = await this.fetchImpl(`${this.serverOrigin}/client/manifest.json`, {
        headers: { 'cache-control': 'no-cache' },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!manifestRes.ok) {
        throw new Error(`拉取热更新清单失败（HTTP ${manifestRes.status}）`);
      }
      const rawManifest = await manifestRes.json();
      const manifest = parseAndValidateManifest(rawManifest, this.serverOrigin);

      const hashes: Record<BundleFileName, string> = {
        'insert.js': manifest.files['insert.js'].sha256,
        'content.js': manifest.files['content.js'].sha256,
      };
      const bundleKey = computeBundleKey(manifest.version, hashes);

      // 本地已有同版本同哈希缓存，直接复用，不重复下载
      if (cached && cached.bundleKey === bundleKey) {
        return { bundle: cached, updated: false };
      }

      const downloaded = {} as Record<BundleFileName, Buffer>;
      for (const name of BUNDLE_FILES) {
        const entry = manifest.files[name];
        const res = await this.fetchImpl(entry.url, {
          headers: { 'cache-control': 'no-cache' },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          throw new Error(`下载 ${name} 失败（HTTP ${res.status}）`);
        }
        const buf = await readScriptBytesWithLimit(res, name, MAX_SCRIPT_BYTES);
        const actualHash = sha256Hex(buf);
        if (actualHash !== entry.sha256) {
          throw new Error(`${name} sha256 校验失败，已拒绝加载`);
        }
        downloaded[name] = buf;
      }

      // 原子写入目标版本目录并切换 active.json（若已有目录但内容损坏，自动删除后重写修复）
      mkdirSync(join(this.baseDir, 'bundles'), { recursive: true });
      const targetDir = this.bundleDir(bundleKey);
      if (!this.hasValidBundleFiles(targetDir, hashes)) {
        const tmpDir = join(this.baseDir, 'bundles', `.tmp-${bundleKey}-${randomUUID()}`);
        mkdirSync(tmpDir, { recursive: true });
        try {
          writeFileSync(join(tmpDir, 'insert.js'), downloaded['insert.js']);
          writeFileSync(join(tmpDir, 'content.js'), downloaded['content.js']);
          if (existsSync(targetDir)) {
            rmSync(targetDir, { recursive: true, force: true });
          }
          renameSync(tmpDir, targetDir);
        } catch (err) {
          rmSync(tmpDir, { recursive: true, force: true });
          throw err;
        }
      }

      const pointer: ActivePointer = {
        version: manifest.version,
        bundleKey,
        hashes,
        updatedAt: new Date().toISOString(),
      };
      const tmpPointer = `${this.activePath()}.tmp-${Date.now()}`;
      writeFileSync(tmpPointer, JSON.stringify(pointer, null, 2) + '\n', 'utf8');
      renameSync(tmpPointer, this.activePath());

      return {
        bundle: {
          version: manifest.version,
          bundleKey,
          insertCode: downloaded['insert.js'].toString('utf8'),
          contentCode: downloaded['content.js'].toString('utf8'),
          source: 'remote',
        },
        updated: true,
      };
    } catch (err) {
      return {
        bundle: cached,
        updated: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
