import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateModelPool, migrateUnitsToOrgs } from '../src/migrations';

describe('管理单元 → 组织的启动迁移', () => {
  let dir: string;
  let dbPath: string;
  let db: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eg-mig-'));
    dbPath = join(dir, 'app.db');
    db = new Database(dbPath);
    // 旧库的相关表
    db.exec(`
      CREATE TABLE management_units (id INTEGER PRIMARY KEY, name TEXT, enabled INTEGER DEFAULT 1);
      CREATE TABLE unit_memberships (id INTEGER PRIMARY KEY, unitId INTEGER, userId INTEGER, role TEXT);
      CREATE TABLE invite_tokens (id INTEGER PRIMARY KEY, tokenHash TEXT, unitId INTEGER, disabled INTEGER DEFAULT 0);
      CREATE TABLE feature_flag_overrides (id INTEGER PRIMARY KEY, flagKey TEXT, scope TEXT, targetId INTEGER DEFAULT 0, value TEXT);
    `);
    db.prepare('INSERT INTO management_units (id, name) VALUES (1, ?)').run('一中');
    db.prepare('INSERT INTO unit_memberships (unitId, userId, role) VALUES (1, 1, ?)').run('owner');
    db.prepare('INSERT INTO invite_tokens (tokenHash, unitId, disabled) VALUES (?, 1, 0)').run('h');
    db.prepare("INSERT INTO feature_flag_overrides (flagKey, scope, targetId, value) VALUES ('auto_mode', 'unit', 1, 'false')").run();
    db.prepare("INSERT INTO feature_flag_overrides (flagKey, scope, targetId, value) VALUES ('auto_mode', 'global', 0, 'true')").run();
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('删旧表、停用旧邀请、删单元级覆盖，并先备份', () => {
    const backup = migrateUnitsToOrgs(db as unknown as Parameters<typeof migrateUnitsToOrgs>[0], dbPath);
    expect(backup).toBeTruthy();
    expect(existsSync(backup!)).toBe(true);
    // 旧表没了
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r: any) => r.name);
    expect(tables).not.toContain('management_units');
    expect(tables).not.toContain('unit_memberships');
    // 旧邀请停用
    expect((db.prepare('SELECT disabled FROM invite_tokens').get() as any).disabled).toBe(1);
    // 单元级覆盖删掉，全局覆盖保留
    const scopes = db.prepare('SELECT scope FROM feature_flag_overrides').all().map((r: any) => r.scope);
    expect(scopes).toEqual(['global']);
  });

  it('没有旧表时什么都不做，也不备份', () => {
    migrateUnitsToOrgs(db as any, dbPath);
    db.exec('DROP TABLE invite_tokens; DROP TABLE feature_flag_overrides;');
    const again = migrateUnitsToOrgs(db as any, dbPath);
    expect(again).toBeNull();
    expect(readdirSync(dir).filter((f) => f.includes('.bak'))).toHaveLength(1);
  });

  it('内存库不备份', () => {
    const mem = new Database(':memory:');
    mem.exec('CREATE TABLE management_units (id INTEGER PRIMARY KEY)');
    expect(migrateUnitsToOrgs(mem as any, ':memory:')).toBeNull();
    mem.close();
  });
});

describe('模型方案 → 模型池 + 独立开关的启动迁移', () => {
  let dir: string;
  let dbPath: string;
  let db: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eg-mig-pool-'));
    dbPath = join(dir, 'app.db');
    db = new Database(dbPath);
    db.exec(`
      CREATE TABLE model_profiles (
        id INTEGER PRIMARY KEY,
        name TEXT UNIQUE,
        model TEXT DEFAULT '',
        baseUrl TEXT DEFAULT '',
        apiKey TEXT,
        ocrModel TEXT DEFAULT '',
        ocrBaseUrl TEXT DEFAULT '',
        ocrApiKey TEXT,
        scoreWithImage INTEGER DEFAULT 1,
        temperature REAL,
        maxTokens INTEGER,
        reasoningEffort TEXT,
        sampleCount INTEGER,
        timeoutMs INTEGER,
        visionOk INTEGER DEFAULT 0,
        visionCheckedAt TEXT,
        visionError TEXT DEFAULT '',
        updatedAt TEXT,
        updatedBy INTEGER,
        updatedByName TEXT DEFAULT ''
      );
      CREATE TABLE feature_flag_overrides (
        id INTEGER PRIMARY KEY,
        flagKey TEXT,
        scope TEXT,
        targetId INTEGER DEFAULT 0,
        value TEXT,
        percent INTEGER,
        updatedBy INTEGER,
        updatedAt TEXT,
        UNIQUE(flagKey, scope, targetId)
      );
    `);
    db.prepare(
      `INSERT INTO model_profiles (name, model, baseUrl, apiKey, ocrModel, ocrBaseUrl, ocrApiKey, visionOk, visionCheckedAt)
       VALUES ('default', 'deepseek-chat', 'https://api.deepseek.com/v1', 'sk-ds', 'qwen-vl-ocr', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'sk-qwen', 1, '2026-12-18T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO model_profiles (name, model, baseUrl, apiKey, ocrModel, ocrBaseUrl, visionOk, visionCheckedAt)
       VALUES ('vision-all', 'qwen-vl-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'sk-qwen', '', '', 1, '2026-12-18T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO feature_flag_overrides (flagKey, scope, targetId, value, percent)
       VALUES ('model_profile', 'org', 7, '"vision-all"', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO feature_flag_overrides (flagKey, scope, targetId, value, percent)
       VALUES ('model_profile', 'rollout', 0, '"default"', 30)`,
    ).run();
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('拆分旧分体识图模型、清空原主模型 visionOk，并迁移 model_profile 覆盖', () => {
    const backup = migrateModelPool(db as any, dbPath);
    expect(backup).toBeTruthy();
    expect(existsSync(backup!)).toBe(true);

    const profiles = db.prepare('SELECT name, model, baseUrl, apiKey, visionOk, visionCheckedAt FROM model_profiles ORDER BY name').all() as any[];
    expect(profiles.map((p) => p.name)).toEqual(['default', 'default-ocr', 'vision-all']);

    const def = profiles.find((p) => p.name === 'default');
    expect(def.visionOk).toBe(0);
    expect(def.visionCheckedAt).toBeNull();

    const defOcr = profiles.find((p) => p.name === 'default-ocr');
    expect(defOcr.model).toBe('qwen-vl-ocr');
    expect(defOcr.baseUrl).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1');
    expect(defOcr.apiKey).toBe('sk-qwen');
    expect(defOcr.visionOk).toBe(1);

    const visionAll = profiles.find((p) => p.name === 'vision-all');
    expect(visionAll.visionOk).toBe(1);

    const flags = db.prepare('SELECT flagKey, scope, targetId, value, percent FROM feature_flag_overrides ORDER BY flagKey, scope, targetId').all() as any[];
    expect(flags.some((f) => f.flagKey === 'model_profile')).toBe(false);
    expect(flags).toEqual([
      { flagKey: 'ocr_model', scope: 'global', targetId: 0, value: '"default-ocr"', percent: null },
      { flagKey: 'ocr_model', scope: 'org', targetId: 7, value: '"vision-all"', percent: null },
      { flagKey: 'ocr_model', scope: 'rollout', targetId: 0, value: '"default-ocr"', percent: 30 },
      { flagKey: 'scoring_model', scope: 'org', targetId: 7, value: '"vision-all"', percent: null },
      { flagKey: 'scoring_model', scope: 'rollout', targetId: 0, value: '"default"', percent: 30 },
    ]);
  });

  it('无旧列且无 model_profile 覆盖时不迁移、不备份', () => {
    const cleanDir = mkdtempSync(join(tmpdir(), 'eg-mig-clean-'));
    const cleanPath = join(cleanDir, 'app.db');
    const cleanDb = new Database(cleanPath);
    cleanDb.exec(`
      CREATE TABLE model_profiles (id INTEGER PRIMARY KEY, name TEXT UNIQUE, model TEXT, visionOk INTEGER DEFAULT 0);
      CREATE TABLE feature_flag_overrides (id INTEGER PRIMARY KEY, flagKey TEXT, scope TEXT, targetId INTEGER, value TEXT);
    `);
    try {
      expect(migrateModelPool(cleanDb as any, cleanPath)).toBeNull();
      expect(readdirSync(cleanDir).filter((f) => f.includes('.bak'))).toHaveLength(0);
    } finally {
      cleanDb.close();
      rmSync(cleanDir, { recursive: true, force: true });
    }
  });

  it('migrateFusionModelProfile 将旧版 ocr_model / scoring_model 合并迁回 model_profile，且重启后幂等不重复备份', async () => {
    const { migrateFusionModelProfile } = await import('../src/migrations');
    const firstBackup = migrateModelPool(db as any, dbPath);
    expect(firstBackup).toBeTruthy();
    expect(migrateFusionModelProfile(db as any)).toBe(true);

    const expectedFlags = [
      { flagKey: 'model_profile', scope: 'global', targetId: 0, value: '"default-ocr"', percent: null },
      { flagKey: 'model_profile', scope: 'org', targetId: 7, value: '"vision-all"', percent: null },
      { flagKey: 'model_profile', scope: 'rollout', targetId: 0, value: '"default-ocr"', percent: 30 },
    ];
    const flags = db.prepare('SELECT flagKey, scope, targetId, value, percent FROM feature_flag_overrides ORDER BY scope, targetId').all() as any[];
    expect(flags).toEqual(expectedFlags);

    // 模拟 TypeORM synchronize 在首次启动后移除了旧的 ocrModel / ocrBaseUrl 列
    db.exec(`
      CREATE TABLE model_profiles_new (
        id INTEGER PRIMARY KEY,
        name TEXT UNIQUE,
        model TEXT DEFAULT '',
        baseUrl TEXT DEFAULT '',
        apiKey TEXT,
        visionOk INTEGER DEFAULT 0
      );
      INSERT INTO model_profiles_new (id, name, model, baseUrl, apiKey, visionOk)
      SELECT id, name, model, baseUrl, apiKey, visionOk FROM model_profiles;
      DROP TABLE model_profiles;
      ALTER TABLE model_profiles_new RENAME TO model_profiles;
    `);

    // 第二次启动：即使存在 model_profile 覆盖行，两个迁移也必须是 no-op，不能再生成 .bak
    expect(migrateModelPool(db as any, dbPath)).toBeNull();
    expect(migrateFusionModelProfile(db as any)).toBe(false);
    expect(readdirSync(dir).filter((f) => f.includes('.bak'))).toHaveLength(1);
    const flagsAfterRestart = db
      .prepare('SELECT flagKey, scope, targetId, value, percent FROM feature_flag_overrides ORDER BY scope, targetId')
      .all() as any[];
    expect(flagsAfterRestart).toEqual(expectedFlags);
  });
});
