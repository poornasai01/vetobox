import type { RegisteredTool } from "./tool-registry.js";

export const DISCOVERY_LIMITS = Object.freeze({
  maxQueryLength: 256,
  maxQueryTokens: 24,
  defaultResults: 5,
  maxResults: 10,
});

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "can",
  "for",
  "from",
  "i",
  "in",
  "is",
  "me",
  "of",
  "on",
  "please",
  "the",
  "to",
  "tool",
  "tools",
  "with",
]);

const SYNONYMS: Readonly<Record<string, string>> = Object.freeze({
  refunds: "refund",
  payments: "payment",
  charges: "charge",
  invoices: "invoice",
  customers: "customer",
  records: "record",
  recipients: "recipient",
  notifications: "notification",
  emails: "email",
  deletion: "delete",
  deleting: "delete",
  remove: "delete",
  removing: "delete",
  lookup: "read",
});

export interface RankedTool {
  readonly tool: RegisteredTool;
  readonly score: number;
}

function tokenize(value: string): string[] {
  const tokens =
    value
      .normalize("NFKC")
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? [];

  return tokens
    .filter((token) => !STOP_WORDS.has(token))
    .map((token) =>
      Object.hasOwn(SYNONYMS, token) ? SYNONYMS[token]! : token,
    );
}

export function normalizeDiscoveryQuery(query: string): string[] {
  if (
    typeof query !== "string" ||
    query.length > DISCOVERY_LIMITS.maxQueryLength
  ) {
    throw new Error("Invalid discovery query");
  }

  const tokens = [...new Set(tokenize(query))];

  if (tokens.length === 0 || tokens.length > DISCOVERY_LIMITS.maxQueryTokens) {
    throw new Error("Invalid discovery query");
  }

  return tokens;
}

export function validateDiscoveryLimit(limit: number): number {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > DISCOVERY_LIMITS.maxResults
  ) {
    throw new Error("Invalid discovery limit");
  }

  return limit;
}

function scoreTool(
  tool: RegisteredTool,
  queryTokens: readonly string[],
): number {
  const nameTokens = new Set(tokenize(tool.id));

  const descriptionTokens = new Set(tokenize(tool.description));

  const domainTokens = new Set(tokenize(tool.domain));

  let score = 0;
  let matchedTokens = 0;

  for (const token of queryTokens) {
    let tokenScore = 0;

    if (nameTokens.has(token)) {
      tokenScore += 12;
    }

    if (descriptionTokens.has(token)) {
      tokenScore += 4;
    }

    if (domainTokens.has(token)) {
      tokenScore += 6;
    }

    if (tokenScore > 0) {
      matchedTokens += 1;
      score += tokenScore;
    }
  }

  if (matchedTokens === 0) {
    return 0;
  }

  // Reward definitions covering the entire query.
  if (matchedTokens === queryTokens.length) {
    score += 10;
  }

  const normalizedName = tokenize(tool.id).join(" ");

  const normalizedQuery = queryTokens.join(" ");

  if (normalizedName === normalizedQuery) {
    score += 100;
  }

  return score;
}

export function rankTools(
  tools: readonly RegisteredTool[],
  query: string,
  allowedToolIds: ReadonlySet<string>,
  limit: number = DISCOVERY_LIMITS.defaultResults,
): RankedTool[] {
  const queryTokens = normalizeDiscoveryQuery(query);

  const boundedLimit = validateDiscoveryLimit(limit);

  const ranked: RankedTool[] = [];

  for (const tool of tools) {
    if (!tool.enabled || !allowedToolIds.has(tool.id)) {
      continue;
    }

    const score = scoreTool(tool, queryTokens);

    if (score > 0) {
      ranked.push({
        tool,
        score,
      });
    }
  }

  ranked.sort((first, second) => {
    const scoreDifference = second.score - first.score;

    if (scoreDifference !== 0) {
      return scoreDifference;
    }

    if (first.tool.id < second.tool.id) {
      return -1;
    }

    if (first.tool.id > second.tool.id) {
      return 1;
    }

    return 0;
  });

  return ranked.slice(0, boundedLimit);
}
