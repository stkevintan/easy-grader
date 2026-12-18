import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../../api/client';
import type { AdminOrg, FlagDef, OrgMember } from '../../api/types';
import { Confirm, Dialog } from '../../dialog';
import { Button, Empty, ErrorText } from '../../ui';
import { LinkBtn, ListPage, Table, Tag, fmtTime, qs } from './common';

type Modal =
  | { kind: 'edit'; org: AdminOrg | null }
  | { kind: 'toggle'; org: AdminOrg }
  | { kind: 'members'; org: AdminOrg }
  | { kind: 'models'; org: AdminOrg };

interface FlagsResp {
  models: string[];
  visionModels: string[];
  ocrTwoPass?: boolean;
  flags: FlagDef[];
}

export function AdminOrgsPage() {
  const qc = useQueryClient();
  const [modal, setModal] = useState<Modal | null>(null);
  const orgs = useQuery({ queryKey: ['admin-orgs'], queryFn: () => api<AdminOrg[]>('GET', '/api/admin/orgs') });
  const flagsQ = useQuery({ queryKey: ['admin-flags'], queryFn: () => api<FlagsResp>('GET', '/api/admin/flags') });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['admin-orgs'] });
    qc.invalidateQueries({ queryKey: ['admin-flags'] });
  };
  const close = () => setModal(null);

  const orgFlag = (orgId: number, key: 'ocr_model' | 'scoring_model') => {
    const def = flagsQ.data?.flags.find((x) => x.key === key);
    return def?.overrides.find((o) => o.scope === 'org' && o.targetId === orgId);
  };
  const models = flagsQ.data?.models ?? ['default'];
  const visionModels = flagsQ.data?.visionModels ?? [];
  const ocrTwoPass = flagsQ.data?.ocrTwoPass ?? true;
  const scoringModels = ocrTwoPass ? models : visionModels;
  const flagsReady = Boolean(flagsQ.data && !flagsQ.isError);

  return (
    <>
      <ListPage
        title="组织"
        toolbar={
          <>
            <span className="text-xs text-slate-500">组织用来按学校/团队发邀请、单独配置识图与评分模型、设功能开关和筛选统计。组织里的人没有额外权限。</span>
            <Button variant="primary" onClick={() => setModal({ kind: 'edit', org: null })}>新建组织</Button>
          </>
        }
        query={orgs}
        rowKey={(o) => o.id}
        empty="还没有组织"
        cols={[
          { title: 'ID', render: (o) => o.id },
          { title: '名称', render: (o) => o.name },
          { title: '说明', render: (o) => o.description || '—', wrap: true },
          { title: '成员', render: (o) => o.memberCount },
          {
            title: '模型配置',
            render: (o) => {
              const ocr = orgFlag(o.id, 'ocr_model');
              const scoring = orgFlag(o.id, 'scoring_model');
              return (
                <div className="flex flex-col text-xs text-slate-600">
                  <span>
                    识图：{ocr ? <span className="font-mono">{String(ocr.value)}</span> : '沿用默认'}
                    {ocr && !ocr.valid && <Tag kind="bad">已失效</Tag>}
                  </span>
                  <span>
                    评分：{scoring ? <span className="font-mono">{String(scoring.value)}</span> : '沿用默认'}
                    {scoring && !scoring.valid && <Tag kind="bad">已失效</Tag>}
                  </span>
                </div>
              );
            },
          },
          { title: '状态', render: (o) => (o.enabled ? <Tag kind="ok">启用</Tag> : <Tag kind="bad">停用</Tag>) },
          { title: '创建时间', render: (o) => fmtTime(o.createdAt) },
          {
            title: '操作',
            render: (o) => (
              <div className="flex gap-3">
                <LinkBtn onClick={() => setModal({ kind: 'models', org: o })}>模型</LinkBtn>
                <LinkBtn onClick={() => setModal({ kind: 'members', org: o })}>成员</LinkBtn>
                <LinkBtn onClick={() => setModal({ kind: 'edit', org: o })}>编辑</LinkBtn>
                <LinkBtn danger={o.enabled} onClick={() => setModal({ kind: 'toggle', org: o })}>{o.enabled ? '停用' : '启用'}</LinkBtn>
              </div>
            ),
          },
        ]}
      />
      {modal?.kind === 'edit' && (
        <Dialog
          title={modal.org ? `编辑组织：${modal.org.name}` : '新建组织'}
          fields={[
            { name: 'name', label: '名称', required: true, maxLength: 100, value: modal.org?.name },
            { name: 'description', label: '说明', maxLength: 500, value: modal.org?.description },
          ]}
          onSubmit={async (v) => {
            const body = { name: String(v.name).trim(), description: String(v.description).trim() };
            if (modal.org) await api('PATCH', `/api/admin/orgs/${modal.org.id}`, body);
            else await api('POST', '/api/admin/orgs', body);
            refresh();
          }}
          onClose={close}
        />
      )}
      {modal?.kind === 'models' &&
        (flagsReady ? (
          <Dialog
            title={`模型配置：${modal.org.name}`}
            fields={[
              {
                name: 'ocrModel',
                label: '识图模型（仅支持视觉）',
                type: 'select',
                value: orgFlag(modal.org.id, 'ocr_model')?.valid ? String(orgFlag(modal.org.id, 'ocr_model')!.value) : '',
                options: [['', '沿用全局默认'], ...visionModels.map((m): [string, string] => [m, m])],
                hint: visionModels.length ? '只列出在「模型」页通过视觉探测的模型' : '暂无通过视觉探测的模型，请先在「模型」页探测',
              },
              {
                name: 'scoringModel',
                label: ocrTwoPass ? '评分模型（纯文本评分）' : '评分模型（单阶段需支持视觉）',
                type: 'select',
                value: orgFlag(modal.org.id, 'scoring_model')?.valid ? String(orgFlag(modal.org.id, 'scoring_model')!.value) : '',
                options: [['', '沿用全局默认'], ...scoringModels.map((m): [string, string] => [m, m])],
              },
            ]}
            submitText="保存"
            onSubmit={async (v) => {
              const orgId = modal.org.id;
              const apply = async (key: 'ocr_model' | 'scoring_model', next: string) => {
                const cur = orgFlag(orgId, key);
                if (next) {
                  await api('PUT', `/api/admin/flags/${key}`, { scope: 'org', targetId: orgId, value: next });
                } else if (cur) {
                  await api('DELETE', `/api/admin/flags/${key}?${qs({ scope: 'org', targetId: orgId })}`);
                }
              };
              await apply('ocr_model', String(v.ocrModel ?? ''));
              await apply('scoring_model', String(v.scoringModel ?? ''));
              refresh();
            }}
            onClose={close}
          />
        ) : (
          <Dialog
            title={`模型配置：${modal.org.name}`}
            extra={flagsQ.isError ? <ErrorText error={flagsQ.error} /> : <Empty text="正在加载模型分配…" />}
            onClose={close}
          />
        ))}
      {modal?.kind === 'toggle' && (
        <Confirm
          title={modal.org.enabled ? '停用组织' : '启用组织'}
          text={
            modal.org.enabled
              ? `停用「${modal.org.name}」后，它的邀请令牌不能再用，组织级功能开关不再生效；成员的账号和数据不受影响。确定？`
              : `确定启用「${modal.org.name}」？`
          }
          onOk={async () => {
            await api('PATCH', `/api/admin/orgs/${modal.org.id}`, { enabled: !modal.org.enabled });
            refresh();
          }}
          onClose={close}
        />
      )}
      {modal?.kind === 'members' && <MembersDialog org={modal.org} onClose={close} />}
    </>
  );
}

function MembersDialog({ org, onClose }: { org: AdminOrg; onClose: () => void }) {
  const navigate = useNavigate();
  const members = useQuery({
    queryKey: ['admin-org-members', org.id],
    queryFn: () => api<OrgMember[]>('GET', `/api/admin/orgs/${org.id}/members`),
  });
  return (
    <Dialog
      title={`成员：${org.name}`}
      extra={
        <div className="flex flex-col gap-2">
          <p className="text-xs text-slate-500">在「用户」页给老师改组织，或生成带这个组织的邀请令牌，注册后自动加入。</p>
          <ErrorText error={members.error} />
          {members.isLoading ? (
            <Empty text="加载中…" />
          ) : (
            <Table
              rows={members.data ?? []}
              rowKey={(m) => m.id}
              empty="还没有成员"
              cols={[
                {
                  title: '用户名',
                  render: (m) => (
                    <span>
                      {m.username} {m.role === 'admin' && <Tag kind="brand">管理员</Tag>}
                      {m.disabled && <Tag kind="bad">已停用</Tag>}
                    </span>
                  ),
                },
                { title: '已评分', render: (m) => m.judged },
                { title: '最近评分', render: (m) => fmtTime(m.lastJudgeAt) },
                { title: '剩余次数', render: (m) => m.credits },
                {
                  title: '',
                  render: (m) => (
                    <LinkBtn
                      onClick={() => {
                        onClose();
                        navigate(`/admin/records?userId=${m.id}`);
                      }}
                    >
                      评分记录
                    </LinkBtn>
                  ),
                },
              ]}
            />
          )}
        </div>
      }
      onClose={onClose}
    />
  );
}
