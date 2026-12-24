import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Printer, ShieldCheck } from 'lucide-react';
import { env } from '../../lib/env';

export interface AppShellProps {
  children: ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-10 border-b border-slate-200/80 bg-white/95 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-2xl items-center justify-between px-4 sm:h-16 sm:px-6">
          <Link
            to="/"
            className="inline-flex items-center gap-2 rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-indigo-600"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-white shadow-sm sm:h-9 sm:w-9">
              <Printer className="h-4 w-4 sm:h-5 sm:w-5" aria-hidden="true" />
            </span>
            <span className="text-base font-semibold tracking-tight text-slate-900 sm:text-lg">
              {env.VITE_APP_NAME}
            </span>
          </Link>

          <span className="inline-flex items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-medium text-indigo-700">
            <ShieldCheck className="h-3 w-3" aria-hidden="true" />
            Simulated Demo
          </span>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col px-4 py-6 sm:px-6 sm:py-8">
        {children}
      </main>

      <footer className="border-t border-slate-200/80 bg-white">
        <div className="mx-auto flex max-w-2xl flex-col gap-1 px-4 py-4 text-[11px] text-slate-500 sm:flex-row sm:items-center sm:justify-between sm:px-6 sm:text-xs">
          <span>{env.VITE_APP_NAME} — Self-service QR printing</span>
          <span>Local dev · ₹0 mode · {env.VITE_APP_ENV}</span>
        </div>
      </footer>
    </div>
  );
}
