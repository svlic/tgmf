import { jobRepository } from "@/lib/db/repositories";
import { handleJobControlPost } from "../control";

export function POST(_request: Request, context: { params: Promise<{ jobId: string }> }) {
  return handleJobControlPost(context, {
    canTransition: (status) => status === "draft",
    conflictMessage: "Only draft jobs can be started",
    transition: (jobId) => jobRepository.requestStart(jobId),
    fallbackError: "Failed to start job",
  });
}
