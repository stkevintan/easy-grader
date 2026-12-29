import type { ReactNode } from 'react';
import { NavLink } from 'react-router';
import { cn } from '../../ui';

export interface AdminTab {
  to: string;
  label: string;
}

export function AdminTabLayout({ tabs, children }: { tabs: AdminTab[]; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-1 border-b border-slate-200 dark:border-slate-800" role="tablist">
        {tabs.map((tab) => (
          <NavLink
            key={tab.to}
            to={tab.to}
            end
            role="tab"
            className={({ isActive }) =>
              cn(
                '-mb-px border-b-2 px-3 py-2 text-sm transition-colors',
                isActive
                  ? 'border-brand font-medium text-brand'
                  : 'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-800 dark:hover:text-slate-200',
              )
            }
          >
            {tab.label}
          </NavLink>
        ))}
      </div>
      {children}
    </div>
  );
}
