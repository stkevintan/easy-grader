/** 仅用于让 tsc 检查复用的 extension/src/shared/protocol.ts，桌面端运行时不会触发扩展分支 */
declare const __SERVER_URL__: string;
declare const chrome: {
  runtime: {
    sendMessage(req: unknown): Promise<unknown>;
  };
};
