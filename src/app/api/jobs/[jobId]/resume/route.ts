import { jobRepository } from "@/lib/db/repositories";
import { handleJobControlPost } from "../control";

export function POST(_request: Request, context: { params: Promise<{ jobId: string }> }) {
  return handleJobControlPost(context, {
    canTransition: (status) => status === "paused",
    conflictMessage: "Only paused jobs can be resumed",
    transition: (jobId) => jobRepository.requestResume(jobId),
    fallbackError: "Failed to resume job",
  });
}
