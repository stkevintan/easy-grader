# Easy Grader Desktop（薄壳客户端 + 远端热更新）

面向教师的独立桌面客户端（基于 Electron）：内置浏览器直接打开阅卷平台，启动时自动从 `https://grader.flyfly.top/client/manifest.json` 拉取并通过 `sha256` 校验最新前端阅卷脚本（`insert.js`、`content.js`），**无需通过 Chrome/Edge 商店审核即可热更新阅卷面板与平台适配逻辑**。

## 安全设计

- **锁定远端源**：生产环境只允许从 `https://grader.flyfly.top/client/` 下载白名单脚本（`insert.js` / `content.js`），拒绝任何跨源或非 HTTPS 地址。
- **完整性校验与自动回退**：所有热更新脚本强制校验 `sha256` 后原子写入本地缓存；离线或校验失败时自动回退至上一可用缓存版本。
- **最小 IPC 暴露**：阅卷页启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，仅通过 `contextBridge` 暴露受白名单限制的 `__easyGraderDesktop` 桥接，且主进程校验 IPC 来源 frame。

## 本地开发

```bash
cd desktop
pnpm install
pnpm test        # 运行热更新与后台协议单元测试
pnpm start       # 启动 Electron 客户端（连接线上服务端）

# 连接本地服务端调试：
NODE_ENV=development EG_SERVER_URL=http://127.0.0.1:3000 pnpm start
```

## 打包安装包

```bash
pnpm pack:win    # 构建 Windows 安装包（NSIS + portable）
pnpm pack:mac    # 构建 macOS 安装包（DMG）
```

也可直接在 GitHub Actions 中手动触发 **Desktop Client** 工作流，自动产出 Windows 与 macOS 安装包附件。
