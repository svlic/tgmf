"use client";

import { PageHeader } from "@/components/dashboard/page-header";
import { StatTile } from "@/components/dashboard/stat-tile";
import { JobActionButtons } from "@/components/dashboard/forms";
import { LinkButton } from "@/components/ui/link-button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@/components/ui/data-table";
import { EmptyState } from "@/components/ui/empty-state";
import { PollRefreshBanner } from "@/components/dashboard/poll-refresh-banner";
import { usePollJson } from "@/hooks/use-poll-json";
import { JOBS_MUTATED_EVENT, JOBS_POLL_INTERVAL_MS, type JobDetailSnapshot } from "@/lib/jobs-snapshots";
import { formatDateTime } from "@/lib/display-time";
import { formatMessageBounds, jobStatusVariant } from "@/lib/job-ui";
import { parseAllowedMediaTypeList, parseJsonStringList } from "@/lib/media-types";

function FilterList({ label, values }: { label: string; values: string[] }) {
  return (
    <div>
      <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">{label}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {values.length === 0 ? (
          <span className="text-sm text-muted-foreground">None</span>
        ) : (
          values.map((value) => (
            <Badge key={value} variant="blue" className="whitespace-pre-wrap break-all font-mono normal-case">
              {value}
            </Badge>
          ))
        )}
      </div>
    </div>
  );
}

type JobDetailLiveProps = {
  initial: JobDetailSnapshot;
};

export function JobDetailLive({ initial }: JobDetailLiveProps) {
  const { data, fetchError } = usePollJson({
    url: `/api/jobs/${initial.job.id}/snapshot`,
    intervalMs: JOBS_POLL_INTERVAL_MS,
    initialData: initial,
    mutateEventName: JOBS_MUTATED_EVENT,
    shouldPoll: (snapshot) => snapshot.needs_polling,
  });

  const job = data.job;
  const allowedMediaTypes = parseAllowedMediaTypeList(job.allowed_media_types);
  const keywordWhitelist = parseJsonStringList(job.keyword_whitelist);
  const keywordBlacklist = parseJsonStringList(job.keyword_blacklist);
  const regexWhitelist = parseJsonStringList(job.regex_whitelist);
  const regexBlacklist = parseJsonStringList(job.regex_blacklist);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Job"
        title={`${job.source_channel_ref} → ${job.target_channel_ref}`}
        description={`ID ${job.id} · ${job.mode} · ${job.selection} · ${job.job_order}`}
        actions={
          <>
            <Badge variant={jobStatusVariant(job.status)}>{job.status}</Badge>
            <LinkButton href="/jobs" variant="secondary" size="sm">
              All jobs
            </LinkButton>
          </>
        }
      />

      <PollRefreshBanner message={fetchError} />

      <div className="flex flex-wrap items-center gap-4">
        <div
          className="h-2 min-w-32 flex-1 overflow-hidden rounded-full bg-secondary"
          role="progressbar"
          aria-label="Transfer progress"
          aria-valuenow={data.progress_percent}
        >
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-500"
            style={{ width: `${data.progress_percent}%` }}
          />
        </div>
        <span className="text-sm tabular-nums text-muted-foreground">Runtime {data.runtime_label}</span>
        <JobActionButtons jobId={job.id} status={job.status} />
      </div>
      {job.last_error_message && job.last_error_code !== "telegram_flood_wait" && (
        <p
          role="alert"
          className={
            job.last_error_code === "transient_retry_scheduled"
              ? "rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning-foreground"
              : "rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          }
        >
          {job.last_error_message}
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile
          label="Progress"
          value={`${data.progress_percent}%`}
          hint={`${job.processed_messages} / ${job.total_messages} messages`}
        />
        <StatTile
          label={job.selection === "search" ? "Search bounds" : "Range"}
          value={formatMessageBounds(job.selection, job.start_message_id, job.end_message_id)}
          hint={
            job.selection === "search"
              ? job.search_query
                ? `query: ${job.search_query}`
                : "search"
              : job.album_strategy
          }
        />
        <StatTile label="Account" value={data.account_label ?? "Deleted"} hint={data.account_phone ?? undefined} />
        <StatTile
          label="Outcomes"
          value={`${job.succeeded_messages} ok`}
          hint={`${job.failed_messages} failed · ${job.skipped_messages} skipped`}
        />
      </div>

      <details className="rounded-lg border bg-card p-4">
        <summary className="text-sm font-medium">
          Delivery diagnostics · {job.send_attempts} attempts · {job.flood_wait_events} FloodWait events
        </summary>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatTile label="Send attempts" value={job.send_attempts} hint={`${job.forward_attempts} forward attempts`} />
          <StatTile
            label="Forward mapping"
            value={`${job.forward_confirmed} confirmed`}
            hint={`${job.forward_unmapped} unmapped`}
          />
          <StatTile label="Local skips" value={job.local_skips} hint={`${job.flood_wait_events} FloodWait events`} />
          <StatTile label="Last send attempt" value={formatDateTime(job.last_send_attempt_at)} />
        </div>
      </details>
      <details className="rounded-lg border bg-card p-4" open={job.status === "draft"}>
        <summary className="text-sm font-medium">
          Transfer settings · {job.album_strategy.replaceAll("_", " ")} · {job.delay_seconds}s delay ·{" "}
          {allowedMediaTypes.length +
            keywordWhitelist.length +
            keywordBlacklist.length +
            regexWhitelist.length +
            regexBlacklist.length}{" "}
          filters
        </summary>
        <div className="mt-4 space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="rounded-lg border border-border/60 p-4">
              <FilterList label="Keyword whitelist" values={keywordWhitelist} />
            </div>
            <div className="rounded-lg border border-border/60 p-4">
              <FilterList label="Keyword blacklist" values={keywordBlacklist} />
            </div>
            <div className="rounded-lg border border-border/60 p-4">
              <FilterList label="Regex whitelist" values={regexWhitelist} />
            </div>
            <div className="rounded-lg border border-border/60 p-4">
              <FilterList label="Regex blacklist" values={regexBlacklist} />
            </div>
          </div>
          <div className="rounded-lg border border-border/60 p-4">
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">Media filter</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {allowedMediaTypes.length === 0 ? (
                <span className="text-sm text-muted-foreground">All supported types</span>
              ) : (
                allowedMediaTypes.map((mediaType) => (
                  <Badge key={mediaType} variant="blue">
                    {mediaType}
                  </Badge>
                ))
              )}
            </div>
          </div>
        </div>
      </details>

      <Card>
        <CardHeader>
          <CardTitle>Transfer records</CardTitle>
          {data.record_count > 0 && (
            <CardDescription>
              Latest {data.records.length} of {data.record_count} records
            </CardDescription>
          )}
        </CardHeader>
        <CardContent>
          {data.records.length === 0 ? (
            <EmptyState
              title="No records yet"
              description="Transfer attempts will appear here once the worker processes this job."
            />
          ) : (
            <DataTable className="min-w-[760px]">
              <DataTableHead>
                <DataTableRow>
                  <DataTableHeader>Source</DataTableHeader>
                  <DataTableHeader>Target</DataTableHeader>
                  <DataTableHeader>Group</DataTableHeader>
                  <DataTableHeader>Status</DataTableHeader>
                  <DataTableHeader>Details</DataTableHeader>
                  <DataTableHeader>Processed</DataTableHeader>
                </DataTableRow>
              </DataTableHead>
              <DataTableBody>
                {data.records.map((record) => (
                  <DataTableRow key={record.id}>
                    <DataTableCell className="whitespace-nowrap font-medium">
                      {record.kind === "flood_wait" ? "FloodWait" : record.source_message_id}
                    </DataTableCell>
                    <DataTableCell className="whitespace-nowrap">{record.target_message_id ?? "—"}</DataTableCell>
                    <DataTableCell className="max-w-[12rem] break-all font-mono text-xs">
                      {record.media_group_id ?? "—"}
                    </DataTableCell>
                    <DataTableCell>
                      <Badge variant={jobStatusVariant(record.status)}>{record.status}</Badge>
                    </DataTableCell>
                    <DataTableCell className="max-w-[22rem] break-words">{record.error_reason ?? "—"}</DataTableCell>
                    <DataTableCell className="whitespace-nowrap font-mono text-xs">
                      {formatDateTime(record.processed_at)}
                    </DataTableCell>
                  </DataTableRow>
                ))}
              </DataTableBody>
            </DataTable>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
