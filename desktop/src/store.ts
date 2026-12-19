import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ClientFlags, PublicUser, Settings } from '../../extension/src/shared/protocol';

export interface DesktopStoreData {
  token?: string;
  user?: PublicUser;
  settings?: Partial<Settings>;
  sites?: string[];
  flags?: { value: ClientFlags; at: number; userId: number };
  lastUrl?: string;
}

/** 轻量 JSON 本地存储（原子写入 + 0600 权限保护登录 token） */
export class JsonStore {
  private cache: DesktopStoreData | null = null;

  constructor(private readonly filePath: string) {}

  get(): DesktopStoreData {
    if (this.cache) return { ...this.cache };
    if (!existsSync(this.filePath)) {
      this.cache = {};
      return {};
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      this.cache = parsed && typeof parsed === 'object' ? (parsed as DesktopStoreData) : {};
    } catch {
      this.cache = {};
    }
    return { ...this.cache };
  }

  set(patch: Partial<DesktopStoreData>): void {
    const next = { ...this.get(), ...patch };
    this.persist(next);
  }

  remove(keys: (keyof DesktopStoreData)[]): void {
    const next = { ...this.get() };
    for (const k of keys) delete next[k];
    this.persist(next);
  }

  private persist(data: DesktopStoreData): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.filePath);
    this.cache = data;
  }
}
