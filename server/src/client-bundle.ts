import { createHash } from 'node:crypto';
import type { Express } from 'express';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CLIENT_BUNDLE_FILES = ['insert.js', 'content.js'] as const;
export type ClientBundleFileName = (typeof CLIENT_BUNDLE_FILES)[number];

export interface ClientBundleFileEntry {
  url: string;
  sha256: string;
  size: number;
}

export interface ClientBundleManifest {
  version: string;
  files: Record<ClientBundleFileName, ClientBundleFileEntry>;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** 读取扩展构建产物目录并生成桌面端热更新清单；缺少必需文件时返回 null */
export function buildClientManifest(bundleDir: string): {
  manifest: ClientBundleManifest;
  buffers: Record<ClientBundleFileName, Buffer>;
} | null {
  const manifestPath = join(bundleDir, 'manifest.json');
  if (!existsSync(manifestPath)) return null;

  let version = '0.0.0';
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      version = parsed.version.trim();
    }
  } catch {
    return null;
  }

  const buffers = {} as Record<ClientBundleFileName, Buffer>;
  const files = {} as Record<ClientBundleFileName, ClientBundleFileEntry>;
  for (const name of CLIENT_BUNDLE_FILES) {
    const filePath = join(bundleDir, name);
    if (!existsSync(filePath)) return null;
    const buf = readFileSync(filePath);
    buffers[name] = buf;
    files[name] = {
      url: `/client/${name}`,
      sha256: sha256Hex(buf),
      size: buf.byteLength,
    };
  }

  return { manifest: { version, files }, buffers };
}

/** 挂载桌面薄壳热更新接口：/client/manifest.json 与白名单脚本文件 */
export function mountClientBundleRoutes(express: Express, bundleDir: string): boolean {
  const loaded = buildClientManifest(bundleDir);
  if (!loaded) return false;

  const { manifest, buffers } = loaded;
  const manifestJson = JSON.stringify(manifest);
  const manifestEtag = `"${sha256Hex(Buffer.from(manifestJson, 'utf8'))}"`;

  express.get('/client/manifest.json', (req, res) => {
    res.setHeader('cache-control', 'no-cache');
    res.setHeader('etag', manifestEtag);
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.headers['if-none-match'] === manifestEtag) {
      res.status(304).end();
      return;
    }
    res.type('application/json; charset=utf-8').send(manifestJson);
  });

  express.get('/client/:file', (req, res) => {
    const file = req.params.file as ClientBundleFileName;
    if (!CLIENT_BUNDLE_FILES.includes(file)) {
      res.status(404).json({ message: 'Not Found' });
      return;
    }
    const entry = manifest.files[file];
    const etag = `"${entry.sha256}"`;
    res.setHeader('cache-control', 'no-cache');
    res.setHeader('etag', etag);
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    res.type('application/javascript; charset=utf-8').send(buffers[file]);
  });

  return true;
}
