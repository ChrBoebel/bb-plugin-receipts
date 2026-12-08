import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { localDayEndMs, localDayStartMs } from "./format";
import type { UsageProviderKind, UsageRecord, UsageSource } from "./types";

export interface UsageDatabaseResult {
  records: UsageRecord[];
  source: UsageSource;
  fingerprint: string;
}

/** Just the columns needed to resolve a session's working directory. */
interface HermesDirectoryRow {
  id: unknown;
  cwd: unknown;
  model_config: unknown;
  parent_session_id: unknown;
}

interface HermesRow extends HermesDirectoryRow {
  model: unknown;
  started_at: unknown;
  input_tokens: unknown;
  output_tokens: unknown;
  cache_read_tokens: unknown;
  cache_write_tokens: unknown;
  reasoning_tokens: unknown;
  actual_cost_usd: unknown;
  estimated_cost_usd: unknown;
  cost_status: unknown;
  billing_provider: unknown;
}

interface OpenCodeRow {
  id: unknown;
  model: unknown;
  directory: unknown;
  cost: unknown;
  tokens_input: unknown;
  tokens_output: unknown;
  tokens_reasoning: unknown;
  tokens_cache_read: unknown;
  tokens_cache_write: unknown;
  time_created: unknown;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function finiteCost(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function defaultHermesPath(): string {
  const configured = process.env.HERMES_STATE_DB?.trim();
  return configured || NodePath.join(NodeOS.homedir(), ".hermes", "state.db");
}

function defaultOpenCodePath(): string {
  const configured = process.env.OPENCODE_DATABASE_PATH?.trim();
  if (configured) return configured;
  const dataHome =
    process.env.XDG_DATA_HOME?.trim() ||
    NodePath.join(NodeOS.homedir(), ".local", "share");
  return NodePath.join(dataHome, "opencode", "opencode.db");
}

async function databaseExists(path: string): Promise<boolean> {
  try {
    return (await NodeFS.stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function sourceResult(
  provider: UsageProviderKind,
  path: string,
  records: UsageRecord[],
  status: UsageSource["status"],
  message: string | null = null,
): UsageDatabaseResult {
  const source: UsageSource = {
    provider,
    path,
    status,
    scannedFiles: status === "ok" ? 1 : 0,
    skippedFiles: status === "failed" ? 1 : 0,
    distinctSessions: new Set(records.map((record) => record.sessionId)).size,
    message,
  };
  // The committed rows can change while the SQLite main file is unchanged
  // (WAL mode). Hash the data actually used by the summary.
  const hash = createHash("sha256").update(JSON.stringify(source));
  for (const record of records) hash.update(JSON.stringify(record));
  return { records, source, fingerprint: hash.digest("hex") };
}

async function readDatabase<T>(
  databasePath: string,
  read: (database: DatabaseSync) => T,
): Promise<T> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 1000; BEGIN");
    return read(database);
  } finally {
    database.close();
  }
}

function queryRows<T extends object>(
  database: DatabaseSync,
  sql: string,
  ...parameters: Array<string | number>
): T[] {
  return database.prepare(sql).all(...parameters) as T[];
}

function safeDatabaseMessage(provider: string, error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  const upper = text.toUpperCase();
  if (upper.includes("SQLITE_BUSY") || upper.includes("SQLITE_LOCKED")) {
    return `${provider} usage database is busy; try refreshing again.`;
  }
  if (upper.includes("SQLITE_NOTADB")) {
    return `${provider} usage database is not a valid SQLite database.`;
  }
  return `${provider} usage database could not be read.`;
}

/** Bounds the delegation walk and the lookup of out-of-window ancestors. */
const HERMES_MAX_PARENT_DEPTH = 8;

/** SQLite caps host parameters per statement; stay well under it. */
const SQL_PARAMETER_CHUNK = 500;

function chunked<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    out.push(values.slice(index, index + size));
  }
  return out;
}

/**
 * Hermes only fills `sessions.cwd` for CLI runs. ACP sessions — everything bb
 * launches — leave the column null and carry the directory inside the
 * `model_config` JSON instead. Subagents carry neither and inherit it from the
 * session that delegated to them.
 */
function directoryOfSession(row: HermesDirectoryRow): string {
  const direct = stringValue(row.cwd).trim();
  if (direct.length > 0) return direct;
  const config = stringValue(row.model_config);
  if (config.length === 0) return "";
  try {
    const parsed = JSON.parse(config) as { cwd?: unknown };
    return stringValue(parsed.cwd).trim();
  } catch {
    return "";
  }
}

function resolveHermesDirectories(
  database: DatabaseSync,
  rows: readonly HermesRow[],
): Map<string, string> {
  const known = new Map<string, HermesDirectoryRow>();
  for (const row of rows) known.set(stringValue(row.id), row);

  // A subagent's parent may have started before the requested window, so pull
  // the ancestors that the windowed query did not return.
  for (let depth = 0; depth < HERMES_MAX_PARENT_DEPTH; depth++) {
    const missing = [
      ...new Set(
        [...known.values()]
          .map((row) => stringValue(row.parent_session_id))
          .filter((id) => id.length > 0 && !known.has(id)),
      ),
    ];
    if (missing.length === 0) break;
    let found = 0;
    for (const chunk of chunked(missing, SQL_PARAMETER_CHUNK)) {
      const parents = queryRows<HermesDirectoryRow>(
        database,
        `SELECT id, cwd, model_config, parent_session_id
           FROM sessions
          WHERE id IN (${chunk.map(() => "?").join(",")})`,
        ...chunk,
      );
      for (const parent of parents) {
        known.set(stringValue(parent.id), parent);
        found++;
      }
    }
    // Dangling parent ids would otherwise loop until the depth cap.
    if (found === 0) break;
  }

  const resolved = new Map<string, string>();
  for (const row of rows) {
    const seen = new Set<string>();
    let current: HermesDirectoryRow | undefined = row;
    let directory = "";
    while (current !== undefined && seen.size < HERMES_MAX_PARENT_DEPTH) {
      const id = stringValue(current.id);
      if (seen.has(id)) break;
      seen.add(id);
      directory = directoryOfSession(current);
      if (directory.length > 0) break;
      const parentId = stringValue(current.parent_session_id);
      current = parentId.length > 0 ? known.get(parentId) : undefined;
    }
    resolved.set(stringValue(row.id), directory);
  }
  return resolved;
}

export async function readHermesUsage(options: {
  sinceDay: string;
  untilDay: string;
  timeZone: string;
  databasePath?: string;
}): Promise<UsageDatabaseResult> {
  const databasePath = options.databasePath?.trim() || defaultHermesPath();
  try {
    if (!(await databaseExists(databasePath))) return sourceResult("hermes", databasePath, [], "missing");
    const { rows, directories } = await readDatabase(databasePath, (database) => {
      const rows = queryRows<HermesRow>(
        database,
        `SELECT id, model, started_at, cwd, model_config, parent_session_id,
                input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens,
                actual_cost_usd, estimated_cost_usd, cost_status,
                billing_provider
           FROM sessions
          WHERE started_at BETWEEN ? AND ?
          ORDER BY id`,
        localDayStartMs(options.sinceDay, options.timeZone) / 1_000,
        localDayEndMs(options.untilDay, options.timeZone) / 1_000,
      );
      return { rows, directories: resolveHermesDirectories(database, rows) };
    });
    const records = rows.map((row): UsageRecord => {
      const model = stringValue(row.model) || "unknown";
      const billingProvider = stringValue(row.billing_provider);
      const displayModel = billingProvider ? `${billingProvider}/${model}` : model;
      const outputTokens = finiteNonNegative(row.output_tokens);
      const actual = finiteCost(row.actual_cost_usd);
      const estimated = finiteCost(row.estimated_cost_usd);
      const included = row.cost_status === "included";
      return {
        provider: "hermes",
        timestampMs: finiteNonNegative(row.started_at) * 1_000,
        model: displayModel,
        sessionId: stringValue(row.id),
        projectPath: directories.get(stringValue(row.id)) ?? "",
        totals: {
          uncachedInputTokens: finiteNonNegative(row.input_tokens),
          cachedInputTokens: finiteNonNegative(row.cache_read_tokens),
          cacheCreationTokens: finiteNonNegative(row.cache_write_tokens),
          outputTokens,
          reasoningTokens: Math.min(
            finiteNonNegative(row.reasoning_tokens),
            outputTokens,
          ),
        },
        reportedCostUsd: included ? 0 : actual,
        estimatedCostUsd: estimated,
        dedupeKey: stringValue(row.id) || null,
      };
    });
    return sourceResult("hermes", databasePath, records, "ok", "Usage by session start.");
  } catch (error) {
    return sourceResult(
      "hermes",
      databasePath,
      [],
      "failed",
      safeDatabaseMessage("Hermes", error),
    );
  }
}

function openCodeModel(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) return "unknown";
  try {
    const parsed = JSON.parse(value) as { id?: unknown; providerID?: unknown };
    const id = stringValue(parsed.id);
    const provider = stringValue(parsed.providerID);
    if (id && provider) return `${provider}/${id}`;
    return id || value;
  } catch {
    return value;
  }
}

const OPEN_CODE_USAGE_MESSAGE = `
  CASE WHEN json_valid(message.data) THEN
    json_extract(message.data, '$.role') = 'assistant'
    AND json_type(message.data, '$.tokens') = 'object'
  ELSE 0 END`;

const OPEN_CODE_USAGE_COLUMNS = {
  cost: "$.cost",
  tokens_input: "$.tokens.input",
  tokens_output: "$.tokens.output",
  tokens_reasoning: "$.tokens.reasoning",
  tokens_cache_read: "$.tokens.cache.read",
  tokens_cache_write: "$.tokens.cache.write",
} as const;
const openCodeUsageColumns = Object.keys(OPEN_CODE_USAGE_COLUMNS) as Array<keyof typeof OPEN_CODE_USAGE_COLUMNS>;

interface OpenCodeMessageRow extends OpenCodeRow {
  message_id: string;
}

export async function readOpenCodeUsage(options: {
  sinceDay: string;
  untilDay: string;
  timeZone: string;
  databasePath?: string;
}): Promise<UsageDatabaseResult> {
  const databasePath = options.databasePath?.trim() || defaultOpenCodePath();
  const start = localDayStartMs(options.sinceDay, options.timeZone);
  const end = localDayEndMs(options.untilDay, options.timeZone);
  try {
    if (!(await databaseExists(databasePath))) return sourceResult("opencode", databasePath, [], "missing");
    const { events, sessions } = await readDatabase(databasePath, (database) => {
      const hasMessages = database.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'message'",
      ).get();
      const eventFields = openCodeUsageColumns.map((column) =>
        `json_extract(message.data, '${OPEN_CODE_USAGE_COLUMNS[column]}') AS ${column}`).join(", ");
      const events = hasMessages ? queryRows<OpenCodeMessageRow>(
        database,
        `SELECT session.id, session.directory, message.id AS message_id,
                coalesce(json_extract(message.data, '$.providerID') || '/' ||
                         json_extract(message.data, '$.modelID'), session.model) AS model,
                ${eventFields}, message.time_created
           FROM message JOIN session ON session.id = message.session_id
          WHERE message.time_created BETWEEN ? AND ? AND ${OPEN_CODE_USAGE_MESSAGE}
          ORDER BY message.id`,
        start,
        end,
      ) : [];
      // Preserve usage totals from older sessions and from removed messages.
      // Compare against all surviving messages in the session, across days.
      const sessionFields = openCodeUsageColumns.map((column) => hasMessages
        ? `max(0, coalesce(session.${column}, 0) -
            coalesce(sum(json_extract(message.data, '${OPEN_CODE_USAGE_COLUMNS[column]}')), 0)) AS ${column}`
        : `session.${column}`).join(", ");
      const sessions = queryRows<OpenCodeRow>(
        database,
        `SELECT session.id, session.model, session.directory, session.time_created, ${sessionFields}
           FROM session
          ${hasMessages ? `LEFT JOIN message ON message.session_id = session.id AND ${OPEN_CODE_USAGE_MESSAGE}` : ""}
          WHERE session.time_created BETWEEN ? AND ?
          ${hasMessages ? "GROUP BY session.id" : ""}
          ORDER BY session.id`,
        start,
        end,
      ).filter((row) => openCodeUsageColumns.some((column) =>
        finiteNonNegative(row[column]) > (column === "cost" ? 1e-9 : 0)));
      return { events, sessions };
    });
    const records = [...events, ...sessions].filter((row) =>
      openCodeUsageColumns.some((column) => finiteNonNegative(row[column]) > 0),
    ).map((row): UsageRecord => {
      const reasoningTokens = finiteNonNegative(row.tokens_reasoning);
      return {
        provider: "opencode",
        timestampMs: finiteNonNegative(row.time_created),
        model: openCodeModel(row.model),
        sessionId: stringValue(row.id),
        projectPath: stringValue(row.directory),
        totals: {
          uncachedInputTokens: finiteNonNegative(row.tokens_input),
          cachedInputTokens: finiteNonNegative(row.tokens_cache_read),
          cacheCreationTokens: finiteNonNegative(row.tokens_cache_write),
          outputTokens: finiteNonNegative(row.tokens_output) + reasoningTokens,
          reasoningTokens,
        },
        reportedCostUsd: finiteCost(row.cost),
        dedupeKey: "message_id" in row ? `message:${row.message_id}` : `session:${row.id}`,
      };
    });
    return sourceResult("opencode", databasePath, records, "ok",
      sessions.length > 0 ? "Some usage is grouped by session start." : null);
  } catch (error) {
    return sourceResult("opencode", databasePath, [], "failed", safeDatabaseMessage("OpenCode", error));
  }
}
