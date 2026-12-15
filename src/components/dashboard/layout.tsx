import type { ReactNode } from "react";
import Link from "next/link";
import { Send } from "lucide-react";
import { APP_NAME } from "@/lib/constants";
import { DashboardNav } from "@/components/dashboard/nav";

export function DashboardLayoutShell({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto min-h-screen max-w-[1400px] xl:flex">
      <aside className="border-b bg-card p-3 sm:flex sm:items-center sm:justify-between sm:px-6 xl:sticky xl:top-0 xl:block xl:h-screen xl:w-60 xl:shrink-0 xl:border-x xl:border-b-0 xl:px-4 xl:py-8">
        <Link href="/jobs" className="mb-3 flex items-center gap-3 px-2 sm:mb-0 xl:mb-10">
          <Send className="size-10 rounded-lg bg-primary p-2.5 text-primary-foreground" />
          <span className="text-lg font-bold tracking-tight">
            TGMF
            <span className="block text-xs font-normal tracking-normal text-muted-foreground">{APP_NAME}</span>
          </span>
        </Link>
        <p className="mb-3 hidden px-4 text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground xl:block">
          Workspace
        </p>
        <DashboardNav />
      </aside>
      <main className="min-w-0 flex-1 px-4 py-6 sm:p-8 lg:p-10">{children}</main>
    </div>
  );
}
