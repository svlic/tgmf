import type { ReactNode } from "react";
import { Panel } from "@/components/ui/panel";

type StatTileProps = {
  label: string;
  value: ReactNode;
  hint?: string;
  icon?: ReactNode;
  className?: string;
};

export function StatTile({ label, value, hint, icon, className }: StatTileProps) {
  return (
    <Panel className={className}>
      {icon}
      <p className="text-sm font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums tracking-tight text-foreground">{value}</p>
      {hint ? <p className="mt-1 text-xs leading-5 text-muted-foreground">{hint}</p> : null}
    </Panel>
  );
}
