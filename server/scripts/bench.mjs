#!/usr/bin/env node
/**
 * 用 data/traces 里保存的评分记录做离线评测。
 *
 * 用法（在 server/ 目录下）：
 *   pnpm bench                                            # 汇总统计：耗时、思考 token、和老师最终分的偏差
 *   pnpm bench --task=3 --human-only --dedupe             # 按题号/老师确认/唯一卷面筛选统计
 *   pnpm bench --json                                     # 额外输出 dataset.jsonl，方便喂给别的评测脚本
 *   pnpm bench --eval --matrix=qwen-4:qwen-4,qwen-4:default --task=3
 *                                                         # 用编译后的真实 ModelService 跑多模型组合横评
 *   pnpm bench --eval --ocr=qwen-4 --scoring=default --limit=15 --save
 *   pnpm bench --replay=none --limit=20                   # 旧版单次提示词重放（评估不同 reasoning_effort）
 *
 * 需要先打开 SAVE_TRACES=true，并让老师正常确认过分数（finalScore）。
 * --eval / --replay 会真实调用模型、消耗额度，必须显式指定。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import {
  avg,
  fmt,
  formatComparisonTable,
  parseArgs,
  parseMatrix,
  pct,
  resolveProfileConfig,
  selectSamples,
  summarizeEvalRun,
} from './bench-lib.cjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(__dirname, '..');
const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`用法：node scripts/bench.mjs [选项]

统计与导出：
  --dir=<path>                trace 目录（默认 TRACE_DIR 或 data/traces）
  --db=<path>                 SQLite 数据库路径（默认 DB_PATH 或 data/app.db）
  --task=<id>                 仅筛选指定 taskId
  --human-only                仅保留老师人工确认的样本（--eval 模式默认开启，可用 --no-human-only 关闭）
  --dedupe                    按 (taskId, imageSha256) 去重保留最新确认（--eval 模式默认开启）
  --limit=<N>                 最多取前 N 份样本
  --json                      导出 dataset.jsonl 到 trace 目录（或 --out=<path>）

全链路模型组合横评（需先 pnpm build）：
  --eval                      运行当前 dist/ModelService 全链路评测（两阶段隔离 + JSON 校验）
  --matrix=<a:b,c:d>          横向对比多组 ocr:scoring 模型方案（如 qwen-4:qwen-4,qwen-4:default）
  --ocr=<profile>             指定识图模型方案（不传则取数据库全局 ocr_model 或 default）
  --scoring=<profile>         指定评分模型方案（不传则取数据库全局 scoring_model 或 default）
  --concurrency=<N>           并发数（默认 1，串行更真实反映 Prompt Cache 命中）
  --save / --out=<path>       将评测明细与汇总 JSON 写入文件

旧版单次重放：
  --replay=<none|low|off>     用保存的 prompt 原样重放单次请求
`);
  process.exit(0);
}

function readEnv(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const raw = m[2].trim();
    const quoted = raw.match(/^(['"])(.*)\1$/);
    out[m[1]] = quoted ? quoted[2] : raw;
  }
  return out;
}

function parsePositiveInt(raw, flagName) {
  if (raw == null || raw === false) return null;
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`参数 --${flagName}=${raw} 必须是正整数`);
    process.exit(1);
  }
  return n;
}

const dotEnv = readEnv(resolve('.env'));
const env = { ...dotEnv, ...process.env };
const traceDir = resolve(typeof args.dir === 'string' ? args.dir : (env.TRACE_DIR || 'data/traces'));
const dbPath = resolve(typeof args.db === 'string' ? args.db : (env.DB_PATH || 'data/app.db'));
const taskFilter = parsePositiveInt(args.task, 'task');
const limitFilter = parsePositiveInt(args.limit, 'limit') ?? Infinity;

function loadTraces() {
  if (!existsSync(traceDir)) {
    console.error(`没有找到 trace 目录：${traceDir}\n先在 .env 里设置 SAVE_TRACES=true 并跑几次评分。`);
    process.exit(1);
  }
  const traces = [];
  for (const f of readdirSync(traceDir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const t = JSON.parse(readFileSync(join(traceDir, f), 'utf8'));
      if (t && t.recordId && t.task) traces.push({ ...t, file: join(traceDir, f) });
    } catch {
      /* 损坏的文件跳过 */
    }
  }
  return traces.sort((a, b) => a.recordId - b.recordId);
}

function loadDbContext(traces) {
  const labels = new Map();
  const tasks = new Map();
  const dbProfiles = new Map();
  const activeFlags = { ocr: 'default', scoring: 'default' };
  if (!existsSync(dbPath)) return { labels, tasks, dbProfiles, activeFlags };

  const db = new Database(dbPath, { readonly: true });
  try {
    const recStmt = db.prepare(
      'SELECT id, taskId, imageSha256, aiScore, finalScore, autoSubmitted, confirmedAt, correctionReason, correctionNote FROM judge_records WHERE id = ?',
    );
    for (const t of traces) {
      const r = recStmt.get(t.recordId);
      if (r) {
        labels.set(t.recordId, {
          taskId: r.taskId,
          imageSha256: r.imageSha256,
          aiScore: r.aiScore,
          finalScore: r.finalScore,
          autoSubmitted: !!r.autoSubmitted,
          confirmedAt: r.confirmedAt,
          correctionReason: r.correctionReason ?? null,
          correctionNote: r.correctionNote ?? '',
        });
      }
    }

    for (const row of db.prepare('SELECT * FROM tasks').all()) {
      tasks.set(row.id, {
        ...row,
        exam: row.exam ? JSON.parse(row.exam) : {},
        question: row.question ? JSON.parse(row.question) : {},
        majorInput: row.majorInput ? JSON.parse(row.majorInput) : {},
        rubricPoints: row.rubricPoints ? JSON.parse(row.rubricPoints) : null,
      });
    }

    try {
      for (const row of db.prepare('SELECT * FROM model_profiles').all()) {
        dbProfiles.set(row.name, row);
      }
    } catch {
      /* 旧库可能无 model_profiles 表 */
    }

    try {
      const rows = db
        .prepare("SELECT flagKey, value FROM feature_flag_overrides WHERE scope = 'global' AND flagKey IN ('ocr_model', 'scoring_model')")
        .all();
      for (const r of rows) {
        let parsed = r.value;
        try {
          parsed = JSON.parse(r.value);
        } catch {
          /* keep raw string */
        }
        if (typeof parsed === 'string' && parsed.trim()) {
          if (r.flagKey === 'ocr_model') activeFlags.ocr = parsed.trim();
          if (r.flagKey === 'scoring_model') activeFlags.scoring = parsed.trim();
        }
      }
    } catch {
      /* 旧库可能无 feature_flag_overrides 表 */
    }
  } finally {
    db.close();
  }
  return { labels, tasks, dbProfiles, activeFlags };
}

function latencyStats(rows) {
  const ms = rows.map((r) => r.latencyMs).filter(Number.isFinite);
  return `avg ${fmt(avg(ms) / 1000)}s  p50 ${fmt(pct(ms, 0.5) / 1000)}s  p90 ${fmt(pct(ms, 0.9) / 1000)}s`;
}

function tokenStats(rows) {
  const responses = rows.flatMap((r) =>
    r.samples?.length ? r.samples.map((s) => s.response).filter(Boolean) : [r.response],
  );
  const rt = responses.map((r) => r?.usage?.reasoningTokens).filter(Number.isFinite);
  const ct = responses.map((r) => r?.usage?.completionTokens).filter(Number.isFinite);
  return `思考 token avg ${fmt(avg(rt), 0)} p50 ${fmt(pct(rt, 0.5), 0)}；输出 token avg ${fmt(avg(ct), 0)}（按单次调用统计）`;
}

function accuracy(rows, labels, scoreOf = (r) => r.verdict?.score) {
  const pairs = rows
    .map((r) => {
      const l = labels.get(r.recordId);
      const ai = scoreOf(r);
      return l && Number.isFinite(l.finalScore) && Number.isFinite(ai) ? { ai, final: l.finalScore, auto: l.autoSubmitted } : null;
    })
    .filter(Boolean);
  if (!pairs.length) return { n: 0 };
  const diffs = pairs.map((p) => p.ai - p.final);
  const abs = diffs.map(Math.abs);
  const manual = pairs.filter((p) => !p.auto);
  const manualDiffs = manual.map((p) => p.ai - p.final);
  return {
    n: pairs.length,
    exact: pairs.filter((p) => p.ai === p.final).length / pairs.length,
    within1: pairs.filter((p) => Math.abs(p.ai - p.final) <= 1).length / pairs.length,
    mae: avg(abs),
    bias: avg(diffs),
    manualN: manual.length,
    manualMae: avg(manualDiffs.map(Math.abs)),
    manualExact: manual.length ? manual.filter((p) => p.ai === p.final).length / manual.length : NaN,
  };
}

function printAccuracy(label, a) {
  if (!a.n) {
    console.log(`  ${label}: 没有可对比的最终分`);
    return;
  }
  console.log(`  ${label}: n=${a.n}  完全一致 ${fmt(a.exact * 100)}%  ±1分内 ${fmt(a.within1 * 100)}%  MAE ${fmt(a.mae, 2)}  偏差 ${fmt(a.bias, 2)}`);
  if (a.manualN) console.log(`    仅人工确认的 ${a.manualN} 份：完全一致 ${fmt(a.manualExact * 100)}%  MAE ${fmt(a.manualMae, 2)}`);
}

function summarize(traces, labels) {
  const ok = traces.filter((t) => t.verdict && t.response);
  const bad = traces.filter((t) => t.error);
  const byEffort = new Map();
  for (const t of ok) {
    const k = t.modelConfig?.reasoningEffort ?? '?';
    byEffort.set(k, [...(byEffort.get(k) ?? []), t]);
  }
  console.log(`trace 总数 ${traces.length}：成功 ${ok.length}，失败 ${bad.length}`);
  const byPrompt = new Map();
  for (const t of traces) {
    const k = t.promptVersion ?? '旧（无版本号）';
    byPrompt.set(k, (byPrompt.get(k) ?? 0) + 1);
  }
  console.log(`  提示词版本：${[...byPrompt.entries()].map(([k, v]) => `${k} ${v} 份`).join('，')}`);
  for (const [effort, rows] of byEffort) {
    console.log(`\n[reasoning_effort=${effort}] ${rows.length} 份`);
    console.log(`  ${latencyStats(rows)}`);
    const ocrMs = rows.map((r) => r.ocr?.latencyMs).filter(Number.isFinite);
    if (ocrMs.length) console.log(`  其中纯转录 avg ${fmt(avg(ocrMs) / 1000)}s  p50 ${fmt(pct(ocrMs, 0.5) / 1000)}s`);
    console.log(`  ${tokenStats(rows)}`);
    printAccuracy('对比老师最终分', accuracy(rows, labels));
  }
  if (bad.length) {
    console.log(`\n失败样本 ${bad.length} 份（已保存 error）`);
    const kinds = {};
    for (const t of bad) kinds[t.error.split(':')[0]] = (kinds[t.error.split(':')[0]] ?? 0) + 1;
    for (const [k, v] of Object.entries(kinds)) console.log(`  ${k}: ${v}`);
  }
}

function writeDataset(traces, labels) {
  const out = typeof args.out === 'string' ? resolve(args.out) : join(traceDir, 'dataset.jsonl');
  const lines = traces
    .filter((t) => t.verdict)
    .map((t) => {
      const l = labels.get(t.recordId);
      return JSON.stringify({
        recordId: t.recordId,
        taskId: l?.taskId ?? t.task?.id ?? null,
        image: join(traceDir, t.image.file),
        imageSha256: l?.imageSha256 ?? t.image?.sha256 ?? null,
        promptVersion: t.promptVersion ?? null,
        prompt: t.prompt,
        task: t.task,
        modelConfig: t.modelConfig,
        aiScore: t.verdict.score,
        confidence: t.verdict.confidence,
        ocrText: t.verdict.ocrText,
        reasons: t.verdict.reasons,
        comment: t.verdict.comment,
        reasoning: t.response?.reasoning ?? '',
        usage: t.response?.usage ?? null,
        latencyMs: t.latencyMs,
        finalScore: l?.finalScore ?? null,
        autoSubmitted: l?.autoSubmitted ?? null,
        correctionReason: l?.correctionReason ?? null,
        correctionNote: l?.correctionNote ?? '',
      });
    });
  writeFileSync(out, lines.join('\n') + '\n');
  console.log(`\n已写出 ${out}（${lines.length} 条）`);
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 用编译后的真实 ModelService 跑多模型组合横评（不写库、不落盘 trace） */
async function evaluateMatrix(traces, dbCtx) {
  const distModel = join(serverRoot, 'dist', 'judge', 'model.service.js');
  const distConfig = join(serverRoot, 'dist', 'config.js');
  if (!existsSync(distModel) || !existsSync(distConfig)) {
    console.error(`未找到编译产物 ${distModel}，请先在 server/ 目录运行 pnpm build`);
    process.exit(1);
  }

  for (const [k, v] of Object.entries(dotEnv)) {
    if (!(k in process.env)) process.env[k] = v;
  }
  const req = createRequire(import.meta.url);
  const { ModelService } = req(distModel);
  const { loadConfig } = req(distConfig);
  const cfg = loadConfig({
    ...process.env,
    DB_PATH: dbPath,
    JWT_SECRET:
      process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
        ? process.env.JWT_SECRET
        : 'bench-ephemeral-jwt-secret-00000000',
  });

  const humanOnly = args['human-only'] !== false;
  const dedupe = args.dedupe !== false;
  const concurrency = parsePositiveInt(args.concurrency, 'concurrency') ?? 1;
  const samples = selectSamples(traces, dbCtx.labels, {
    taskId: taskFilter,
    humanOnly,
    dedupe,
    limit: limitFilter,
    hasImage: (t) => Boolean(t.image?.file && existsSync(join(traceDir, t.image.file))),
  });

  if (!samples.length) {
    console.error('没有符合条件的带图样本（可尝试去掉 --task 或加上 --no-human-only）');
    process.exit(1);
  }

  const pairs = parseMatrix(args, dbCtx.activeFlags);
  const profileMap = new Map();
  const getProfileCfg = (name) => {
    if (!profileMap.has(name)) {
      profileMap.set(name, resolveProfileConfig(name, cfg.model, cfg.modelProfiles, dbCtx.dbProfiles));
    }
    return profileMap.get(name);
  };
  for (const pair of pairs) {
    const names = cfg.ocr.twoPass ? [pair.ocr, pair.scoring] : [pair.scoring];
    for (const name of names) {
      const p = getProfileCfg(name);
      if (!p.baseUrl || !p.apiKey || !p.name) {
        console.error(`模型方案 "${name}" 缺少 baseUrl / apiKey / name，无法执行离线评测（避免落入 mock 假分）`);
        process.exit(1);
      }
    }
  }

  console.log(
    `\n=== 全链路模型横评 ===\n样本：${samples.length} 份（humanOnly=${humanOnly}, dedupe=${dedupe}, twoPass=${cfg.ocr.twoPass}, concurrency=${concurrency}）`,
  );
  console.log(`组合：${pairs.map((p) => p.label).join('  |  ')}\n`);

  const stageStore = new AsyncLocalStorage();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const hasImage = typeof init?.body === 'string' && init.body.includes('"image_url"');
    const t0 = Date.now();
    const res = await origFetch(url, init);
    const log = stageStore.getStore();
    if (!log) return res;
    const text = await res.text();
    const t1 = Date.now();
    const dt = t1 - t0;
    try {
      const j = JSON.parse(text);
      const u = j.usage || {};
      const cached = u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? 0;
      log.push({
        hasImage,
        startMs: t0,
        endMs: t1,
        dt,
        promptTokens: u.prompt_tokens ?? null,
        completionTokens: u.completion_tokens ?? null,
        cachedTokens: Number.isFinite(cached) ? cached : 0,
      });
    } catch {
      log.push({ hasImage, startMs: t0, endMs: t1, dt, promptTokens: null, completionTokens: null, cachedTokens: 0 });
    }
    return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
  };

  const fakeTrace = { save: () => {} };
  const fakeProfiles = {
    config: (name = 'default') => getProfileCfg(name),
    isKnownTextOnly: (name) => {
      const row = dbCtx.dbProfiles.get(name);
      return Boolean(row && row.visionCheckedAt && !row.visionOk);
    },
  };
  const svc = new ModelService(cfg, fakeTrace, fakeProfiles);

  const reportRuns = [];
  try {
    for (const pair of pairs) {
      console.log(`--- 运行组合：${pair.label} ---`);
      const rows = await runPool(samples, concurrency, async ({ trace, label, taskId }, idx) => {
        const task = (taskId != null && dbCtx.tasks.get(taskId)) || trace.task;
        const imgPath = join(traceDir, trace.image.file);
        const mime = trace.image.mime || (imgPath.endsWith('.png') ? 'image/png' : imgPath.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
        const dataUrl = `data:${mime};base64,${readFileSync(imgPath).toString('base64')}`;
        const sha = label?.imageSha256 || trace.image.sha256 || '';
        const gt = Number.isFinite(label?.finalScore) ? label.finalScore : null;
        const stages = [];
        const t0 = Date.now();
        try {
          const verdict = await stageStore.run(stages, () =>
            svc.grade(task, dataUrl, sha, trace.recordId, [], { ocrProfile: pair.ocr, scoringProfile: pair.scoring }),
          );
          if (verdict.model === 'mock') {
            throw new Error('模型返回了 mock 结果（缺少有效模型凭据）');
          }
          const totalMs = Date.now() - t0;
          const ocrCalls = cfg.ocr.twoPass ? stages.filter((s) => s.hasImage) : [];
          const scoreCalls = cfg.ocr.twoPass ? stages.filter((s) => !s.hasImage) : stages;
          const sum = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) : NaN);
          const maxNum = (xs) => (xs.length ? Math.max(...xs) : NaN);
          const stageWallMs = (calls) => {
            if (!calls.length) return NaN;
            return Math.max(0, Math.max(...calls.map((c) => c.endMs)) - Math.min(...calls.map((c) => c.startMs)));
          };
          const row = {
            recordId: trace.recordId,
            taskId,
            gt,
            pred: verdict.score,
            diff: gt != null ? verdict.score - gt : null,
            totalMs,
            ocrMs: stageWallMs(ocrCalls),
            scoreMs: stageWallMs(scoreCalls),
            ocrReqMs: sum(ocrCalls.map((s) => s.dt)),
            scoreReqMs: sum(scoreCalls.map((s) => s.dt)),
            ocrOutTok: sum(ocrCalls.map((s) => s.completionTokens).filter(Number.isFinite)),
            scoreOutTok: sum(scoreCalls.map((s) => s.completionTokens).filter(Number.isFinite)),
            ocrCached: maxNum(ocrCalls.map((s) => s.cachedTokens).filter(Number.isFinite)),
            scoreCached: maxNum(scoreCalls.map((s) => s.cachedTokens).filter(Number.isFinite)),
            ocrText: (verdict.ocrText || '').replace(/\s+/g, ' ').slice(0, 100),
            comment: (verdict.comment || '').replace(/\s+/g, ' ').slice(0, 100),
          };
          const mark = gt == null ? '' : row.diff === 0 ? ' ✓' : ` ✗(gt=${gt})`;
          console.log(`  [${idx + 1}/${samples.length}] #${trace.recordId} pred=${verdict.score}${mark} ${(totalMs / 1000).toFixed(2)}s`);
          return row;
        } catch (e) {
          const totalMs = Date.now() - t0;
          console.log(`  [${idx + 1}/${samples.length}] #${trace.recordId} 失败：${e.message}`);
          return {
            recordId: trace.recordId,
            taskId,
            gt,
            pred: NaN,
            diff: null,
            totalMs,
            error: e.message,
          };
        }
      });

      const summary = summarizeEvalRun(pair.label, rows);
      reportRuns.push({ pair, summary, rows });
    }
  } finally {
    globalThis.fetch = origFetch;
  }

  console.log('\n=== 横向对比汇总 ===\n');
  console.log(formatComparisonTable(reportRuns.map((r) => r.summary)));

  for (const { pair, summary } of reportRuns) {
    console.log(`\n--- 偏差/失败明细：${pair.label}（${summary.mismatches.length} 条）---`);
    if (!summary.mismatches.length) {
      console.log('  无偏差');
      continue;
    }
    for (const m of summary.mismatches) {
      if (m.error) {
        console.log(`  #${m.recordId} (task ${m.taskId}) ERROR: ${m.error}`);
      } else {
        const sign = m.diff > 0 ? `+${m.diff}` : String(m.diff);
        console.log(`  #${m.recordId} (task ${m.taskId}) gt=${m.gt} pred=${m.pred} (${sign}) | OCR: ${m.ocrText} | 评语: ${m.comment}`);
      }
    }
  }

  if (args.save || typeof args.out === 'string') {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outPath = typeof args.out === 'string' ? resolve(args.out) : join(traceDir, `eval-${stamp}.json`);
    writeFileSync(
      outPath,
      JSON.stringify(
        {
          createdAt: new Date().toISOString(),
          sampleCount: samples.length,
          options: { taskId: taskFilter, humanOnly, dedupe, twoPass: cfg.ocr.twoPass, concurrency },
          runs: reportRuns,
        },
        null,
        2,
      ) + '\n',
    );
    console.log(`\n已写出评测报告：${outPath}`);
  }
}

/** 用保存的图片和提示词重新调用模型，评估不同思考强度 */
async function replay(traces, effort, limit) {
  const need = ['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_NAME'];
  for (const k of need) if (!env[k]) return console.error(`.env 缺少 ${k}，无法 replay`);
  const url = env.MODEL_BASE_URL.replace(/\/+$/, '') + '/chat/completions';
  const maxTokens = Number(env.MODEL_MAX_TOKENS || 80000);
  const timeoutMs = Number(env.MODEL_TIMEOUT_MS || 60000);
  const rows = [];
  const list = traces.filter((t) => t.prompt && t.image?.file && existsSync(join(traceDir, t.image.file))).slice(0, limit || Infinity);
  console.log(`\nreplay: ${list.length} 份，reasoning_effort=${effort}，max_tokens=${maxTokens}`);
  for (const [i, t] of list.entries()) {
    const dataUrl = `data:${t.image.mime || 'image/jpeg'};base64,${readFileSync(join(traceDir, t.image.file)).toString('base64')}`;
    const started = Date.now();
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.MODEL_API_KEY}` },
        body: JSON.stringify({
          model: env.MODEL_NAME,
          temperature: Number(env.MODEL_TEMPERATURE || 0.1),
          max_tokens: maxTokens,
          ...(effort === 'off' ? {} : { reasoning_effort: effort }),
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: t.prompt },
                { type: 'image_url', image_url: { url: dataUrl } },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const content = body.choices?.[0]?.message?.content ?? '';
      const reasoning = body.choices?.[0]?.message?.reasoning_content ?? '';
      let score = NaN;
      let parsed = null;
      try {
        const start = content.indexOf('{');
        const end = content.lastIndexOf('}');
        parsed = JSON.parse(content.slice(start, end + 1));
        if (Array.isArray(parsed.points) && parsed.points.length) {
          score = parsed.points.reduce((s, p) => s + (Number(p.delta) || 0), 0);
        } else {
          score = parsed.score;
        }
      } catch {
        /* 解析失败记 NaN */
      }
      rows.push({
        recordId: t.recordId,
        effort,
        score,
        originalScore: t.verdict?.score ?? null,
        latencyMs: Date.now() - started,
        reasoningTokens: body.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
        completionTokens: body.usage?.completion_tokens ?? 0,
        finishReason: body.choices?.[0]?.finish_reason,
        content,
        ocrText: parsed?.ocr_text ?? null,
        points: parsed?.points ?? null,
        reasons: parsed?.reasons ?? null,
        comment: parsed?.comment ?? null,
        reasoning,
      });
      console.log(`  ${i + 1}/${list.length} #${t.recordId} 分 ${score} ${((Date.now() - started) / 1000).toFixed(1)}s`);
    } catch (e) {
      rows.push({ recordId: t.recordId, effort, error: e.message, latencyMs: Date.now() - started });
      console.log(`  ${i + 1}/${list.length} #${t.recordId} 失败：${e.message}`);
    }
  }
  const out = join(traceDir, `replay-${effort}.jsonl`);
  writeFileSync(out, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const okRows = rows.filter((r) => Number.isFinite(r.score));
  const diffs = okRows.filter((r) => Number.isFinite(r.originalScore)).map((r) => r.score - r.originalScore);
  console.log(`\nreplay 结果：${okRows.length}/${rows.length} 成功，${latencyStats(okRows.map((r) => r))}，平均思考 token ${fmt(avg(okRows.map((r) => r.reasoningTokens)), 0)}`);
  if (diffs.length) {
    console.log(`  与原评分相比：完全一致 ${fmt((diffs.filter((d) => d === 0).length / diffs.length) * 100)}%，平均偏差 ${fmt(avg(diffs), 2)} 分`);
  }
  console.log(`已写出 ${out}`);
}

const traces = loadTraces();
const dbCtx = loadDbContext(traces);
const isEval = Boolean(args.eval || args.matrix || args.ocr || args.scoring);

if (isEval) {
  await evaluateMatrix(traces, dbCtx);
} else {
  const filtered = selectSamples(traces, dbCtx.labels, {
    taskId: Number.isFinite(taskFilter) ? taskFilter : null,
    humanOnly: args['human-only'] === true,
    dedupe: args.dedupe === true,
    limit: args.replay ? Infinity : limitFilter,
  }).map((s) => s.trace);
  summarize(filtered, dbCtx.labels);
  if (args.json) writeDataset(filtered, dbCtx.labels);
  if (args.replay) {
    const effort = args.replay === true ? 'low' : String(args.replay);
    await replay(filtered, effort, limitFilter);
  }
}
