import { QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { createHashRouter, Navigate, RouterProvider, useLocation } from 'react-router';
import { queryClient } from './api/client';
import { RequireAdmin, RequireAuth, Shell } from './layout/shell';
import { AccountPage } from './pages/account';
import { AdaptersPage } from './pages/adapters';
import { CreditsPage } from './pages/credits';
import { HomePage } from './pages/home';
import { HandoffPage } from './pages/handoff';
import { LoginPage } from './pages/login';
import { RecordDetailPage, RecordsPage } from './pages/records';
import { TasksPage } from './pages/tasks';
import { AdminCodesPage, AdminInvitesPage } from './pages/admin/codes';
import { AdminFlagsPage } from './pages/admin/flags';
import { AdminModelPage } from './pages/admin/model';
import { AdminHomePage } from './pages/admin/home';
import { AdminPresetsPage } from './pages/admin/presets';
import { AdminOrgsPage } from './pages/admin/orgs';
import { AdminLedgerPage } from './pages/admin/records';
import { AdminTabLayout } from './pages/admin/tabs';
import { AdminUsersPage } from './pages/admin/users';
import './index.css';

const USERS_TABS = [
  { to: '/admin/users', label: '用户' },
  { to: '/admin/orgs', label: '组织' },
];
const CODES_TABS = [
  { to: '/admin/codes', label: '兑换码' },
  { to: '/admin/invites', label: '邀请令牌' },
];
const MODEL_TABS = [
  { to: '/admin/model', label: '模型' },
  { to: '/admin/flags', label: '功能开关' },
];

function AdminRecordsRedirect() {
  const { search } = useLocation();
  return <Navigate to={`/records${search}`} replace />;
}

const router = createHashRouter([
  { path: '/login', element: <LoginPage /> },
  // 从扩展打开：不要求已登录，页面自己用交接码登录
  { path: '/handoff', element: <HandoffPage /> },
  {
    element: <RequireAuth />,
    children: [
      {
        element: <Shell />,
        children: [
          { path: '/', element: <HomePage /> },
          { path: '/tasks', element: <TasksPage /> },
          { path: '/records', element: <RecordsPage /> },
          { path: '/records/:gradingId', element: <RecordDetailPage /> },
          { path: '/credits', element: <CreditsPage /> },
          { path: '/adapters', element: <AdaptersPage /> },
          { path: '/account', element: <AccountPage /> },
          {
            element: <RequireAdmin />,
            children: [
              { path: '/admin', element: <AdminHomePage /> },
              { path: '/admin/users', element: <AdminTabLayout tabs={USERS_TABS}><AdminUsersPage /></AdminTabLayout> },
              { path: '/admin/orgs', element: <AdminTabLayout tabs={USERS_TABS}><AdminOrgsPage /></AdminTabLayout> },
              { path: '/admin/codes', element: <AdminTabLayout tabs={CODES_TABS}><AdminCodesPage /></AdminTabLayout> },
              { path: '/admin/invites', element: <AdminTabLayout tabs={CODES_TABS}><AdminInvitesPage /></AdminTabLayout> },
              { path: '/admin/records', element: <AdminRecordsRedirect /> },
              { path: '/admin/presets', element: <AdminPresetsPage /> },
              { path: '/admin/ledger', element: <AdminLedgerPage /> },
              { path: '/admin/flags', element: <AdminTabLayout tabs={MODEL_TABS}><AdminFlagsPage /></AdminTabLayout> },
              { path: '/admin/model', element: <AdminTabLayout tabs={MODEL_TABS}><AdminModelPage /></AdminTabLayout> },
            ],
          },
        ],
      },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
