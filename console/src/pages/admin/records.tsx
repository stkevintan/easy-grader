import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api } from '../../api/client';
import type { LedgerItem, Page } from '../../api/types';
import { Button, ledgerReason } from '../../ui';
import { LinkBtn, ListPage, Tag, fmtTime, qs } from './common';

export function AdminLedgerPage() {
  const [params] = useSearchParams();
  return <AdminLedgerList key={params.get('userId') ?? ''} />;
}

function AdminLedgerList() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const userId = params.get('userId');
  const [page, setPage] = useState(1);
  const ledger = useQuery({
    queryKey: ['admin-ledger', page, userId],
    queryFn: () => api<Page<LedgerItem>>('GET', `/api/admin/ledger?${qs({ page, userId })}`),
  });
  return (
    <ListPage
      title={userId ? `额度流水（用户 #${userId}）` : '额度流水'}
      toolbar={userId ? <Button onClick={() => { setPage(1); navigate('/admin/ledger'); }}>查看全部</Button> : undefined}
      query={ledger}
      rowKey={(l) => l.id}
      page={page}
      onPage={setPage}
      cols={[
        { title: 'ID', render: (l) => l.id },
        { title: '时间', render: (l) => fmtTime(l.createdAt) },
        { title: '用户 ID', render: (l) => <LinkBtn onClick={() => { setPage(1); navigate(`/admin/ledger?userId=${l.userId}`); }}>{String(l.userId)}</LinkBtn> },
        { title: '类型', render: (l) => <Tag kind={l.delta > 0 ? 'ok' : undefined}>{ledgerReason(l.reason)}</Tag> },
        { title: '变动', render: (l) => <span className={l.delta > 0 ? 'text-green-600' : 'text-red-600'}>{l.delta > 0 ? `+${l.delta}` : l.delta}</span> },
        { title: '余额', render: (l) => l.balanceAfter },
        { title: '备注', render: (l) => l.note || '—', wrap: true },
      ]}
    />
  );
}
