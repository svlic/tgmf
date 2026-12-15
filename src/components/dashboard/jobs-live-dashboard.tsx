"use client";

import Link from "next/link";
import { useState } from "react";
import { Activity, CircleCheck, Clock3, Layers, Plus, RefreshCw, Search, Server, Users } from "lucide-react";
import { PageHeader } from "@/components/dashboard/page-header";
import { StatTile } from "@/components/dashboard/stat-tile";
import { JobActionButtons } from "@/components/dashboard/forms";
import { LinkButton } from "@/components/ui/link-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { PollRefreshBanner } from "@/components/dashboard/poll-refresh-banner";
import { usePollJson } from "@/hooks/use-poll-json";
import { JOBS_MUTATED_EVENT, JOBS_POLL_INTERVAL_MS, type JobsOverviewSnapshot } from "@/lib/jobs-snapshots";
import { formatDateTime } from "@/lib/display-time";
import { formatMessageBounds, jobStatusVariant } from "@/lib/job-ui";

export function JobsLiveDashboard({ initial }: { initial: JobsOverviewSnapshot }) {
  const { data, fetchError, refresh } = usePollJson({
    url: "/api/jobs/overview",
    intervalMs: JOBS_POLL_INTERVAL_MS,
    initialData: initial,
    mutateEventName: JOBS_MUTATED_EVENT,
    shouldPoll: (snapshot) => snapshot.needs_polling,
  });
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const { stats, worker, worker_is_stale: stale } = data;
  const ready = data.ready_accounts > 0;
  const term = query.trim().toLowerCase();
  const groups = [
    { title: "Active queue", jobs: data.active_jobs },
    { title: "History", jobs: data.archived_jobs },
  ]
    .map(({ title, jobs }) => ({
      title,
      jobs: jobs.filter(
        (job) =>
          (!status || job.status === status) &&
          [job.source_channel_ref, job.target_channel_ref, job.account_label, job.id].some((text) =>
            text?.toLowerCase().includes(term),
          ),
      ),
    }))
    .filter(({ jobs }) => jobs.length);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Overview"
        title="Transfer jobs"
        actions={
          <>
            <Button
              variant="secondary"
              aria-label="Refresh jobs"
              title="Refresh jobs"
              disabled={refreshing}
              onClick={async () => {
                setRefreshing(true);
                await refresh();
                setRefreshing(false);
              }}
            >
              <RefreshCw className={`size-4 ${refreshing ? "motion-safe:animate-spin" : ""}`} />
            </Button>
            <LinkButton href="/jobs/new">
              <Plus className="size-4" />
              Create job
            </LinkButton>
          </>
        }
      />
      <PollRefreshBanner message={fetchError} />
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4 [&_svg]:float-right [&_svg]:size-8 [&_svg]:rounded-lg [&_svg]:p-1.5 sm:[&_svg]:size-10 sm:[&_svg]:p-2.5">
        <StatTile
          label="Total jobs"
          value={stats.total}
          icon={<Layers className="bg-secondary text-secondary-foreground" />}
        />
        <StatTile label="Active" value={stats.active} icon={<Activity className="bg-primary/10 text-primary" />} />
        <StatTile
          label="Queued"
          value={stats.queued}
          icon={<Clock3 className="bg-warning/15 text-warning-foreground" />}
        />
        <StatTile
          label="Completed"
          value={stats.completed}
          icon={<CircleCheck className="bg-success/15 text-success-foreground" />}
        />
      </section>
      <Card className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-sm sm:px-5">
        <span className="flex items-center gap-2 font-medium">
          <Server className="size-4 text-muted-foreground" />
          Worker
          <Badge variant={stale ? "red" : "green"}>{!worker ? "offline" : stale ? "stale" : worker.status}</Badge>
        </span>
        <span className="text-xs text-muted-foreground">Last heartbeat: {data.worker_heartbeat_label}</span>
        {worker?.current_job_id && (
          <Link className="font-mono text-xs text-primary hover:underline" href={`/jobs/${worker.current_job_id}`}>
            {worker.current_job_id}
          </Link>
        )}
        <Link href="/accounts" className="flex items-center gap-2 hover:text-primary sm:ml-auto">
          <Users className="size-4" />
          {data.ready_accounts}/{data.total_accounts} accounts ready
        </Link>
      </Card>
      {!stats.total ? (
        <EmptyState
          title="No transfer jobs yet"
          description={
            ready
              ? "Create a draft to review your channels and message selection before sending."
              : "Connect a Telegram account to start transferring messages between channels."
          }
        >
          <LinkButton href={ready ? "/jobs/new" : "/accounts"}>
            {ready ? "Create first job" : data.total_accounts ? "Finish login" : "Add account"}
          </LinkButton>
        </EmptyState>
      ) : (
        <Card>
          <div className="flex flex-wrap items-center gap-3 p-4 sm:px-5">
            <div className="relative min-w-0 grow sm:max-w-sm">
              <Search className="absolute top-3 left-3 size-4 text-muted-foreground" />
              <Input
                type="search"
                className="pl-9"
                aria-label="Search jobs"
                placeholder="Search channels, accounts or IDs"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <Select
              aria-label="Filter by status"
              className="w-auto"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">All statuses</option>
              {["draft", "pending", "running", "paused", "failed", "completed", "cancelled"].map((s) => (
                <option key={s} value={s}>
                  {s[0].toUpperCase() + s.slice(1)}
                </option>
              ))}
            </Select>
            {stats.failed > 0 && (
              <Button
                variant="ghost"
                className="text-destructive sm:ml-auto"
                onClick={() => {
                  setStatus("failed");
                  setQuery("");
                }}
              >
                {stats.failed} failed
              </Button>
            )}
          </div>
          {!groups.length && (
            <EmptyState title="No matching jobs" description="Try another channel, account or status.">
              <Button
                variant="secondary"
                onClick={() => {
                  setQuery("");
                  setStatus("");
                }}
              >
                Clear filters
              </Button>
            </EmptyState>
          )}
          {groups.map(({ title, jobs }) => (
            <section key={title}>
              <h2 className="border-y bg-muted/60 px-5 py-2 text-sm font-semibold">
                {title} <span className="ml-1 text-muted-foreground">{jobs.length}</span>
              </h2>
              <ul className="divide-y">
                {jobs.map((job) => (
                  <li
                    key={job.id}
                    className="flex flex-col gap-4 px-5 py-4 transition-colors hover:bg-muted/30 lg:flex-row lg:items-center"
                  >
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link href={`/jobs/${job.id}`} className="font-medium hover:text-primary">
                          {job.source_channel_ref} → {job.target_channel_ref}
                        </Link>
                        <Badge variant={jobStatusVariant(job.status)}>{job.status}</Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {job.account_label ?? "Deleted account"} · {job.mode} ·{" "}
                        {formatMessageBounds(job.selection, job.start_message_id, job.end_message_id)}
                        {" · "}<span className="whitespace-nowrap tabular-nums">Runtime {job.runtime_label}</span>
                        {job.finished_at && ` · Finished ${formatDateTime(job.finished_at)}`}
                      </p>
                      {job.last_error_message && job.last_error_code !== "telegram_flood_wait" && (
                        <p className="text-xs text-destructive">{job.last_error_message}</p>
                      )}
                    </div>
                    <div className="space-y-2 text-xs tabular-nums lg:w-40">
                      <p className="flex justify-between">
                        <span className="text-muted-foreground">
                          {job.processed_messages} / {job.total_messages}
                        </span>
                        {job.progress_percent}%
                      </p>
                      <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
                        <div
                          className="h-full rounded-full bg-primary transition-[width] duration-500"
                          style={{ width: `${job.progress_percent}%` }}
                        />
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 lg:w-60 lg:justify-end">
                      <JobActionButtons jobId={job.id} status={job.status} />
                      <LinkButton href={`/jobs/${job.id}`} variant="secondary" size="sm">
                        Details
                      </LinkButton>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </Card>
      )}
    </div>
  );
}
