/**
 * 离线评测纯逻辑模块（供 scripts/bench.mjs 与单元测试共用）。
 */

function parseArgs(argv) {
  const out = {};
  for (const raw of argv) {
    if (raw === '-h' || raw === '--help') {
      out.help = true;
      continue;
    }
    const noMatch = raw.match(/^--no-([a-zA-Z0-9_-]+)$/);
    if (noMatch) {
      out[noMatch[1]] = false;
      continue;
    }
    const kv = raw.match(/^--([^=]+)(?:=(.*))?$/);
    if (!kv) continue;
    const [, key, val] = kv;
    if (val === undefined) {
      out[key] = true;
    } else if (val === 'true') {
      out[key] = true;
    } else if (val === 'false') {
      out[key] = false;
    } else {
      out[key] = val;
    }
  }
  return out;
}

function pct(xs, p) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))];
}

function avg(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}

function fmt(n, d = 1) {
  return Number.isFinite(n) ? n.toFixed(d) : '-';
}

/**
 * 解析评测模型组合：
 * - --matrix="qwen-4:qwen-4,qwen-4:default"（也兼容 -> 分隔或单名简写）
 * - --ocr=qwen-4 --scoring=default
 * - 均未传时使用 defaultPair
 */
function parseMatrix(args, defaultPair = { ocr: 'default', scoring: 'default' }) {
  const fallbackOcr = defaultPair.ocr || 'default';
  const fallbackScoring = defaultPair.scoring || 'default';
  if (typeof args.matrix === 'string' && args.matrix.trim()) {
    const pairs = [];
    for (const part of args.matrix.split(',')) {
      const token = part.trim();
      if (!token) continue;
      const split = token.includes('->') ? token.split('->') : token.split(':');
      const ocr = (split[0] || '').trim() || fallbackOcr;
      const scoring = (split.length > 1 ? split[1] : split[0]).trim() || fallbackScoring;
      pairs.push({ ocr, scoring, label: `${ocr} -> ${scoring}` });
    }
    if (pairs.length) return pairs;
  }
  if (typeof args.ocr === 'string' || typeof args.scoring === 'string') {
    const ocr = typeof args.ocr === 'string' && args.ocr.trim() ? args.ocr.trim() : fallbackOcr;
    const scoring = typeof args.scoring === 'string' && args.scoring.trim() ? args.scoring.trim() : fallbackScoring;
    return [{ ocr, scoring, label: `${ocr} -> ${scoring}` }];
  }
  return [{ ocr: fallbackOcr, scoring: fallbackScoring, label: `${fallbackOcr} -> ${fallbackScoring}` }];
}

/** 与 ModelProfilesService.config(name) 保持一致的配置合并规则 */
function resolveProfileConfig(name, baseModel, envProfiles = {}, dbProfiles = new Map()) {
  const out = { ...baseModel };
  if (name !== 'default' && Object.hasOwn(envProfiles, name)) {
    Object.assign(out, envProfiles[name]);
  }
  const row = dbProfiles.get(name);
  if (row) {
    if (row.model) out.name = row.model;
    if (row.baseUrl) out.baseUrl = row.baseUrl.replace(/\/+$/, '');
    if (row.apiKey != null) out.apiKey = row.apiKey;
    if (row.temperature != null) out.temperature = row.temperature;
    if (row.maxTokens != null) out.maxTokens = row.maxTokens;
    if (row.reasoningEffort != null) out.reasoningEffort = row.reasoningEffort;
    if (row.sampleCount != null) out.sampleCount = row.sampleCount;
    if (row.timeoutMs != null) out.timeoutMs = row.timeoutMs;
  }
  out.baseUrl = (out.baseUrl || '').replace(/\/+$/, '');
  out.sampleCount = Math.max(1, Number(out.sampleCount) || 1);
  return out;
}

/**
 * 筛选与去重评测样本：
 * - 按 taskId 过滤（若指定）
 * - humanOnly 时仅保留老师人工确认（非 autoSubmitted 且有 finalScore）
 * - dedupe 时按 (taskId, imageSha256) 去重，优先保留已确认且 confirmedAt 最新的记录（时间相同或均未确认时取 recordId 更大者）
 */
function isPreferredSample(candidate, current) {
  const cTime = candidate.label?.confirmedAt ? new Date(candidate.label.confirmedAt).getTime() : NaN;
  const curTime = current.label?.confirmedAt ? new Date(current.label.confirmedAt).getTime() : NaN;
  const cConfirmed = Number.isFinite(cTime);
  const curConfirmed = Number.isFinite(curTime);
  if (cConfirmed && !curConfirmed) return true;
  if (!cConfirmed && curConfirmed) return false;
  if (cConfirmed && curConfirmed && cTime !== curTime) return cTime > curTime;
  return candidate.trace.recordId > current.trace.recordId;
}

function selectSamples(traces, labels, opts = {}) {
  const { taskId = null, humanOnly = false, dedupe = false, limit = Infinity, hasImage = null } = opts;
  const filtered = [];
  for (const t of traces) {
    const l = labels.get(t.recordId);
    const tid = l?.taskId ?? t.task?.id ?? null;
    if (taskId != null && tid !== taskId) continue;
    if (humanOnly) {
      if (!l || !Number.isFinite(l.finalScore) || l.autoSubmitted) continue;
      if ('confirmedAt' in l && !l.confirmedAt) continue;
    }
    if (hasImage && !hasImage(t)) continue;
    filtered.push({ trace: t, label: l ?? null, taskId: tid });
  }
  filtered.sort((a, b) => a.trace.recordId - b.trace.recordId);

  let selected = filtered;
  if (dedupe) {
    const byKey = new Map();
    for (const item of filtered) {
      const sha = item.label?.imageSha256 || item.trace.image?.sha256 || '';
      const key = sha ? `${item.taskId ?? 'x'}:${sha}` : `rec:${item.trace.recordId}`;
      const prev = byKey.get(key);
      if (!prev || isPreferredSample(item, prev)) byKey.set(key, item);
    }
    selected = [...byKey.values()].sort((a, b) => a.trace.recordId - b.trace.recordId);
  }
  return Number.isFinite(limit) && limit > 0 ? selected.slice(0, limit) : selected;
}

/** 汇总单组模型组合在样本集上的精度、分阶段耗时、输出 token 与 Prompt Cache 命中情况 */
function summarizeEvalRun(pairLabel, rows) {
  const ok = rows.filter((r) => !r.error && Number.isFinite(r.pred));
  const labeled = ok.filter((r) => Number.isFinite(r.gt));
  const diffs = labeled.map((r) => r.pred - r.gt);
  const exactCount = labeled.filter((r) => r.pred === r.gt).length;
  const within1Count = labeled.filter((r) => Math.abs(r.pred - r.gt) <= 1).length;

  const statsOf = (xs) => {
    const vals = xs.filter(Number.isFinite);
    return { avg: avg(vals), p50: pct(vals, 0.5), p90: pct(vals, 0.9) };
  };
  const cacheStats = (xs) => {
    const vals = xs.filter((v) => Number.isFinite(v));
    const hits = vals.filter((v) => v > 0);
    return { hits: hits.length, total: vals.length, avgCachedTokens: avg(hits) };
  };

  return {
    pair: pairLabel,
    n: rows.length,
    okCount: ok.length,
    errorCount: rows.length - ok.length,
    labeledCount: labeled.length,
    exactCount,
    exactRate: labeled.length ? exactCount / labeled.length : NaN,
    within1Rate: labeled.length ? within1Count / labeled.length : NaN,
    mae: labeled.length ? avg(diffs.map(Math.abs)) : NaN,
    bias: labeled.length ? avg(diffs) : NaN,
    totalMs: statsOf(ok.map((r) => r.totalMs)),
    ocrMs: statsOf(ok.map((r) => r.ocrMs)),
    scoreMs: statsOf(ok.map((r) => r.scoreMs)),
    scoreOutTok: statsOf(ok.map((r) => r.scoreOutTok)),
    ocrCache: cacheStats(ok.map((r) => r.ocrCached)),
    scoreCache: cacheStats(ok.map((r) => r.scoreCached)),
    mismatches: rows.filter((r) => r.error || (Number.isFinite(r.gt) && r.pred !== r.gt)),
  };
}

/** 格式化横向对比表（Markdown 表格，终端与聊天直接可读） */
function formatComparisonTable(summaries) {
  const header = [
    '| 组合 (OCR -> Scoring) | 一致率 | ±1分 | MAE | Bias | 总耗时 avg/p50/p90 | OCR p50 | 评分 p50 | 评分输出 tok | Cache 命中 (OCR/评分) |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];
  const lines = summaries.map((s) => {
    const exact = s.labeledCount ? `${s.exactCount}/${s.labeledCount} (${fmt(s.exactRate * 100)}%)` : '-';
    const w1 = s.labeledCount ? `${fmt(s.within1Rate * 100)}%` : '-';
    const mae = fmt(s.mae, 3);
    const bias = Number.isFinite(s.bias) ? `${s.bias >= 0 ? '+' : ''}${s.bias.toFixed(2)}` : '-';
    const tot = `${fmt(s.totalMs.avg / 1000, 2)}s / ${fmt(s.totalMs.p50 / 1000, 2)}s / ${fmt(s.totalMs.p90 / 1000, 2)}s`;
    const ocrP50 = `${fmt(s.ocrMs.p50 / 1000, 2)}s`;
    const scoreP50 = `${fmt(s.scoreMs.p50 / 1000, 2)}s`;
    const tok = `${fmt(s.scoreOutTok.avg, 0)} / ${fmt(s.scoreOutTok.p50, 0)}`;
    const cache = `${s.ocrCache.hits}/${s.ocrCache.total} / ${s.scoreCache.hits}/${s.scoreCache.total}`;
    const errSuffix = s.errorCount ? ` (err:${s.errorCount})` : '';
    return `| ${s.pair}${errSuffix} | ${exact} | ${w1} | ${mae} | ${bias} | ${tot} | ${ocrP50} | ${scoreP50} | ${tok} | ${cache} |`;
  });
  return [...header, ...lines].join('\n');
}

module.exports = {
  parseArgs,
  pct,
  avg,
  fmt,
  parseMatrix,
  resolveProfileConfig,
  selectSamples,
  summarizeEvalRun,
  formatComparisonTable,
};
