import type {
  BgRequest,
  BgResponse,
  ClientFlags,
  FlagsResult,
  PublicUser,
  Settings,
} from '../../extension/src/shared/protocol';
import { DEFAULT_SETTINGS, SAFE_FLAGS, safeConsolePath } from '../../extension/src/shared/protocol';
import { validateAdapterConfig } from '../../extension/src/shared/adapter-config';
import { resolveImageMime } from '../../extension/src/shared/image-mime';
import type { JsonStore } from './store';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const FLAGS_TTL_MS = 5 * 60 * 1000;

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function qs(p: Record<string, string | undefined>): string {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) {
    if (v !== undefined && v !== '') s.set(k, v);
  }
  return s.toString();
}

export interface DesktopBgDeps {
  serverOrigin: string;
  getClientVersion: () => string;
  store: JsonStore;
  fetchImpl?: typeof fetch;
  /** 可选：用于 image.fetch（主进程传入 gradingSession.fetch 以复用阅卷会话 Cookie） */
  imageFetchImpl?: typeof fetch;
  capturePage: () => Promise<string>;
  getPageUrl: () => string | undefined;
  openExternalUrl: (url: string) => Promise<void> | void;
}

/** 流式读取响应体，超过上限立即取消，避免大响应撑爆主进程内存 */
async function readBytesWithLimit(res: Response, maxBytes: number): Promise<Buffer> {
  const cl = Number(res.headers.get('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error('图片超过 8MB 限制');
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error('图片超过 8MB 限制');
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
        throw new Error('图片超过 8MB 限制');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * 桌面端后台命令处理器：与 extension/src/background.ts 协议 100% 对齐，
 * 让远端热加载的 content.js 无需感知自己运行在扩展还是 Electron 中。
 */
export class DesktopBgHandler {
  private readonly fetchImpl: typeof fetch;
  private readonly imageFetchImpl: typeof fetch;
  private flagsInflight: Promise<FlagsResult> | null = null;

  constructor(private readonly deps: DesktopBgDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.imageFetchImpl = deps.imageFetchImpl ?? this.fetchImpl;
  }

  private getSettings(): Settings {
    const s = this.deps.store.get().settings ?? {};
    return { ...DEFAULT_SETTINGS, ...s, serverUrl: this.deps.serverOrigin };
  }

  private async api<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 15_000,
    asToken?: string,
  ): Promise<T> {
    const token = asToken ?? this.deps.store.get().token;
    let res: Response;
    try {
      res = await this.fetchImpl(this.deps.serverOrigin + path, {
        method,
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'x-eg-version': this.deps.getClientVersion(),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timeout = (e as Error).name === 'TimeoutError';
      throw new ApiError(
        timeout ? '请求服务端超时' : `无法连接服务端 ${this.deps.serverOrigin}，请检查网络`,
        0,
      );
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && this.deps.store.get().token === token) {
        this.deps.store.remove(['token', 'user', 'flags']);
      }
      const msg = Array.isArray(data?.message) ? data.message.join('；') : data?.message;
      throw new ApiError(msg || `服务端错误（HTTP ${res.status}）`, res.status);
    }
    return data as T;
  }

  private async getFlags(refresh: boolean): Promise<FlagsResult> {
    const ver = this.deps.getClientVersion();
    if (!refresh) {
      const { flags: cached, user, token } = this.deps.store.get();
      if (!token) return { flags: SAFE_FLAGS, stale: true, version: ver };
      if (cached && user && cached.userId === user.id && Date.now() - cached.at < FLAGS_TTL_MS) {
        return { flags: cached.value, stale: false, version: ver };
      }
    }
    if (this.flagsInflight) return this.flagsInflight;
    const p = this.fetchFlags().finally(() => {
      if (this.flagsInflight === p) this.flagsInflight = null;
    });
    this.flagsInflight = p;
    return p;
  }

  private async fetchFlags(): Promise<FlagsResult> {
    const ver = this.deps.getClientVersion();
    const { flags: cached, user, token } = this.deps.store.get();
    if (!token) return { flags: SAFE_FLAGS, stale: true, version: ver };
    const mine = cached && user && cached.userId === user.id ? cached : undefined;
    const sameSession = () => this.deps.store.get().token === token;
    try {
      const r = await this.api<{ flags: Partial<ClientFlags> }>('GET', '/api/flags', undefined, 15_000, token);
      if (!sameSession()) return { flags: SAFE_FLAGS, stale: true, version: ver };
      const value: ClientFlags = { ...SAFE_FLAGS, ...r.flags };
      if (user) this.deps.store.set({ flags: { value, at: Date.now(), userId: user.id } });
      return { flags: value, stale: false, version: ver };
    } catch {
      if (!sameSession()) return { flags: SAFE_FLAGS, stale: true, version: ver };
      return { flags: mine?.value ?? SAFE_FLAGS, stale: true, version: ver };
    }
  }

  private async fetchImage(url: string): Promise<string> {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('只允许拉取 http(s) 图片');
    }
    const pageUrl = this.deps.getPageUrl();
    const headers: Record<string, string> = {};
    let sameOrigin = false;
    if (pageUrl) {
      try {
        const ref = new URL(pageUrl);
        if (ref.protocol === 'http:' || ref.protocol === 'https:') {
          headers.referer = ref.origin + '/';
          sameOrigin = ref.origin === parsed.origin;
        }
      } catch {
        // 忽略非法 referer
      }
    }
    const res = await this.imageFetchImpl(url, {
      headers,
      credentials: sameOrigin ? 'include' : 'omit',
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`拉取图片失败（HTTP ${res.status}）`);
    const buf = await readBytesWithLimit(res, MAX_IMAGE_BYTES);
    if (buf.byteLength === 0) throw new Error('图片内容为空');
    const mime = resolveImageMime(res.headers.get('content-type'), new Uint8Array(buf));
    if (!mime) throw new Error('返回的不是图片格式');
    return `data:${mime};base64,${buf.toString('base64')}`;
  }

  private async openConsole(rawPath: string): Promise<Record<string, never>> {
    const path = safeConsolePath(rawPath);
    const { token } = this.deps.store.get();
    let hash = `#${path}`;
    if (token) {
      try {
        const { code } = await this.api<{ code: string }>('POST', '/api/auth/handoff');
        hash = `#/handoff?code=${encodeURIComponent(code)}&to=${encodeURIComponent(path)}`;
      } catch {
        // handoff 失败时直接打开控制台，让用户在页面上登录
      }
    }
    await this.deps.openExternalUrl(`${this.deps.serverOrigin}/console/${hash}`);
    return {};
  }

  async invoke<T = unknown>(req: BgRequest): Promise<BgResponse<T>> {
    if (!req || typeof req.cmd !== 'string') {
      return { ok: false, error: '无效命令' };
    }
    try {
      const data = await this.handle(req);
      return { ok: true, data: data as T };
    } catch (e) {
      const err = e as Partial<ApiError>;
      return {
        ok: false,
        error: err.message || String(e),
        ...(typeof err.status === 'number' ? { status: err.status } : {}),
      };
    }
  }

  private async handle(req: BgRequest): Promise<unknown> {
    switch (req.cmd) {
      case 'auth.status': {
        const { token, user } = this.deps.store.get();
        if (!token) return { user: null };
        try {
          const fresh = await this.api<PublicUser>('GET', '/api/auth/me');
          this.deps.store.set({ user: fresh });
          return { user: fresh };
        } catch (e) {
          if (e instanceof ApiError && e.status === 0) return { user: user ?? null, offline: true };
          return { user: null };
        }
      }
      case 'auth.login':
      case 'auth.register': {
        const path = req.cmd === 'auth.login' ? '/api/auth/login' : '/api/auth/register';
        const r = await this.api<{ token: string; user: PublicUser }>('POST', path, {
          username: req.username,
          password: req.password,
          ...(req.cmd === 'auth.register' ? { inviteToken: req.inviteToken } : {}),
        });
        this.deps.store.set({ token: r.token, user: r.user });
        return { user: r.user };
      }
      case 'auth.logout':
        this.deps.store.remove(['token', 'user', 'flags']);
        return {};
      case 'billing.redeem':
        return this.api('POST', '/api/billing/redeem', { code: req.code });
      case 'settings.get':
        return this.getSettings();
      case 'settings.set': {
        const cur = this.deps.store.get().settings ?? {};
        const next = { ...cur, ...req.settings };
        delete next.serverUrl;
        if (Array.isArray(next.autoEnterTasks)) {
          next.autoEnterTasks = [
            ...new Set(next.autoEnterTasks.filter((x): x is string => typeof x === 'string' && x.length > 0)),
          ].slice(-100);
        }
        if (next.taskImageOpts && typeof next.taskImageOpts === 'object') {
          next.taskImageOpts = Object.fromEntries(Object.entries(next.taskImageOpts).slice(-100));
        }
        if (Array.isArray(next.recentExamTitles)) {
          next.recentExamTitles = [
            ...new Set(
              next.recentExamTitles
                .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                .map((x) => x.trim()),
            ),
          ].slice(0, 10);
        }
        if (Array.isArray(next.recentQuestionNos)) {
          next.recentQuestionNos = [
            ...new Set(
              next.recentQuestionNos
                .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                .map((x) => x.trim()),
            ),
          ].slice(0, 10);
        }
        if (next.lastAdaptDraft !== undefined && validateAdapterConfig(next.lastAdaptDraft) !== null) {
          delete next.lastAdaptDraft;
        }
        this.deps.store.set({ settings: next });
        return this.getSettings();
      }
      case 'meta.get':
        return this.api('GET', '/api/meta');
      case 'flags.get':
        return this.getFlags(req.refresh ?? false);
      case 'adapter.resolve':
        return this.api('GET', `/api/adapters/resolve?${qs({ host: req.host, path: req.path })}`);
      case 'adapter.save':
        return this.api('POST', '/api/adapters/mine', {
          name: req.name,
          hostPattern: req.hostPattern,
          pathPattern: req.pathPattern,
          config: req.config,
        });
      case 'task.lookup':
        return this.api(
          'GET',
          `/api/tasks/lookup?${qs({ platformHost: req.platformHost, exam: req.exam, q_index: req.q_index })}`,
        );
      case 'task.list':
        return this.api('GET', '/api/tasks');
      case 'task.upsert':
        return this.api('PUT', '/api/tasks', req.task);
      case 'assist.ocr':
        return this.api('POST', '/api/assist/ocr', { image: req.image }, 90_000);
      case 'assist.detectLayout':
        return this.api('POST', '/api/assist/detect-layout', { image: req.image, candidates: req.candidates }, 90_000);
      case 'assist.optimizeRubric':
        return this.api(
          'POST',
          '/api/assist/optimize-rubric',
          {
            subject: req.subject,
            ...(req.questionType ? { questionType: req.questionType } : {}),
            ...(req.maxScore !== undefined ? { maxScore: req.maxScore } : {}),
            ...(req.title ? { title: req.title } : {}),
            ...(req.reference ? { reference: req.reference } : {}),
            rubric: req.rubric,
          },
          90_000,
        );
      case 'assist.checkContent':
        return this.api(
          'POST',
          '/api/assist/check-content',
          {
            subject: req.subject,
            ...(req.questionType ? { questionType: req.questionType } : {}),
            fieldName: req.fieldName,
            content: req.content,
          },
          45_000,
        );
      case 'judge.run':
        return this.api(
          'POST',
          '/api/judge',
          {
            taskId: req.taskId,
            image: req.image,
            force: req.force ?? false,
            ...(req.keywords ? { keywords: req.keywords } : {}),
          },
          240_000,
        );
      case 'record.confirm':
        return this.api('POST', `/api/records/${encodeURIComponent(req.gradingId)}/confirm`, {
          modifiedScore: req.modifiedScore,
          isAuto: req.isAuto,
          ...(req.correctionReason ? { correctionReason: req.correctionReason } : {}),
          ...(req.correctionNote ? { correctionNote: req.correctionNote } : {}),
          ...(req.finalPoints?.length ? { finalPoints: req.finalPoints } : {}),
        });
      case 'image.fetch':
        return this.fetchImage(req.url);
      case 'tab.capture':
        return this.deps.capturePage();
      case 'site.list':
        return this.deps.store.get().sites ?? [];
      case 'site.enable': {
        const origin = new URL(req.origin).origin;
        const sites = [...new Set([...(this.deps.store.get().sites ?? []), origin])];
        this.deps.store.set({ sites });
        return {};
      }
      case 'site.disable': {
        const origin = new URL(req.origin).origin;
        const sites = (this.deps.store.get().sites ?? []).filter((x) => x !== origin);
        this.deps.store.set({ sites });
        return {};
      }
      case 'console.open':
        return this.openConsole(req.path);
      default: {
        const never: never = req;
        throw new Error(`未知命令：${(never as { cmd?: string }).cmd}`);
      }
    }
  }
}
