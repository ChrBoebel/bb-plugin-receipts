import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { inclusiveDayCount, isValidDay, isValidTimeZone } from "./format";
import { providerKind, usagePricingSchema, usageSourceSchema } from "./rpc-schema";

const day = z.string().refine(isValidDay, "Invalid date");
export const timeZoneSchema = z.string().min(1).max(100).refine(isValidTimeZone, "Invalid time zone");

export const usageInputFields = {
  sinceDay: day,
  untilDay: day,
  timeZone: timeZoneSchema,
  provider: providerKind.optional(),
  force: z.boolean().optional(),
  refresh: z.boolean().optional(),
};

export const validRange = ({ sinceDay, untilDay }: { sinceDay: string; untilDay: string }) =>
  sinceDay <= untilDay && inclusiveDayCount(sinceDay, untilDay) <= 90;

export const hostSummarySchema = z.object({
  buckets: z.array(z.object({
    day,
    sessionId: z.string(),
    provider: providerKind,
    model: z.string(),
    projectPath: z.string(),
    totals: z.object({
      uncachedInputTokens: z.number(),
      cachedInputTokens: z.number(),
      cacheCreationTokens: z.number(),
      outputTokens: z.number(),
      reasoningTokens: z.number(),
    }).strict(),
    costUsd: z.number(),
    cacheSavingsUsd: z.number(),
    costSource: z.enum(["providerReported", "sourceEstimated", "modelPriced", "unpriced"]),
    records: z.number().int(),
    unpricedRecords: z.number().int(),
    sessions: z.number().int(),
  }).strict()),
  readAt: z.string(),
  timeZone: timeZoneSchema,
  sinceDay: day,
  untilDay: day,
  sources: z.array(usageSourceSchema),
  pricing: usagePricingSchema,
  scanDurationMs: z.number().int(),
  sessions: z.number().int(),
}).strict();

export const hostContract = defineRpcContract({
  readUsage: {
    input: z.object({
      ...usageInputFields,
      excludeMachineKey: z.string().optional(),
      includeSessions: z.boolean().optional(),
      projectPaths: z.array(z.string().max(16384)).max(1000).optional(),
    }).strict().refine(validRange),
    output: z.object({
      machineKey: z.string(),
      summary: hostSummarySchema.nullable(),
    }).strict(),
    experimental_retryable: true,
  },
});
