import { MAX_FILTER_ITEMS } from "@/lib/constants";
import { parseJsonStringList } from "@/lib/media-types";
import type { SyncJobRow } from "@/lib/types";

const MAX_REGEX_TEXT_LENGTH = 4096;

export type MessageTextFilter = {
  keywordWhitelist: string[];
  keywordBlacklist: string[];
  regexWhitelist: RegExp[];
  regexBlacklist: RegExp[];
};

export type TextFilterableMessage = {
  message?: string;
};

export function hasNestedQuantifier(pattern: string) {
  return /\([^)]*[+*][^)]*\)\s*(?:[+*]|\{\d*,?\d*\})/.test(pattern);
}

function compileRegexFilters(patterns: string[]) {
  const filters: RegExp[] = [];
  for (const pattern of patterns) {
    if (hasNestedQuantifier(pattern)) {
      continue;
    }

    try {
      filters.push(new RegExp(pattern, "i"));
    } catch {
      continue;
    }
  }

  return filters;
}

function normalizeAlphanumerics(text: string) {
  return text.replace(/\P{ASCII}/gu, (character) => {
    const plain = character.normalize("NFKC");
    return /^[a-zA-Z0-9]$/.test(plain) ? plain : character;
  });
}

function normalizeKeyword(keyword: string) {
  return normalizeAlphanumerics(keyword).toLowerCase();
}

export function parseMessageTextFilterFromLists(input: {
  keywordWhitelist: string[];
  keywordBlacklist: string[];
  regexWhitelist: string[];
  regexBlacklist: string[];
}): MessageTextFilter {
  return {
    keywordWhitelist: input.keywordWhitelist.map(normalizeKeyword),
    keywordBlacklist: input.keywordBlacklist.map(normalizeKeyword),
    regexWhitelist: compileRegexFilters(input.regexWhitelist),
    regexBlacklist: compileRegexFilters(input.regexBlacklist),
  };
}

export function parseMessageTextFilterFromJob(job: SyncJobRow): MessageTextFilter {
  return parseMessageTextFilterFromLists({
    keywordWhitelist: parseJsonStringList(job.keyword_whitelist, MAX_FILTER_ITEMS),
    keywordBlacklist: parseJsonStringList(job.keyword_blacklist, MAX_FILTER_ITEMS),
    regexWhitelist: parseJsonStringList(job.regex_whitelist, MAX_FILTER_ITEMS),
    regexBlacklist: parseJsonStringList(job.regex_blacklist, MAX_FILTER_ITEMS),
  });
}

function getMessageText(message: TextFilterableMessage) {
  // Clean only the matching copy, including supplementary-plane selectors and tags.
  // Keep ordinary whitespace so separate words and lines do not become one keyword.
  return normalizeAlphanumerics(message.message ?? "")
    .replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}]/gu, (character) =>
      /^[\t\n\v\f\r]$/.test(character) ? character : "",
    )
    .trim();
}

function matchesAnyKeyword(text: string, keywords: string[]) {
  if (keywords.length === 0) {
    return false;
  }

  const normalizedText = text.toLowerCase();
  return keywords.some((keyword) => normalizedText.includes(keyword));
}

function matchesAnyRegex(text: string, patterns: RegExp[]) {
  const matchText = text.slice(0, MAX_REGEX_TEXT_LENGTH);

  return patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(matchText);
  });
}

export function isMessageAllowedByTextFilter(message: TextFilterableMessage, filter: MessageTextFilter) {
  const text = getMessageText(message);
  if (matchesAnyKeyword(text, filter.keywordBlacklist) || matchesAnyRegex(text, filter.regexBlacklist)) {
    return false;
  }

  const hasWhitelist = filter.keywordWhitelist.length > 0 || filter.regexWhitelist.length > 0;
  if (!hasWhitelist) {
    return true;
  }

  return matchesAnyKeyword(text, filter.keywordWhitelist) || matchesAnyRegex(text, filter.regexWhitelist);
}

export function filterMessagesByTextFilter<T extends TextFilterableMessage>(messages: T[], filter: MessageTextFilter) {
  const allowed: T[] = [];
  const skipped: T[] = [];

  for (const message of messages) {
    if (isMessageAllowedByTextFilter(message, filter)) {
      allowed.push(message);
    } else {
      skipped.push(message);
    }
  }

  return { allowed, skipped };
}
