import { Logger } from '@nestjs/common';

/** better-sqlite3 连接里用到的部分 */
export interface RawDb {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): unknown;
  };
  exec(sql: string): unknown;
}

const hasTable = (db: RawDb, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const hasColumn = (db: RawDb, table: string, column: string) =>
  !!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column);

/**
 * 管理单元 → 组织（控制台 P3）。在 TypeORM 同步表结构之前执行，只在库里还有旧表时做事：
 *   1. 先用 VACUUM INTO 备份整个库到 <db>.pre-orgs-<时间>.bak（内存库跳过）
 *   2. 停用所有旧邀请令牌：它们属于的单元会被删掉，不能变成「不属于任何组织」的邀请继续用
 *   3. 删除单元级的功能开关覆盖（修改记录保留）
 *   4. 删掉 management_units、unit_memberships
 * 之后 synchronize 会把 invite_tokens.unitId 换成可空的 orgId，并给 users 加 orgId。
 * 返回备份文件路径（没有执行迁移时为 null）。
 */
export function migrateUnitsToOrgs(db: RawDb, dbPath: string, now = new Date()): string | null {
  if (!hasTable(db, 'management_units') && !hasTable(db, 'unit_memberships')) return null;
  const log = new Logger('Migration');
  let backup: string | null = null;
  if (dbPath !== ':memory:') {
    backup = `${dbPath}.pre-orgs-${now.toISOString().replace(/[:.]/g, '-')}.bak`;
    db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    log.log(`迁移前已备份数据库：${backup}`);
  }
  db.exec('BEGIN');
  try {
    if (hasTable(db, 'invite_tokens') && hasColumn(db, 'invite_tokens', 'unitId')) {
      db.exec('UPDATE invite_tokens SET disabled = 1');
    }
    if (hasTable(db, 'feature_flag_overrides')) {
      db.exec("DELETE FROM feature_flag_overrides WHERE scope = 'unit'");
    }
    db.exec('DROP TABLE IF EXISTS unit_memberships');
    db.exec('DROP TABLE IF EXISTS management_units');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  log.log('管理单元已改为组织：旧单元表已删除，单元级开关覆盖已删除，旧邀请令牌已停用');
  return backup;
}

function allocOcrProfileName(base: string, taken: Set<string>): string {
  const prefix = base.slice(0, 36);
  let candidate = `${prefix}-ocr`;
  let n = 2;
  while (taken.has(candidate)) {
    const suffix = `-ocr${n++}`;
    candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
  }
  taken.add(candidate);
  return candidate;
}

/**
 * 模型方案 → 模型池 + 独立识图/评分开关（0.4.2）。在 TypeORM 同步表结构之前执行：
 *   1. 若 model_profiles 仍有旧列 ocrModel/ocrBaseUrl：把独立识图配置拆成 <name>-ocr 模型条目
 *      （继承原 visionOk 探测结果），并清空原主模型的 visionOk（旧探测测的是识图模型，不代表主模型可读图）；
 *   2. 若 feature_flag_overrides 仍有旧开关 model_profile：迁移为 ocr_model 与 scoring_model，
 *      保留作用域与灰度比例（若目标方案拆出了 <name>-ocr，则 ocr_model 指向拆出的识图模型）；
 *   3. 若 default 拆出了独立识图模型且尚无全局 ocr_model 覆盖，则补一条全局 ocr_model 覆盖指向它。
 */
export function migrateModelPool(db: RawDb, dbPath: string, now = new Date()): string | null {
  const hasLegacyOcrCols =
    hasTable(db, 'model_profiles') &&
    (hasColumn(db, 'model_profiles', 'ocrModel') || hasColumn(db, 'model_profiles', 'ocrBaseUrl'));
  const hasLegacyFlagRows =
    hasTable(db, 'feature_flag_overrides') &&
    !!db.prepare("SELECT 1 FROM feature_flag_overrides WHERE flagKey = 'model_profile' LIMIT 1").get();

  if (!hasLegacyOcrCols && !hasLegacyFlagRows) return null;

  const log = new Logger('Migration');
  let backup: string | null = null;
  if (dbPath !== ':memory:') {
    backup = `${dbPath}.pre-model-pool-${now.toISOString().replace(/[:.]/g, '-')}.bak`;
    db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    log.log(`模型池迁移前已备份数据库：${backup}`);
  }

  db.exec('BEGIN');
  try {
    const ocrTargetByProfile = new Map<string, string>();

    if (hasLegacyOcrCols) {
      const hasOcrModel = hasColumn(db, 'model_profiles', 'ocrModel');
      const hasOcrBaseUrl = hasColumn(db, 'model_profiles', 'ocrBaseUrl');
      const hasOcrApiKey = hasColumn(db, 'model_profiles', 'ocrApiKey');
      const existing = db.prepare('SELECT name FROM model_profiles').all() as { name: string }[];
      const taken = new Set(existing.map((r) => r.name));
      const rows = db
        .prepare(
          `SELECT id, name, model, baseUrl, apiKey, temperature, maxTokens, reasoningEffort, sampleCount, timeoutMs,
                  visionOk, visionCheckedAt, visionError, updatedAt, updatedBy, updatedByName,
                  ${hasOcrModel ? 'ocrModel' : "'' AS ocrModel"},
                  ${hasOcrBaseUrl ? 'ocrBaseUrl' : "'' AS ocrBaseUrl"},
                  ${hasOcrApiKey ? 'ocrApiKey' : 'NULL AS ocrApiKey'}
           FROM model_profiles`,
        )
        .all() as Array<{
        id: number;
        name: string;
        model: string;
        baseUrl: string;
        apiKey: string | null;
        temperature: number | null;
        maxTokens: number | null;
        reasoningEffort: string | null;
        sampleCount: number | null;
        timeoutMs: number | null;
        visionOk: number;
        visionCheckedAt: string | null;
        visionError: string;
        updatedAt: string | null;
        updatedBy: number | null;
        updatedByName: string;
        ocrModel: string | null;
        ocrBaseUrl: string | null;
        ocrApiKey: string | null;
      }>;

      const insertProfile = db.prepare(
        `INSERT INTO model_profiles
          (name, model, baseUrl, apiKey, temperature, maxTokens, reasoningEffort, sampleCount, timeoutMs,
           visionOk, visionCheckedAt, visionError, updatedAt, updatedBy, updatedByName)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const resetVision = db.prepare(
        "UPDATE model_profiles SET visionOk = 0, visionCheckedAt = NULL, visionError = '' WHERE id = ?",
      );

      for (const r of rows) {
        const separateOcr = Boolean((r.ocrModel && r.ocrModel.trim()) || (r.ocrBaseUrl && r.ocrBaseUrl.trim()));
        if (!separateOcr) continue;
        const ocrName = allocOcrProfileName(r.name, taken);
        insertProfile.run(
          ocrName,
          (r.ocrModel && r.ocrModel.trim()) || r.model || '',
          (r.ocrBaseUrl && r.ocrBaseUrl.trim()) || r.baseUrl || '',
          r.ocrApiKey !== null && r.ocrApiKey !== undefined ? r.ocrApiKey : r.apiKey,
          r.temperature,
          r.maxTokens,
          r.reasoningEffort,
          r.sampleCount,
          r.timeoutMs,
          r.visionOk,
          r.visionCheckedAt,
          r.visionError ?? '',
          r.updatedAt ?? now.toISOString(),
          r.updatedBy,
          r.updatedByName ?? '',
        );
        resetVision.run(r.id);
        ocrTargetByProfile.set(r.name, ocrName);
      }
    }

    if (hasTable(db, 'feature_flag_overrides')) {
      const insertOverride = db.prepare(
        `INSERT OR IGNORE INTO feature_flag_overrides
          (flagKey, scope, targetId, value, percent, updatedBy, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      if (hasLegacyFlagRows) {
        const legacyRows = db
          .prepare(
            "SELECT scope, targetId, value, percent, updatedBy, updatedAt FROM feature_flag_overrides WHERE flagKey = 'model_profile'",
          )
          .all() as Array<{
          scope: string;
          targetId: number;
          value: string;
          percent: number | null;
          updatedBy: number | null;
          updatedAt: string | null;
        }>;
        for (const row of legacyRows) {
          let profileName: string;
          try {
            const parsed = JSON.parse(row.value);
            profileName = typeof parsed === 'string' ? parsed : String(parsed);
          } catch {
            profileName = row.value;
          }
          const ocrTarget = ocrTargetByProfile.get(profileName) ?? profileName;
          const updatedAt = row.updatedAt ?? now.toISOString();
          insertOverride.run('ocr_model', row.scope, row.targetId, JSON.stringify(ocrTarget), row.percent, row.updatedBy, updatedAt);
          insertOverride.run('scoring_model', row.scope, row.targetId, JSON.stringify(profileName), row.percent, row.updatedBy, updatedAt);
        }
        db.exec("DELETE FROM feature_flag_overrides WHERE flagKey = 'model_profile'");
      }

      const defaultOcr = ocrTargetByProfile.get('default');
      if (defaultOcr) {
        insertOverride.run('ocr_model', 'global', 0, JSON.stringify(defaultOcr), null, null, now.toISOString());
      }
    }

    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  log.log('模型池与功能开关迁移完成：已拆分旧分体识图模型并迁移 model_profile 覆盖');
  return backup;
}

/**
 * 彻底收口为融合单阶段模型（0.4.3）：
 * 若 feature_flag_overrides 里存在旧的 ocr_model / scoring_model 覆盖行，
 * 合并迁回统一的 model_profile（同作用域优先取 ocr_model，因为它是已确认支持视觉的模型，
 * 若无 ocr_model 则取 scoring_model），并清理旧行。
 */
export function migrateFusionModelProfile(db: RawDb): boolean {
  if (!hasTable(db, 'feature_flag_overrides')) return false;
  const rows = db
    .prepare(
      "SELECT flagKey, scope, targetId, value, percent, updatedBy, updatedAt FROM feature_flag_overrides WHERE flagKey IN ('ocr_model', 'scoring_model')",
    )
    .all() as Array<{
    flagKey: string;
    scope: string;
    targetId: number;
    value: string;
    percent: number | null;
    updatedBy: number | null;
    updatedAt: string | null;
  }>;
  if (!rows.length) return false;

  const log = new Logger('Migration');
  const chosen = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const k = `${r.scope}:${r.targetId}`;
    const prev = chosen.get(k);
    if (!prev || r.flagKey === 'ocr_model') chosen.set(k, r);
  }
  db.exec('BEGIN');
  try {
    const insert = db.prepare(
      `INSERT OR IGNORE INTO feature_flag_overrides
        (flagKey, scope, targetId, value, percent, updatedBy, updatedAt)
       VALUES ('model_profile', ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of chosen.values()) {
      insert.run(r.scope, r.targetId, r.value, r.percent, r.updatedBy, r.updatedAt ?? new Date().toISOString());
    }
    db.exec("DELETE FROM feature_flag_overrides WHERE flagKey IN ('ocr_model', 'scoring_model')");
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  log.log('已将旧版 ocr_model / scoring_model 开关覆盖合并为融合模式 model_profile');
  return true;
}
