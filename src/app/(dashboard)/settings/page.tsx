import { PageHeader } from "@/components/dashboard/page-header";
import { Badge } from "@/components/ui/badge";
import { Panel } from "@/components/ui/panel";
import { getBaseEnv } from "@/lib/env";

export default function SettingsPage() {
  const env = getBaseEnv();

  const settings = [
    {
      label: "DATABASE_URL",
      value: env.DATABASE_URL,
      description: "SQLite path shared by web and worker.",
      configured: Boolean(env.DATABASE_URL),
    },
    {
      label: "Telegram API ID",
      value: "TELEGRAM_API_ID",
      description: "Default when an account has no override.",
      configured: Boolean(env.TELEGRAM_API_ID),
    },
    {
      label: "Telegram API hash",
      value: "TELEGRAM_API_HASH",
      description: "Default application credentials.",
      configured: Boolean(env.TELEGRAM_API_HASH),
    },
    {
      label: "Encryption key",
      value: process.env.APP_ENCRYPTION_KEY ? "Environment override" : "Managed locally",
      description: "Protects secrets in the database.",
      configured: true,
    },
  ] as const;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Runtime"
        title="Environment"
        description="Read-only server settings. Accounts can supply their own Telegram API credentials."
      />

      <div className="grid gap-4 md:grid-cols-2">
        {settings.map((setting) => (
          <Panel key={setting.label} className="space-y-3 p-5">
            <div className="flex items-start justify-between gap-2">
              <p className="font-semibold">{setting.label}</p>
              <Badge variant={setting.configured ? "green" : "amber"}>{setting.configured ? "configured" : "missing"}</Badge>
            </div>
            <p className="mt-1.5 font-mono text-sm font-semibold tabular-nums text-foreground break-all">{setting.value}</p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">{setting.description}</p>
          </Panel>
        ))}
      </div>
    </div>
  );
}
