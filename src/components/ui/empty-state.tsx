import * as React from "react";
import { cn } from "@/lib/utils";

export function EmptyState({
  className,
  title,
  description,
  children,
}: React.HTMLAttributes<HTMLDivElement> & { title: string; description: string }) {
  return (
    <div
      className={cn(
        "rounded-[var(--radius-xl)] border border-border/70 bg-card px-6 py-10 text-center shadow-[var(--shadow-panel)]",
        className,
      )}
    >
      <div className="mx-auto max-w-md space-y-2">
        <svg viewBox="0 0 200 84" className="mx-auto mb-5 w-44 text-primary" aria-hidden="true">
          <circle cx="100" cy="42" r="42" fill="currentColor" opacity=".06" />
          <path d="M5 57C36 85 63 21 37 33S62 94 97 49M126 35Q161 8 193 40" fill="none" stroke="currentColor" strokeDasharray="4 5" strokeWidth="2" opacity=".45" />
          <path d="M71 40L128 16L112 67L96 51L116 27L90 46Z" fill="currentColor" />
          <path d="M90 46L94 62L116 27Z" fill="currentColor" opacity=".35" />
          <circle cx="193" cy="40" r="4" fill="currentColor" />
        </svg>
        <p className="text-base font-semibold text-foreground">{title}</p>
        <p className="text-sm leading-6 text-muted-foreground">{description}</p>
        {children ? <div className="pt-4">{children}</div> : null}
      </div>
    </div>
  );
}
