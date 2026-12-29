import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it } from 'vitest';
import { RequireAdmin, Shell } from './layout/shell';

function renderAs(role: 'user' | 'admin', path: string) {
  const client = new QueryClient();
  client.setQueryData(['me'], { id: 1, username: 'u', role, credits: 3, createdAt: '' });
  const router = createMemoryRouter(
    [
      {
        element: <Shell />,
        children: [
          { path: '/', element: <p>我的首页</p> },
          { element: <RequireAdmin />, children: [{ path: '/admin', element: <p>系统概览</p> }] },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('系统管理入口', () => {
  it('老师看不到系统管理，直接打开 /admin 会回到首页', () => {
    renderAs('user', '/admin');
    expect(screen.queryByText('系统管理')).not.toBeInTheDocument();
    expect(screen.getByText('我的首页')).toBeInTheDocument();
  });

  it('管理员能看到精简后的系统管理且全站只有一个评分记录入口', () => {
    renderAs('admin', '/admin');
    expect(screen.getByText('系统管理')).toBeInTheDocument();
    expect(screen.getByText('系统概览')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: '评分记录' })).toHaveLength(1);
    expect(screen.getByRole('link', { name: '用户与组织' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '兑换与邀请' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '模型与开关' })).toBeInTheDocument();
  });
});
