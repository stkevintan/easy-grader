import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib = require('../scripts/bench-lib.cjs') as BenchLib;

interface BenchLib {
  parseArgs: (argv: string[]) => Record<string, string | boolean>;
  parseMatrix: (
    args: Record<string, string | boolean>,
    defaultPair?: { ocr?: string; scoring?: string },
  ) => { ocr: string; scoring: string; label: string }[];
  resolveProfileConfig: (
    name: string,
    baseModel: Record<string, unknown>,
    envProfiles?: Record<string, Record<string, unknown>>,
    dbProfiles?: Map<string, Record<string, unknown>>,
  ) => Record<string, unknown>;
  selectSamples: (
    traces: Record<string, unknown>[],
    labels: Map<number, Record<string, unknown>>,
    opts?: {
      taskId?: number | null;
      humanOnly?: boolean;
      dedupe?: boolean;
      limit?: number;
      hasImage?: (t: Record<string, unknown>) => boolean;
    },
  ) => { trace: Record<string, unknown>; label: Record<string, unknown> | null; taskId: number | null }[];
  summarizeEvalRun: (pairLabel: string, rows: Record<string, unknown>[]) => Record<string, unknown>;
  formatComparisonTable: (summaries: Record<string, unknown>[]) => string;
}

describe('bench-lib 离线评测工具逻辑', () => {
  it('parseArgs 支持布尔开关、--no-* 取反与键值参数', () => {
    expect(
      lib.parseArgs(['--eval', '--no-human-only', '--task=3', '--matrix=qwen-4:qwen-4,qwen-4:default', '--dedupe=false']),
    ).toEqual({
      eval: true,
      'human-only': false,
      task: '3',
      matrix: 'qwen-4:qwen-4,qwen-4:default',
      dedupe: false,
    });
  });

  it('parseMatrix 支持多组合、-> 分隔符、单名简写与默认回退', () => {
    expect(lib.parseMatrix({ matrix: 'qwen-4:qwen-4, qwen-4->default, fast' })).toEqual([
      { ocr: 'qwen-4', scoring: 'qwen-4', label: 'qwen-4 -> qwen-4' },
      { ocr: 'qwen-4', scoring: 'default', label: 'qwen-4 -> default' },
      { ocr: 'fast', scoring: 'fast', label: 'fast -> fast' },
    ]);
    expect(lib.parseMatrix({ scoring: 'default' }, { ocr: 'qwen-4', scoring: 'qwen-4' })).toEqual([
      { ocr: 'qwen-4', scoring: 'default', label: 'qwen-4 -> default' },
    ]);
    expect(lib.parseMatrix({}, { ocr: 'qwen-4', scoring: 'qwen-4' })).toEqual([
      { ocr: 'qwen-4', scoring: 'qwen-4', label: 'qwen-4 -> qwen-4' },
    ]);
  });

  it('selectSamples 按 taskId、人工确认与 (taskId, imageSha256) 去重，优先最新 confirmedAt 且已确认优先于未确认', () => {
    const traces = [
      { recordId: 1, task: { id: 3 }, image: { sha256: 'sha-a', file: '1.jpg' } }, // 旧 recordId，但重新确认时间最新
      { recordId: 2, task: { id: 3 }, image: { sha256: 'sha-a', file: '2.jpg' } }, // 新 recordId，确认时间较早
      { recordId: 3, task: { id: 3 }, image: { sha256: 'sha-b', file: '3.jpg' } }, // 自动提交，应被 humanOnly 过滤
      { recordId: 4, task: { id: 2 }, image: { sha256: 'sha-a', file: '4.jpg' } }, // 不同 taskId
      { recordId: 5, task: { id: 3 }, image: { sha256: 'sha-a', file: '5.jpg' } }, // 更新但未确认
    ];
    const labels = new Map<number, Record<string, unknown>>([
      [1, { taskId: 3, imageSha256: 'sha-a', finalScore: 2, autoSubmitted: false, confirmedAt: '2026-12-20T10:00:00Z' }],
      [2, { taskId: 3, imageSha256: 'sha-a', finalScore: 1, autoSubmitted: false, confirmedAt: '2026-12-19T10:00:00Z' }],
      [3, { taskId: 3, imageSha256: 'sha-b', finalScore: 2, autoSubmitted: true, confirmedAt: '2026-12-19T10:00:00Z' }],
      [4, { taskId: 2, imageSha256: 'sha-a', finalScore: 4, autoSubmitted: false, confirmedAt: '2026-12-19T10:00:00Z' }],
      [5, { taskId: 3, imageSha256: 'sha-a', finalScore: null, autoSubmitted: false, confirmedAt: null }],
    ]);

    const humanSelected = lib.selectSamples(traces, labels, { taskId: 3, humanOnly: true, dedupe: true });
    expect(humanSelected.map((s) => s.trace.recordId)).toEqual([1]);

    // 关闭 humanOnly 时，未确认的新记录 (#5) 也不得覆盖已确认记录 (#1)
    const allSelected = lib.selectSamples(traces, labels, { taskId: 3, humanOnly: false, dedupe: true });
    expect(allSelected.map((s) => s.trace.recordId)).toEqual([1, 3]);
  });

  it('resolveProfileConfig 按 base -> env -> db 覆盖并规范化 baseUrl 与 sampleCount', () => {
    const base = {
      name: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/',
      apiKey: 'env-key',
      temperature: 0.1,
      maxTokens: 32000,
      reasoningEffort: 'none',
      sampleCount: 1,
      timeoutMs: 60000,
    };
    const dbProfiles = new Map<string, Record<string, unknown>>([
      ['qwen-4', { model: 'qwen4-max', baseUrl: 'https://maas.example/v1///', apiKey: 'db-key', maxTokens: 8000, sampleCount: null }],
    ]);
    const resolved = lib.resolveProfileConfig('qwen-4', base, {}, dbProfiles);
    expect(resolved).toMatchObject({
      name: 'qwen4-max',
      baseUrl: 'https://maas.example/v1',
      apiKey: 'db-key',
      maxTokens: 8000,
      sampleCount: 1,
    });
  });

  it('summarizeEvalRun 与 formatComparisonTable 准确统计精度、耗时、Cache 与错题明细', () => {
    const summary = lib.summarizeEvalRun('qwen-4 -> qwen-4', [
      { recordId: 10, taskId: 3, gt: 2, pred: 2, diff: 0, totalMs: 4000, ocrMs: 1400, scoreMs: 2600, scoreOutTok: 180, ocrCached: 512, scoreCached: 0 },
      { recordId: 11, taskId: 3, gt: 1, pred: 2, diff: 1, totalMs: 5000, ocrMs: 1600, scoreMs: 3400, scoreOutTok: 200, ocrCached: 512, scoreCached: 512 },
      { recordId: 12, taskId: 3, gt: 2, pred: NaN, diff: null, totalMs: 1000, error: 'timeout' },
    ]) as {
      exactCount: number;
      labeledCount: number;
      errorCount: number;
      mae: number;
      bias: number;
      ocrCache: { hits: number; total: number };
      scoreCache: { hits: number; total: number };
      mismatches: { recordId: number }[];
    };

    expect(summary.exactCount).toBe(1);
    expect(summary.labeledCount).toBe(2);
    expect(summary.errorCount).toBe(1);
    expect(summary.mae).toBeCloseTo(0.5, 5);
    expect(summary.bias).toBeCloseTo(0.5, 5);
    expect(summary.ocrCache).toMatchObject({ hits: 2, total: 2 });
    expect(summary.scoreCache).toMatchObject({ hits: 1, total: 2 });
    expect(summary.mismatches.map((m) => m.recordId)).toEqual([11, 12]);

    const table = lib.formatComparisonTable([summary]);
    expect(table).toContain('| qwen-4 -> qwen-4 (err:1) | 1/2 (50.0%) | 100.0% | 0.500 | +0.50 |');
    expect(table).toContain('| 2/2 / 1/2 |');
    for (const line of table.split('\n')) {
      expect(line.split('|').length - 2).toBe(10);
    }
  });

  it('CLI 端到端冒烟：--help 与本地 trace/db 汇总导出正常', () => {
    const script = resolve(__dirname, '../scripts/bench.mjs');
    const helpOut = execFileSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
    expect(helpOut).toContain('--matrix=');

    // 空格传参（--task 3）不应被静默强转为 task=1，应报错退出
    expect(() => execFileSync(process.execPath, [script, '--task', '3'], { stdio: 'pipe' })).toThrow();

    const dir = mkdtempSync(join(tmpdir(), 'eg-bench-'));
    try {
      const dbFile = join(dir, 'app.db');
      const db = new Database(dbFile);
      db.exec(`
        CREATE TABLE tasks (id INTEGER PRIMARY KEY, exam TEXT, question TEXT, majorInput TEXT, rubricPoints TEXT);
        CREATE TABLE judge_records (
          id INTEGER PRIMARY KEY, taskId INTEGER, imageSha256 TEXT, aiScore REAL, finalScore REAL,
          autoSubmitted INTEGER, confirmedAt TEXT, correctionReason TEXT, correctionNote TEXT
        );
        INSERT INTO judge_records VALUES (42, 3, 'abc123', 2, 2, 0, '2026-12-28', NULL, '');
      `);
      db.close();

      writeFileSync(
        join(dir, '42-abc123.json'),
        JSON.stringify({
          recordId: 42,
          promptVersion: 8,
          task: { id: 3, maxScore: 3 },
          image: { file: '42-abc123.jpg', sha256: 'abc123', mime: 'image/jpeg' },
          modelConfig: { reasoningEffort: 'none' },
          latencyMs: 4200,
          response: { usage: { completionTokens: 180, reasoningTokens: 0 } },
          verdict: { score: 2, confidence: 0.95, ocrText: '译文', reasons: [], comment: 'ok' },
        }),
      );
      const outJsonl = join(dir, 'out.jsonl');
      const stdout = execFileSync(
        process.execPath,
        [script, `--dir=${dir}`, `--db=${dbFile}`, '--task=3', '--human-only', '--json', `--out=${outJsonl}`],
        { encoding: 'utf8' },
      );
      expect(stdout).toContain('trace 总数 1：成功 1，失败 0');
      expect(stdout).toContain('完全一致 100.0%');
      const exported = JSON.parse(readFileSync(outJsonl, 'utf8').trim()) as { recordId: number; taskId: number; finalScore: number };
      expect(exported).toMatchObject({ recordId: 42, taskId: 3, finalScore: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
