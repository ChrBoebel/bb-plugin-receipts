import { z } from "zod";

import type { MergedUsage } from "./types";

export const providerKind = z.enum([
  "claude",
  "codex",
  "pi",
  "cursor",
  "hermes",
  "opencode",
]);

const providerAmount = z.object({
  costUsd: z.number(),
  totalTokens: z.number(),
}).strict();

export const usageSourceSchema = z.object({
  hostId: z.string().optional(),
  provider: providerKind,
  path: z.string(),
  status: z.enum(["ok", "missing", "partial", "failed"]),
  scannedFiles: z.number().int(),
  skippedFiles: z.number().int(),
  distinctSessions: z.number().int(),
  message: z.string().nullable(),
}).strict();

export const usagePricingSchema = z.object({
  status: z.enum(["fresh", "cached", "unavailable"]),
  source: z.string(),
  fetchedAt: z.string().nullable(),
  knownModels: z.number().int(),
}).strict();

export const threadUsageSchema = z.object({
  id: z.string(),
  name: z.string(),
  threadId: z.string().nullable(),
  costUsd: z.number(),
  totalTokens: z.number(),
}).strict();

export const mergedUsageSchema = z.object({
  hosts: z.array(z.object({
    id: z.string(),
    name: z.string(),
    status: z.enum(["available", "offline", "unavailable"]),
  }).strict()),
  costUsd: z.number(),
  uncachedInputTokens: z.number(),
  cachedInputTokens: z.number(),
  cacheCreationTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  totalTokens: z.number(),
  records: z.number().int(),
  sessions: z.number().int(),
  providers: z.array(
    z.object({
      provider: providerKind,
      costUsd: z.number(),
      totalTokens: z.number(),
      records: z.number().int(),
      costShare: z.number(),
      tokenShare: z.number(),
    }).strict(),
  ),
  models: z.array(
    z.object({
      model: z.string(),
      provider: providerKind,
      costUsd: z.number(),
      totalTokens: z.number(),
      records: z.number().int(),
      costShare: z.number(),
    }).strict(),
  ),
  projects: z.array(
    z.object({
      project: z.string(),
      hostId: z.string().optional(),
      projectId: z.string().optional(),
      paths: z.array(z.string()).optional(),
      projectPath: z.string(),
      threadId: z.string().nullable(),
      costUsd: z.number(),
      totalTokens: z.number(),
      records: z.number().int(),
      costShare: z.number(),
    }).strict(),
  ),
  daily: z.array(
    z.object({
      day: z.string(),
      costUsd: z.number(),
      totalTokens: z.number(),
      byProvider: z.object({
        claude: providerAmount,
        codex: providerAmount,
        pi: providerAmount,
        cursor: providerAmount,
        hermes: providerAmount,
        opencode: providerAmount,
      }).strict(),
    }).strict(),
  ),
  costQuality: z.object({
    reportedUsd: z.number(),
    estimatedUsd: z.number(),
    unpricedTokens: z.number(),
    unpricedRecords: z.number().int(),
    cacheSavingsUsd: z.number(),
  }).strict(),
  sources: z.array(usageSourceSchema),
  pricing: usagePricingSchema,
  scanDurationMs: z.number().int(),
  sinceDay: z.string(),
  untilDay: z.string(),
  timeZone: z.string(),
  readAt: z.string(),
  cache: z.object({
    summaryHit: z.boolean(),
    fileHits: z.number().int(),
    fileMisses: z.number().int(),
    filesParsed: z.number().int(),
  }).strict(),
}).strict() satisfies z.ZodType<MergedUsage>;
