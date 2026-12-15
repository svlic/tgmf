"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowRightLeft, Settings, Users } from "lucide-react";
import { cn } from "@/lib/utils";

const navigation = [
  { href: "/jobs", label: "Jobs", icon: ArrowRightLeft },
  { href: "/accounts", label: "Accounts", icon: Users },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

function isActivePath(pathname: string, href: string) {
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function DashboardNav() {
  const pathname = usePathname();

  return (
    <nav className="grid grid-cols-3 gap-1 xl:grid-cols-1" aria-label="Dashboard navigation">
      {navigation.map((item) => {
        const active = isActivePath(pathname, item.href);
        const Icon = item.icon;

        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex items-center justify-center gap-1.5 rounded-md py-3 text-xs font-medium transition-colors duration-200 sm:gap-3 sm:text-sm xl:justify-start xl:px-4",
              active
                ? "bg-primary/10 text-primary"
                : "text-muted-foreground hover:bg-accent/80 hover:text-foreground",
            )}
          >
            <Icon className="size-4 shrink-0 opacity-80" aria-hidden />
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
