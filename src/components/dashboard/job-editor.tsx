import { PageHeader } from "@/components/dashboard/page-header";
import { JobForm } from "@/components/dashboard/forms";
import type { SyncJobRow } from "@/lib/types";
import { LinkButton } from "@/components/ui/link-button";
import { EmptyState } from "@/components/ui/empty-state";
import { accountRepository, dialogRepository } from "@/lib/db/repositories";

export function JobEditor({ job }: { job?: SyncJobRow }) {
  const accounts = accountRepository.list();
  const readyAccounts = accounts
    .filter((account) => account.id === job?.account_id || (!job?.started_at && account.login_state === "ready"))
    .map((account) => ({
      id: account.id,
      label: account.label,
      phoneNumber: account.phone_number,
      dialogs: dialogRepository.listForAccount(account.id).map((dialog) => ({
        peerId: dialog.peer_id,
        title: dialog.title,
        username: dialog.username,
        entityType: dialog.entity_type,
        isPublic: Boolean(dialog.is_public),
      })),
    }));

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={job ? "Paused" : "Create"}
        title={job ? "Edit transfer job" : "New transfer job"}
        description={job ? "Saving keeps this job paused. Changes apply to remaining messages when you resume." : "Save a draft and review it before sending any messages."}
        actions={
          <LinkButton href={job ? `/jobs/${job.id}` : "/jobs"} variant="secondary">
            {job ? "Back to job" : "All jobs"}
          </LinkButton>
        }
      />

      {readyAccounts.length === 0 ? (
        <EmptyState
          title="No ready accounts"
          description="Add an account, complete Telegram login, and refresh dialogs before creating a job."
        >
          <LinkButton href="/accounts">Go to accounts</LinkButton>
        </EmptyState>
      ) : (
        <JobForm accounts={readyAccounts} job={job} />
      )}
    </div>
  );
}
