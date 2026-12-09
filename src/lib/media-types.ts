import { ALLOWED_MEDIA_TYPES } from "@/lib/types";
import type { AllowedMediaType } from "@/lib/types";

export function parseJsonStringList(value: string, limit?: number): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }

    const items = parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    return limit === undefined ? items : items.slice(0, limit);
  } catch {
    return [];
  }
}

export function normalizeAllowedMediaType(value: unknown): AllowedMediaType | null {
  if (typeof value !== "string") {
    return null;
  }
  if (ALLOWED_MEDIA_TYPES.includes(value as AllowedMediaType)) {
    return value as AllowedMediaType;
  }
  if (["video_note", "sticker", "animation"].includes(value)) {
    return "other";
  }

  return null;
}

export function parseAllowedMediaTypeList(value: string): AllowedMediaType[] {
  return parseJsonStringList(value)
    .map(normalizeAllowedMediaType)
    .filter((mediaType): mediaType is AllowedMediaType => mediaType !== null);
}