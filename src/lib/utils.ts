import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export { generateId, nowIso, safeErrorMessage, sleep } from "@/lib/runtime-utils";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
