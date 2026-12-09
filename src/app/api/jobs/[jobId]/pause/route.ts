import { jobRepository } from "@/lib/db/repositories";
import { handleJobControlPost } from "../control";

export function POST(_request: Request, context: { params: Promise<{ jobId: string }> }) {
  return handleJobControlPost(context, {
    canTransition: (status) => status === "pending" || status === "running",
    conflictMessage: "Only pending or running jobs can be paused",
    transition: (jobId) => jobRepository.requestPause(jobId),
    fallbackError: "Failed to pause job",
  });
}
