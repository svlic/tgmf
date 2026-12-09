import { jobRepository } from "@/lib/db/repositories";
import { handleJobControlPost } from "../control";

export function POST(_request: Request, context: { params: Promise<{ jobId: string }> }) {
  return handleJobControlPost(context, {
    canTransition: (status) => status !== "completed" && status !== "cancelled",
    conflictMessage: "Completed or cancelled jobs cannot be cancelled again",
    transition: (jobId) => jobRepository.requestCancel(jobId),
    fallbackError: "Failed to cancel job",
  });
}
