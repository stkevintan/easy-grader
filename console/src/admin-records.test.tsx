import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminRecordsPage } from './pages/admin/records';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const sampleRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 101,
  userId: 2,
  username: 'teacher1',
  examTitle: '期中语文',
  questionNo: '2',
  platformHost: 'a.example',
  maxScore: 6,
  status: 'done',
  aiScore: 4,
  finalScore: 5,
  confidence: 0.9,
  autoSubmitted: true,
  hasImage: true,
  model: 'qwen4',
  modelProfile: 'default',
  latencyMs: 1800,
  error: '',
  createdAt: '2026-12-29 01:00:00',
  ...overrides,
});

function renderPage() {
  const router = createMemoryRouter([{ path: '/admin/records', element: <AdminRecordsPage /> }], {
    initialEntries: ['/admin/records'],
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('AdminRecordsPage 原图预览、筛选与多重排序', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/admin/orgs')) return json(200, []);
      if (url.startsWith('/api/admin/records/filters')) {
        return json(200, { examTitles: ['期中语文', '期末数学'], questionNos: ['1', '2', '10'] });
      }
      if (url.endsWith('/image')) {
        return new Response(new Blob(['fake-image'], { type: 'image/png' }), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.startsWith('/api/admin/records?')) {
        return json(200, {
          items: [sampleRecord(), sampleRecord({ id: 102, hasImage: false, autoSubmitted: false, questionNo: '10' })],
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

  it('加载原图缩略图并支持点击弹出原图预览窗', async () => {
    renderPage();
    const img = await screen.findByAltText('记录 #101 原始图片');
    expect(img).toHaveAttribute('src', 'blob:mock-record-image');
    expect(screen.getByText('无原图')).toBeInTheDocument();

    await userEvent.click(img.closest('button')!);
    expect(await screen.findByAltText('记录 #101 原始答卷')).toBeInTheDocument();
    expect(screen.getByText('下载原图')).toBeInTheDocument();
  });

  it('支持按考试名、第几题、状态、自动提交筛选', async () => {
    renderPage();
    await screen.findByAltText('记录 #101 原始图片');

    await userEvent.selectOptions(screen.getByLabelText('按考试名筛选'), '期中语文');
    await userEvent.selectOptions(screen.getByLabelText('按第几题筛选'), '2');
    await userEvent.selectOptions(screen.getByLabelText('按状态筛选'), 'done');
    await userEvent.selectOptions(screen.getByLabelText('按自动提交筛选'), 'true');

    await waitFor(() => {
      const recordCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/admin/records?'));
      const last = recordCalls[recordCalls.length - 1];
      expect(last).toContain('examTitle=%E6%9C%9F%E4%B8%AD%E8%AF%AD%E6%96%87');
      expect(last).toContain('questionNo=2');
      expect(last).toContain('status=done');
      expect(last).toContain('autoSubmitted=true');
    });
  });

  it('支持表头点击与 Shift+点击叠加多重排序', async () => {
    renderPage();
    await screen.findByAltText('记录 #101 原始图片');

    // 点击「考试」列头：切换为 examTitle:desc
    await userEvent.click(screen.getByRole('button', { name: /考试/ }));
    // 按住 Shift 点击「第几题」列头：叠加 questionNo:desc
    fireEvent.click(screen.getByRole('button', { name: /第几题/ }), { shiftKey: true });

    await waitFor(() => {
      const recordCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/admin/records?'));
      const last = recordCalls[recordCalls.length - 1];
      expect(last).toContain('sort=examTitle%3Adesc%2CquestionNo%3Adesc');
    });

    // 通过排序条把第一级考试名切换为升序
    await userEvent.click(screen.getByRole('button', { name: '考试 ↓' }));
    await waitFor(() => {
      const recordCalls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/admin/records?'));
      const last = recordCalls[recordCalls.length - 1];
      expect(last).toContain('sort=examTitle%3Aasc%2CquestionNo%3Adesc');
    });
  });
});
