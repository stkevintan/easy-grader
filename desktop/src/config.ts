export const PROD_SERVER_URL = 'https://grader.flyfly.top';
export const DEFAULT_HOME_URL = 'https://ls.xiaoxianai.cn/';
/** 独立于页面 MAIN world 的隔离世界 ID：仅注入 content.js 与 __easyGraderDesktop 桥接 */
export const CONTENT_WORLD_ID = 1000;

export const QUICK_SITES: ReadonlyArray<{ label: string; url: string }> = [
  { label: '小仙 AI 阅卷', url: 'https://ls.xiaoxianai.cn/' },
  { label: 'Easy Grader 控制台', url: `${PROD_SERVER_URL}/console/` },
];

/**
 * 解析并锁定服务端 origin：
 * - 生产环境只允许 https://，且默认固定为 PROD_SERVER_URL
 * - 仅在显式开发模式（allowInsecureDev=true）下允许本机 http://127.0.0.1 或 http://localhost
 */
export function resolveServerOrigin(rawUrl?: string, allowInsecureDev = false): string {
  const candidate = (rawUrl || PROD_SERVER_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`服务端地址不合法：${candidate}`);
  }
  if (parsed.protocol === 'https:') {
    return parsed.origin;
  }
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1');
  if (allowInsecureDev && isLocalHttp) {
    return parsed.origin;
  }
  throw new Error(`桌面端仅允许连接 HTTPS 服务端：${candidate}`);
}

/** 校验用户输入的导航 URL，仅允许 http(s) */
export function normalizeNavigationUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}
