import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { makeWindow } from "./lib/format";
import { hostContract, timeZoneSchema, usageInputFields, validRange } from "./lib/host-contract";
import { machineKey, RECEIPTS_DATA_DIR } from "./lib/plugin-data";
import { applyProjectCatalog, catalogFromBbProjects, environmentIdFromProjectRow, finalizeProjectRows } from "./lib/projects";
import { mergedUsageSchema, threadUsageSchema } from "./lib/rpc-schema";
import { mergeSummary, UsageScanner, type ReadSummaryOptions } from "./lib/scan";
import { resolveThreadUsage } from "./lib/thread-usage";
import { recapWindows, topRecapThreads } from "./lib/weekly-recap";
import type { MergedUsage, UsageBucket, UsageHost, UsageSummary } from "./lib/types";

const RECEIPTS_COMMAND = "bb receipts show [--days 7|30|90] [--force]";
const LOCAL = "local";
const scopeFields = { ...usageInputFields, hostId: z.string().min(1).max(128).optional() };

export const rpcContract = defineRpcContract({
  getUsage: {
    input: z.object(scopeFields).strict().refine(validRange, "Choose up to 90 days"),
    output: mergedUsageSchema,
  },
  getWeeklyRecap: {
    input: z.object({ timeZone: timeZoneSchema, hostId: scopeFields.hostId }).strict(),
    output: z.object({
      sinceDay: z.string(),
      untilDay: z.string(),
      totalTokens: z.number(),
      previousTokens: z.number(),
      incomplete: z.boolean(),
      threads: z.array(threadUsageSchema),
    }).strict(),
  },
  getThreads: {
    input: z.object({
      ...scopeFields,
      projectPath: z.string().max(16384),
      projectHostId: z.string().min(1).max(128),
    }).strict().refine(validRange, "Choose up to 90 days"),
    output: z.array(threadUsageSchema),
  },
});

type UsageCliOptions =
  | { days: 7 | 30 | 90; force: boolean }
  | { error: string };

function parseCliOptions(argv: readonly string[]): UsageCliOptions {
  if (argv[0] !== "show") {
    return { error: `Expected \"show\". Usage: ${RECEIPTS_COMMAND}` };
  }

  let days: 7 | 30 | 90 = 30;
  let force = false;
  let sawDays = false;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--days") {
      const value = argv[i + 1];
      if (
        sawDays ||
        value === undefined ||
        !["7", "30", "90"].includes(value)
      ) {
        return {
          error: `--days must be specified once as 7, 30, or 90. Usage: ${RECEIPTS_COMMAND}`,
        };
      }
      days = Number(value) as 7 | 30 | 90;
      sawDays = true;
      i += 1;
    } else if (arg === "--force") {
      if (force) {
        return { error: `--force must not be repeated. Usage: ${RECEIPTS_COMMAND}` };
      }
      force = true;
    } else {
      return { error: `Unknown argument: ${arg}. Usage: ${RECEIPTS_COMMAND}` };
    }
  }

  return { days, force };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    cursorEnabled: {
      type: "boolean",
      label: "Include Cursor usage",
      description:
        "Read Cursor's local auth read-only and include account-level usage from cursor.com. The token is held in memory only.",
      default: false,
    },
    cursorDatabasePath: {
      type: "string",
      label: "Cursor auth database path",
      description:
        "Optional override for Cursor's state.vscdb path. Leave blank to use the platform default.",
      default: "",
    },
  });

  const scanner = new UsageScanner({
    dataDir: RECEIPTS_DATA_DIR,
    log: (message) => bb.log.info(message),
  });

  async function cursorOptions() {
    const values = await settings.get();
    return {
      enabled: values.cursorEnabled,
      databasePath: values.cursorDatabasePath || undefined,
    };
  }

  const hostClient = bb.hosts.experimental_client({ contract: hostContract });
  const identity = machineKey().catch(() => undefined);
  const localHostId = readFile(join(bb.server.experimental_dataDir, "host-id"), "utf8")
    .then((id) => id.trim()).catch(() => "");
  let machines: UsageHost[] = [];

  async function resolveProjects(merged: MergedUsage, localId: string): Promise<MergedUsage> {
    const catalog = await bb.sdk.projects.list({ includePersonal: true })
      .then(catalogFromBbProjects).catch(() => []);
    const pathsByEnvironment = new Map<string, string>();
    const environmentIds = new Set(merged.projects.map(environmentIdFromProjectRow)
      .filter((id): id is string => id !== null));
    const envs = [...environmentIds];
    for (let start = 0; start < envs.length; start += 12) {
      await Promise.all(envs.slice(start, start + 12).map(async (environmentId) => {
        try {
          const environment = await bb.sdk.environments.get({ environmentId });
          pathsByEnvironment.set(environmentId, environment.projectId);
        } catch {
          // Archived usage can outlive a workspace.
        }
      }));
    }
    const projects = merged.hosts.flatMap((host) => {
      const expectedId = host.id === LOCAL ? localId : host.id;
      const hostCatalog = catalog.map((project) => ({
        ...project,
        paths: project.hostPaths?.filter((source) => source.hostId === expectedId ||
          (!source.hostId && host.id === LOCAL)).map((source) => source.path) ?? [],
      }));
      const rows = merged.projects.filter((row) => row.hostId === host.id).map((row) => ({
        ...row,
        projectId: pathsByEnvironment.get(environmentIdFromProjectRow(row) ?? ""),
      }));
      return applyProjectCatalog(rows, hostCatalog, host.id === LOCAL);
    });
    return { ...merged, projects: finalizeProjectRows(projects, merged.costUsd) };
  }

  async function readUsage(input: ReadSummaryOptions & { hostId?: string; includeSessions?: boolean; resolveProjectNames?: boolean }): Promise<{
    merged: MergedUsage; buckets: UsageBucket[];
  }> {
    const { hostId, includeSessions, resolveProjectNames = true, ...window } = input;
    const [listed, localKey, localId] = await Promise.all([
      bb.sdk.hosts.list({ type: "persistent" }).catch(() => null),
      identity,
      localHostId,
    ]);
    if (listed) {
      machines = listed.filter((host) => host.id !== localId && host.lifecycle.phase !== "destroyed")
        .map((host) => ({ id: host.id, name: host.name,
          status: host.status === "connected" && host.lifecycle.phase === "active" ? "available" : "offline" }));
    }
    const hosts: UsageHost[] = [
      { id: LOCAL, name: listed?.find((host) => host.id === localId)?.name ?? "This machine", status: "available" },
      ...machines.map((host) => ({ ...host, status: listed ? host.status : "unavailable" as const })),
    ];
    const eligible = hosts.filter((host) => host.status === "available" && (!hostId || host.id === hostId));
    const readLocal = eligible.some((host) => host.id === LOCAL)
      ? cursorOptions().then((cursor) => scanner.readSummary({ ...window, cursor }))
      : Promise.resolve(null);
    const remotes = eligible.filter((host) => host.id !== LOCAL);
    const remoteSummaries: Array<{ host: UsageHost; key: string; summary: UsageSummary }> = [];
    const remoteRead = (async () => {
      for (let start = 0; start < remotes.length; start += 6) {
        const batch = await Promise.all(remotes.slice(start, start + 6).map(async (host) => {
          try {
            const response = await hostClient.call("readUsage", {
              ...window, ...(localKey ? { excludeMachineKey: localKey } : {}),
              ...(includeSessions ? { includeSessions } : {}),
            }, { hostId: host.id, timeoutMs: 50_000 });
            if (response.summary) return { host, key: response.machineKey, summary: response.summary };
            if (hostId === host.id) {
              const { summary } = await scanner.readSummary({ ...window, cursor: await cursorOptions() });
              return { host, key: response.machineKey, summary };
            }
            hosts.splice(hosts.indexOf(host), 1);
          } catch {
            host.status = "unavailable";
          }
          return null;
        }));
        for (const entry of batch) if (entry) remoteSummaries.push(entry);
      }
    })();
    const [local] = await Promise.all([readLocal, remoteRead]);
    const summaries = local ? [{ host: hosts[0], key: localKey ?? LOCAL, summary: local.summary }] : [];
    const seen = new Set(summaries.map(({ key }) => key));
    for (const entry of remoteSummaries) {
      if (!seen.has(entry.key)) summaries.push(entry);
      else hosts.splice(hosts.indexOf(entry.host), 1);
      seen.add(entry.key);
    }
    const buckets = summaries.flatMap(({ host, summary }) =>
      summary.buckets.map((bucket) => ({ ...bucket, hostId: host.id })));
    const sources = summaries.flatMap(({ host, summary }) =>
      summary.sources.map((source) => ({ ...source, hostId: host.id })));
    const first = summaries[0]?.summary;
    const summary: UsageSummary = {
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      timeZone: input.timeZone,
      readAt: first?.readAt ?? new Date().toISOString(),
      buckets,
      sources,
      pricing: first?.pricing ?? { status: "unavailable", source: "", fetchedAt: null, knownModels: 0 },
      scanDurationMs: Math.max(0, ...summaries.map(({ summary }) => summary.scanDurationMs)),
      sessions: summaries.reduce((count, { summary }) => count + summary.sessions, 0),
    };
    const usage = {
      ...mergeSummary(summary), hosts,
      ...(local ? { cache: local.merged.cache } : {}),
    };
    const merged = resolveProjectNames ? await resolveProjects(usage, localId) : usage;
    return { merged, buckets };
  }

  bb.rpc.register(rpcContract, {
    async getUsage(input) {
      return (await readUsage(input)).merged;
    },
    async getWeeklyRecap({ timeZone, hostId }) {
      const { week, previous } = recapWindows(new Date(), timeZone);
      const [current, earlier] = await Promise.all([
        readUsage({ ...week, hostId, includeSessions: true }),
        readUsage({ ...previous, hostId, resolveProjectNames: false }),
      ]);
      const threads = [];
      const projects = current.merged.projects.filter((project) => project.totalTokens > 0);
      for (let offset = 0; offset < projects.length; offset += 3) {
        const batch = await Promise.all(projects.slice(offset, offset + 3)
          .map((project) => resolveThreadUsage(bb, current.buckets, project)));
        threads.push(...batch);
      }
      const incomplete = [current.merged, earlier.merged].some(({ hosts, sources }) =>
        hosts.some((host) => (!hostId || host.id === hostId) && host.status !== "available") ||
        sources.some((source) => source.status === "failed" || source.status === "partial"));
      return {
        sinceDay: week.sinceDay,
        untilDay: week.untilDay,
        totalTokens: current.merged.totalTokens,
        previousTokens: earlier.merged.totalTokens,
        incomplete,
        threads: topRecapThreads(threads),
      };
    },
    async getThreads({ projectPath, projectHostId, hostId: _host, ...input }) {
      const { merged, buckets } = await readUsage({ ...input, hostId: projectHostId });
      const project = merged.projects.find((row) => row.hostId === projectHostId && row.projectPath === projectPath);
      if (!project) return [];
      if (projectHostId === LOCAL || buckets.some((bucket) => bucket.sessionId.length > 0)) {
        return resolveThreadUsage(bb, buckets, project);
      }
      const paths = project.paths ?? [project.projectPath];
      const scoped: UsageBucket[] = [];
      for (let offset = 0; offset < paths.length; offset += 1000) {
        const response = await hostClient.call("readUsage", {
          ...input, force: false, refresh: false, projectPaths: paths.slice(offset, offset + 1000),
        }, { hostId: projectHostId, timeoutMs: 50_000 });
        for (const bucket of response.summary?.buckets ?? []) scoped.push({ ...bucket, hostId: projectHostId });
      }
      return resolveThreadUsage(bb, scoped, project);
    },
  });

  bb.onDispose(() => scanner.flush());

  bb.cli.register({
    name: "receipts",
    summary: "Show Claude / Codex / Hermes / OpenCode / Pi / Cursor usage totals",
    commands: [
      {
        name: "show",
        summary: "Print usage for a window (default 30 days)",
        usage: "bb receipts show [--days 7|30|90] [--force]",
      },
    ],
    async run(argv) {
      const options = parseCliOptions(argv);
      if ("error" in options) {
        return { exitCode: 2, stderr: `${options.error}\n` };
      }
      const { sinceDay, untilDay, timeZone } = makeWindow(options.days);
      const { merged } = await readUsage({
        sinceDay,
        untilDay,
        timeZone,
        force: options.force,
      });
      const cursorSource = merged.sources.find(
        (source) => source.provider === "cursor",
      );
      const visibleProviders = merged.providers.filter(
        (provider) =>
          provider.provider !== "cursor" ||
          (cursorSource !== undefined && cursorSource.path !== "(disabled)"),
      );
      const cursorWarning =
        cursorSource &&
        cursorSource.path !== "(disabled)" &&
        cursorSource.status !== "ok"
          ? `Warning: Cursor usage is ${cursorSource.status}: ${
              cursorSource.message || "source unavailable."
            }`
          : null;

      const cacheLabel = merged.cache.summaryHit
        ? "summary cache"
        : `${merged.cache.fileHits} file hits / ${merged.cache.filesParsed} parsed`;

      const lines = [
        `Usage ${sinceDay} to ${untilDay}`,
        `Token cost: $${merged.costUsd.toFixed(2)} ($${merged.costQuality.estimatedUsd.toFixed(2)} estimated)`,
        ...(merged.costQuality.unpricedRecords > 0
          ? [`Unpriced: ${merged.costQuality.unpricedTokens} tokens`]
          : []),
        ...(cursorWarning ? [cursorWarning] : []),
        ...merged.hosts.filter((host) => host.status !== "available")
          .map((host) => `  ${host.name}: ${host.status}`),
        ...visibleProviders.map(
          (provider) =>
            `  ${provider.provider}: $${provider.costUsd.toFixed(2)} (${provider.totalTokens} tokens)`,
        ),
        ...(merged.projects.length > 0
          ? [
              "Projects:",
              ...merged.projects.map(
                (project) =>
                  `  ${project.project}: $${project.costUsd.toFixed(2)} (${project.totalTokens} tokens)`,
              ),
            ]
          : []),
        `Sessions: ${merged.sessions}`,
        `Scan: ${merged.scanDurationMs}ms · ${cacheLabel} · pricing ${merged.pricing.status}`,
      ];
      return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
    },
  });
}
