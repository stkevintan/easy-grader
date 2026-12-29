import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordsPage } from './pages/records';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const sampleRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 101,
  gradingId: 'grd_101',
  userId: 2,
  username: 'teacher1',
  taskId: 11,
  examTitle: '期中语文',
  questionNo: '2',
  platformHost: 'a.example',
  maxScore: 6,
  status: 'done',
  score: 4,
  aiScore: 4,
  finalScore: 5,
  modifiedScore: 5,
  confidence: 0.9,
  autoSubmitted: true,
  isAuto: true,
  hasImage: true,
  model: 'qwen4',
  modelProfile: 'default',
  latencyMs: 1800,
  error: '',
  charged: true,
  createdAt: '2026-12-29 01:00:00',
  confirmedAt: '2026-12-29 01:01:00',
  ...overrides,
});

function renderPage(role: 'admin' | 'user' = 'admin') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['me'], { id: role === 'admin' ? 1 : 2, username: role === 'admin' ? 'admin' : 'teacher1', role, credits: 10, createdAt: '' });
  const router = createMemoryRouter([{ path: '/records', element: <RecordsPage /> }], {
    initialEntries: ['/records'],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('RecordsPage 统一评分记录（原图预览、筛选、多重排序与角色视图）', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/admin/orgs')) return json(200, []);
      if (url.startsWith('/api/records/filters')) {
        return json(200, {
          examTitles: ['期中语文', '期末数学'],
          questionNos: ['1', '2', '10'],
          users: [{ id: 2, username: 'teacher1' }],
        });
      }
      if (url.endsWith('/image')) {
        return new Response('fake-image', {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.startsWith('/api/records?')) {
        return json(200, {
          items: [sampleRecord(), sampleRecord({ id: 102, gradingId: 'grd_102', hasImage: false, autoSubmitted: false, isAuto: false, questionNo: '10' })],
          total: 2,
          page: 1,
          pageSize: 20,
        });
      }
      return json(404, { message: 'not found' });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('IntersectionObserver', undefined);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-record-image');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('加载原图缩略图、提供详情链接，并支持点击弹出原图预览与按真实格式下载', async () => {
    renderPage('admin');
    const img = await screen.findByAltText('记录 #101 原始图片');
    expect(img).toHaveAttribute('src', 'blob:mock-record-image');
    expect(screen.getAllByRole('link', { name: '详情' })[0]).toHaveAttribute('href', '/records/grd_101');

    await userEvent.click(img.closest('button')!);
    expect(await screen.findByText(/原始图片 · #101/)).toBeInTheDocument();
    expect(screen.getByText('下载原图')).toHaveAttribute('download', 'record-101.png');
  });

  it('管理员看到用户筛选器，普通教师不显示用户与组织筛选器', async () => {
    renderPage('user');
    await screen.findByAltText('记录 #101 原始图片');
    expect(screen.queryByLabelText('按用户筛选')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('按组织筛选')).not.toBeInTheDocument();
  });

  it('支持按考试名、第几题、状态、自动提交与用户筛选', async () => {
    renderPage('admin');
    await screen.findByAltText('记录 #101 原始图片');

    await userEvent.selectOptions(screen.getByLabelText('按用户筛选'), '2');
    await userEvent.selectOptions(screen.getByLabelText('按考试名筛选'), '期中语文');
    await userEvent.selectOptions(screen.getByLabelText('按第几题筛选'), '2');
    await userEvent.selectOptions(screen.getByLabelText('按状态筛选'), 'done');
    await userEvent.selectOptions(screen.getByLabelText('按自动提交筛选'), 'true');

    await waitFor(() => {
      const recordCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/records?'));
      const last = recordCalls[recordCalls.length - 1];
      expect(last).toContain('userId=2');
      expect(last).toContain('examTitle=%E6%9C%9F%E4%B8%AD%E8%AF%AD%E6%96%87');
      expect(last).toContain('questionNo=2');
      expect(last).toContain('status=done');
      expect(last).toContain('autoSubmitted=true');
    });
  });

  it('支持表头点击与 Shift+点击叠加多重排序', async () => {
    renderPage('admin');
    await screen.findByAltText('记录 #101 原始图片');

    await userEvent.click(screen.getByRole('button', { name: /考试/ }));
    fireEvent.click(screen.getByRole('button', { name: /第几题/ }), { shiftKey: true });

    await waitFor(() => {
      const recordCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/records?'));
      const last = recordCalls[recordCalls.length - 1];
      expect(last).toContain('sort=examTitle%3Adesc%2CquestionNo%3Adesc');
    });

    await userEvent.click(screen.getAllByRole('button', { name: /↓ 降序/ })[0]);
    await waitFor(() => {
      const recordCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/records?'));
      const last = recordCalls[recordCalls.length - 1];
      expect(last).toContain('sort=examTitle%3Aasc%2CquestionNo%3Adesc');
    });
  });

  it('翻到第 2 页后不会因 SearchBox 防抖弹回第 1 页，且清空筛选可彻底清空搜索词', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/admin/orgs')) return json(200, []);
      if (url.startsWith('/api/records/filters')) {
        return json(200, {
          examTitles: ['期中语文'],
          questionNos: ['2'],
          users: [{ id: 2, username: 'teacher1' }],
        });
      }
      if (url.endsWith('/image')) {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.startsWith('/api/records?')) {
        return json(200, { items: [sampleRecord()], total: 45 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    renderPage('admin');
    await screen.findByAltText('记录 #101 原始图片');

    // 1) 翻到第 2 页并等待超过 300ms 防抖时间，仍停留在 page=2
    await userEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => {
      const recordCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/records?'));
      expect(recordCalls[recordCalls.length - 1]).toContain('page=2');
    });
    await new Promise((r) => setTimeout(r, 400));
    {
      const recordCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/records?'));
      expect(recordCalls[recordCalls.length - 1]).toContain('page=2');
    }

    // 2) 输入搜索词 -> 点击「清空筛选」-> 等待超过 300ms，输入框为空且最后一次请求不含 q=
    const input = screen.getByPlaceholderText(/搜用户/);
    await userEvent.type(input, '期中');
    await waitFor(() => {
      const recordCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/records?'));
      expect(recordCalls[recordCalls.length - 1]).toContain('q=%E6%9C%9F%E4%B8%AD');
    });

    await userEvent.click(screen.getByRole('button', { name: '清空筛选' }));
    await new Promise((r) => setTimeout(r, 400));
    expect((screen.getByPlaceholderText(/搜用户/) as HTMLInputElement).value).toBe('');
    const finalCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/records?'));
    expect(finalCalls[finalCalls.length - 1]).not.toContain('q=');
  });
});
