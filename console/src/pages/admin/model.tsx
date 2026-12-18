import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import type { AdminModelInfo, AdminModelProfile, FlagDef } from '../../api/types';
import { Dialog, type DialogField } from '../../dialog';
import { Button, Card, Empty, ErrorText } from '../../ui';
import { LinkBtn, Table, Tag, fmtNum, type Column } from './common';

const EFFORT_OPTIONS: [string, string][] = [
  ['', '不传（用服务商默认）'],
  ['none', 'none'],
  ['minimal', 'minimal'],
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
];

const fmtTime = (s: string | null) => (s ? new Date(s).toLocaleString('zh-CN', { hour12: false }) : '—');

interface FlagsResp {
  models: string[];
  visionModels: string[];
  ocrTwoPass?: boolean;
  flags: FlagDef[];
}

/** 编辑/新增一个模型的字段；新增时第一项是模型标识 */
function fieldsFor(p: AdminModelProfile | null): DialogField[] {
  const base: DialogField[] = p
    ? []
    : [
        {
          name: 'name',
          label: '模型标识（供全局、组织或用户选择）',
          required: true,
          maxLength: 40,
          placeholder: '如 qwen-vl-ocr 或 deepseek-v3',
          hint: '字母、数字、下划线、点、短横线；default 是默认模型，不用新建',
        },
      ];
  return [
    ...base,
    { name: 'model', label: '模型名', value: p?.model ?? '', required: true, maxLength: 100, placeholder: 'qwen-vl-ocr / deepseek-chat' },
    { name: 'baseUrl', label: '接口地址', value: p?.baseUrl ?? '', required: true, maxLength: 300, placeholder: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    {
      name: 'apiKey',
      label: 'API Key',
      type: 'password',
      value: '',
      maxLength: 400,
      placeholder: p?.apiKeyConfigured ? '已配置，留空保持原值' : '还没有配置',
      hint: '只写不读；留空表示不改，填 - 可以清掉、退回环境变量',
    },
    {
      name: 'reasoningEffort',
      label: '思考强度',
      type: 'select',
      value: p?.params.reasoningEffort ?? '',
      options: EFFORT_OPTIONS,
      hint: '识图模型建议设为 none（更快且不浪费推理额度）',
    },
    { name: 'sampleCount', label: '并行采样次数（1–5，评分阶段生效）', type: 'number', value: p?.params.sampleCount ?? 1, min: 1, max: 5 },
    { name: 'maxTokens', label: '单次最大输出 token', type: 'number', value: p?.params.maxTokens ?? 8000, min: 256, max: 200000 },
    { name: 'temperature', label: '温度（0–2）', type: 'number', value: p?.params.temperature ?? 0.1, min: 0, max: 2, step: 0.1 },
    { name: 'timeoutMs', label: '超时（毫秒，最多 120000）', type: 'number', value: p?.params.timeoutMs ?? 60000, min: 1000, max: 120000 },
  ];
}

type Modal =
  | { kind: 'edit'; profile: AdminModelProfile | null }
  | { kind: 'delete'; profile: AdminModelProfile };

export function AdminModelPage() {
  const qc = useQueryClient();
  const [modal, setModal] = useState<Modal | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [testing, setTesting] = useState('');
  const [savingDefaults, setSavingDefaults] = useState(false);

  const q = useQuery({
    queryKey: ['admin-model'],
    queryFn: () => api<AdminModelInfo>('GET', '/api/admin/model'),
  });
  const flagsQ = useQuery({
    queryKey: ['admin-flags'],
    queryFn: () => api<FlagsResp>('GET', '/api/admin/flags'),
  });
  const d = q.data;
  const f = flagsQ.data;
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['admin-model'] });
    qc.invalidateQueries({ queryKey: ['admin-flags'] });
  };

  const globalFlagValue = (key: string): string => {
    const def = f?.flags.find((x) => x.key === key);
    const g = def?.overrides.find((o) => o.scope === 'global' && o.valid);
    return String(g ? g.value : def?.default ?? 'default');
  };

  const currentOcrDefault = globalFlagValue('ocr_model');
  const currentScoringDefault = globalFlagValue('scoring_model');
  const [ocrDraft, setOcrDraft] = useState(currentOcrDefault);
  const [scoringDraft, setScoringDraft] = useState(currentScoringDefault);

  useEffect(() => {
    setOcrDraft(currentOcrDefault);
    setScoringDraft(currentScoringDefault);
  }, [currentOcrDefault, currentScoringDefault]);

  const visionModels = f?.visionModels ?? d?.profiles.filter((p) => p.vision.ok).map((p) => p.name) ?? [];
  const allModels = f?.models ?? d?.profiles.map((p) => p.name) ?? ['default'];
  const ocrTwoPass = f?.ocrTwoPass ?? d?.fixed.ocrTwoPass ?? true;
  const scoringModels = ocrTwoPass ? allModels : visionModels;
  const effectiveOcrVisionOk = visionModels.includes(currentOcrDefault);
  const flagsReady = Boolean(f && !flagsQ.isError);

  const saveDefaults = async () => {
    setError(null);
    setNotice('');
    if (!flagsReady) return;
    if (!visionModels.includes(ocrDraft)) {
      setError(new Error('识图模型只能选择已通过视觉探测的模型'));
      return;
    }
    if (!scoringModels.includes(scoringDraft)) {
      setError(new Error(ocrTwoPass ? '请选择有效的评分模型' : '单阶段模式（OCR_TWO_PASS=false）下评分模型必须支持视觉'));
      return;
    }
    setSavingDefaults(true);
    try {
      await api('PUT', '/api/admin/flags/ocr_model', { scope: 'global', value: ocrDraft });
      await api('PUT', '/api/admin/flags/scoring_model', { scope: 'global', value: scoringDraft });
      await refresh();
      setNotice(`已更新全局默认分配：识图「${ocrDraft}」，评分「${scoringDraft}」`);
    } catch (e) {
      setError(e);
    } finally {
      setSavingDefaults(false);
    }
  };

  const submit = async (values: Record<string, string | boolean>) => {
    if (!modal || modal.kind !== 'edit') return false;
    const p = modal.profile;
    const name = p?.name ?? String(values.name ?? '').trim();
    if (!name) throw new Error('模型标识不能为空');
    const body: Record<string, string | number | boolean> = {
      model: String(values.model).trim(),
      baseUrl: String(values.baseUrl).trim(),
      sampleCount: Number(values.sampleCount),
      maxTokens: Number(values.maxTokens),
      reasoningEffort: String(values.reasoningEffort),
      temperature: Number(values.temperature),
      timeoutMs: Number(values.timeoutMs),
    };
    const key = String(values.apiKey ?? '').trim();
    if (key === '-') body.apiKey = '';
    else if (key) body.apiKey = key;
    setError(null);
    setNotice('');
    const res = await api<AdminModelInfo>('PUT', `/api/admin/model/${encodeURIComponent(name)}`, body);
    await refresh();
    const saved = res.profiles.find((x) => x.name === name);
    const cap = saved?.vision.ok ? '支持识图与评分' : '仅支持文本（可用于评分，不可用于识图）';
    setNotice(p ? `已保存「${name}」：${cap}` : `已新增「${name}」：${cap}`);
    setModal(null);
  };

  const test = async (p: AdminModelProfile) => {
    setError(null);
    setNotice('');
    setTesting(p.name);
    try {
      const r = await api<AdminModelProfile>('POST', `/api/admin/model/${encodeURIComponent(p.name)}/test`);
      await refresh();
      setNotice(r.vision.ok ? `「${p.name}」支持识图（${fmtTime(r.vision.checkedAt)}）` : `「${p.name}」仅支持文本：${r.vision.error}`);
    } catch (e) {
      setError(e);
    } finally {
      setTesting('');
    }
  };

  const remove = async (p: AdminModelProfile) => {
    await api('DELETE', `/api/admin/model/${encodeURIComponent(p.name)}`);
    await refresh();
  };

  const reset = async (p: AdminModelProfile) => {
    await api('POST', `/api/admin/model/${encodeURIComponent(p.name)}/reset`);
    await refresh();
    setNotice(`「${p.name}」已恢复为环境变量`);
  };

  const cols: Column<AdminModelProfile>[] = [
    {
      title: '标识',
      render: (p) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-mono text-xs">{p.name}</span>
          <div className="flex flex-wrap gap-1">
            {p.name === 'default' && <Tag kind="brand">默认</Tag>}
            {p.envBacked && <Tag>环境变量</Tag>}
          </div>
        </div>
      ),
    },
    {
      title: '模型',
      render: (p) => <span className="font-mono text-xs">{p.model || '(未设置)'}</span>,
    },
    {
      title: '能力',
      render: (p) =>
        p.vision.ok ? (
          <Tag kind="ok">支持识图</Tag>
        ) : p.vision.checkedAt ? (
          <span title={p.vision.error}>
            <Tag>仅文本</Tag>
          </span>
        ) : (
          <Tag kind="warn">未探测</Tag>
        ),
    },
    {
      title: '参数',
      render: (p) => (
        <span className="text-xs text-slate-500">
          采样 {p.params.sampleCount} · token {p.params.maxTokens} · 思考 {p.params.reasoningEffort || '默认'}
        </span>
      ),
    },
    { title: '更新时间', render: (p) => <span className="text-xs">{fmtTime(p.updated.at)}</span> },
    {
      title: '操作',
      render: (p) => (
        <div className="flex flex-wrap gap-2">
          <LinkBtn onClick={() => setModal({ kind: 'edit', profile: p })}>编辑</LinkBtn>
          <LinkBtn onClick={() => test(p)}>{testing === p.name ? '探测中…' : '探测视觉'}</LinkBtn>
          {p.overrides.length > 0 && <LinkBtn onClick={() => reset(p)}>恢复环境变量</LinkBtn>}
          {p.name !== 'default' && !p.envBacked && (
            <LinkBtn danger onClick={() => setModal({ kind: 'delete', profile: p })}>删除</LinkBtn>
          )}
        </div>
      ),
    },
  ];

  const usageCols: Column<AdminModelInfo['usage'][number]>[] = [
    { title: '模型', render: (r) => <span className="font-mono text-xs">{r.model}</span> },
    { title: '评分次数', render: (r) => r.total },
    { title: '成功', render: (r) => r.done },
    { title: '失败', render: (r) => (r.failed ? <Tag kind="bad">{r.failed}</Tag> : 0) },
    { title: '平均延迟', render: (r) => (r.avgLatencyMs ? `${fmtNum(r.avgLatencyMs, 0)} ms` : '—') },
  ];

  return (
    <div className="flex flex-col gap-3">
      <h1 className="text-lg font-semibold">模型</h1>
      <p className="text-sm text-slate-500">
        这里维护可用的模型池，并为全局默认分别指定<b>识图模型</b>（答卷与题目识图，仅可选支持视觉的模型）和<b>评分模型</b>（纯文本评分，可选任意模型）。密钥只写不读。
      </p>
      {d && !d.profiles.find((p) => p.name === 'default')?.ready && (
        <p className="text-sm text-amber-600">
          <Tag kind="warn">默认模型不可用</Tag> 没配 API Key（或模型名/地址缺项），评分会走 mock，分数是假的。
        </p>
      )}
      {d && f && !effectiveOcrVisionOk && (
        <p className="text-sm text-amber-600">
          <Tag kind="warn">识图模型未校验</Tag> 当前全局默认识图模型「{currentOcrDefault}」尚未通过视觉探测，请点击「探测视觉」或切换为支持识图的模型。
        </p>
      )}
      {notice && <p className="text-sm text-green-600">{notice}</p>}
      <ErrorText error={error} />
      <ErrorText error={q.error} />
      <ErrorText error={flagsQ.error} />
      {q.isLoading && <Empty text="加载中…" />}
      {d && (
        <>
          <Card>
            <h2 className="mb-2 font-medium">全局默认分配</h2>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-xs text-slate-600">
                <span>识图模型（仅支持视觉）</span>
                <select
                  className="rounded border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                  disabled={!flagsReady}
                  value={visionModels.includes(ocrDraft) ? ocrDraft : ''}
                  onChange={(e) => setOcrDraft(e.target.value)}
                >
                  {!visionModels.includes(ocrDraft) && <option value="">（请选择支持识图的模型）</option>}
                  {visionModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs text-slate-600">
                <span>{ocrTwoPass ? '评分模型（纯文本评分）' : '评分模型（单阶段需支持视觉）'}</span>
                <select
                  className="rounded border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                  disabled={!flagsReady}
                  value={scoringModels.includes(scoringDraft) ? scoringDraft : ''}
                  onChange={(e) => setScoringDraft(e.target.value)}
                >
                  {!scoringModels.includes(scoringDraft) && <option value="">（请选择支持视觉的模型）</option>}
                  {scoringModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
              <Button
                variant="primary"
                disabled={!flagsReady || savingDefaults || !visionModels.includes(ocrDraft) || !scoringModels.includes(scoringDraft)}
                onClick={saveDefaults}
              >
                {savingDefaults ? '保存中…' : flagsQ.isLoading ? '加载分配中…' : '保存默认分配'}
              </Button>
            </div>
            <p className="mt-2 text-xs text-slate-500">
              各组织（Team）可到「组织」页单独指定识图和评分模型；按用户或按比例灰度可在「功能开关」页配置。
            </p>
          </Card>

          <Card>
            <div className="mb-2 flex items-center gap-2">
              <h2 className="font-medium">模型池</h2>
              <span className="flex-1" />
              <Button onClick={() => setModal({ kind: 'edit', profile: null })}>新增模型</Button>
            </div>
            <Table rows={d.profiles} rowKey={(p) => p.name} cols={cols} />
            {d.profiles.some((p) => !p.vision.ok && p.vision.error) && (
              <ul className="mt-2 list-disc pl-5 text-xs text-slate-500">
                {d.profiles
                  .filter((p) => !p.vision.ok && p.vision.error)
                  .map((p) => (
                    <li key={p.name}>
                      {p.name}（仅文本）：{p.vision.error}
                    </li>
                  ))}
              </ul>
            )}
          </Card>

          <Card>
            <h2 className="mb-2 font-medium">近 7 天各模型评分</h2>
            <Table rows={d.usage} rowKey={(r) => r.model} cols={usageCols} empty="近 7 天还没有评分记录" />
          </Card>

          <p className="text-xs text-slate-500">
            两阶段（识图 + 评分）{d.fixed.ocrTwoPass ? '开' : '关'}；单张图片上限 {(d.fixed.maxImageBytes / 1024 / 1024).toFixed(1)} MB；重试{' '}
            {d.fixed.maxRetries} 次、首次等待 {d.fixed.retryDelayMs} ms（这三项只能在环境变量里改）。
          </p>
        </>
      )}

      {modal?.kind === 'edit' && (
        <Dialog
          title={modal.profile ? `编辑模型「${modal.profile.name}」` : '新增模型'}
          fields={fieldsFor(modal.profile)}
          submitText="保存并探测"
          onSubmit={submit}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'delete' && (
        <Dialog
          title={`删除模型「${modal.profile.name}」`}
          submitText="删除"
          extra={<p className="text-sm">用到这个模型的识图/评分分配会退回 default。这个操作不影响已经评过的记录。</p>}
          onSubmit={async () => {
            await remove(modal.profile);
            setModal(null);
          }}
          onClose={() => setModal(null)}
        />
      )}
    </div>
  );
}
