import { notFound, redirect } from "next/navigation";
import { JobEditor } from "@/components/dashboard/job-editor";
import { jobRepository } from "@/lib/db/repositories";

export default async function EditJobPage({ params }: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await params;
  const job = jobRepository.getById(jobId);
  if (!job) notFound();
  if (job.status !== "paused") redirect(`/jobs/${job.id}`);
  return <JobEditor job={job} />;
}
