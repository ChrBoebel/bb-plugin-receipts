const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test, after } = require("node:test");

const compiled = fs.mkdtempSync(path.join(os.tmpdir(), "receipts-ts-"));
after(() => fs.rmSync(compiled, { recursive: true, force: true }));
execFileSync(process.execPath, [
  require.resolve("typescript/bin/tsc"), "lib/scan.ts", "lib/usage-csv.ts", "lib/weekly-recap.ts",
  "--outDir", compiled, "--module", "commonjs", "--moduleResolution", "node",
  "--target", "ES2022", "--types", "node", "--strict",
], { stdio: "inherit" });

const { collapseSessionBuckets, UsageScanner } = require(path.join(compiled, "scan.js"));
const { readTranscriptFile } = require(path.join(compiled, "transcript-file.js"));
const { applyProjectCatalog } = require(path.join(compiled, "projects.js"));
const { usageCsv } = require(path.join(compiled, "usage-csv.js"));

const { recapWindows, topRecapThreads } = require(path.join(compiled, "weekly-recap.js"));

const window = { sinceDay: "2026-12-07", untilDay: "2026-12-08", timeZone: "Europe/Berlin" };
const first = Date.parse("2026-12-07T10:00:00Z");
const next = Date.parse("2026-12-08T10:00:00Z");
const before = Date.parse("2026-08-01T10:00:00Z");

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "receipts-data-"));
  const home = os.homedir;
  const dataDir = path.join(parent, "data");
  const environment = {
    CLAUDE_CONFIG_DIR: path.join(parent, ".claude"),
    CODEX_HOME: path.join(parent, ".codex"),
    HERMES_STATE_DB: path.join(parent, "hermes.sqlite"),
    OPENCODE_DATABASE_PATH: path.join(parent, "opencode.sqlite"),
  };
  const old = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  os.homedir = () => parent;
  t.after(() => {
    os.homedir = home;
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(parent, { recursive: true, force: true });
  });
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, "model-rates.json"), JSON.stringify({
    fetchedAtMs: Date.now(),
    document: { dummy: {
      input_cost_per_token: 2, output_cost_per_token: 4, cache_read_input_token_cost: 1,
      cache_creation_input_token_cost: 3, cache_creation_input_token_cost_above_1hr: 4,
    } },
  }));
  function writeLog(dir, file, rows) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  return { ...environment, dataDir, writeLog };
}

test("committed WAL changes invalidate the summary and OpenCode follows the message date", async (t) => {
  const { OPENCODE_DATABASE_PATH, dataDir } = fixture(t);
  const db = new DatabaseSync(OPENCODE_DATABASE_PATH);
  t.after(() => db.close());
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE session (
      id TEXT PRIMARY KEY, model TEXT, directory TEXT, cost REAL, tokens_input INTEGER,
      tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER,
      time_created INTEGER
    );
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
  `);
  db.prepare("INSERT INTO session VALUES ('recent','dummy','/repo',1,12,4,0,0,0,?),('old','dummy','/old',2,18,4,2,0,0,?)")
    .run(first, before);
  db.prepare("INSERT INTO message VALUES ('request','old',?,?)").run(next, JSON.stringify({
    role: "assistant", providerID: "test", modelID: "dummy",
    tokens: { input: 18, output: 4, reasoning: 2 }, cost: 2,
  }));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const scanner = new UsageScanner({ dataDir });
  const result = await scanner.readSummary(window);
  assert.equal(result.merged.costUsd, 3);
  assert.equal(result.merged.totalTokens, 40);
  assert.equal(result.merged.daily[1].costUsd, 2);
  assert.equal(result.merged.models.some(row => row.model === "test/dummy"), true);

  const mtime = fs.statSync(OPENCODE_DATABASE_PATH).mtimeMs;
  db.exec("UPDATE session SET cost=11 WHERE id='recent'");
  assert.equal(fs.statSync(OPENCODE_DATABASE_PATH).mtimeMs, mtime);
  const originalNow = Date.now;
  Date.now = () => originalNow() + 20_000;
  t.after(() => { Date.now = originalNow; });
  assert.equal((await scanner.readSummary(window)).merged.costUsd, 13);
  db.exec("UPDATE session SET cost=15 WHERE id='recent'");
  assert.equal((await scanner.readSummary({ ...window, refresh: true })).merged.costUsd, 17);
  const scoped = (await scanner.readSummary({ ...window, sinceDay: window.untilDay, provider: "opencode" })).merged;
  assert.equal(scoped.costUsd, 2);
  assert.equal(scoped.sessions, 1);
});

test("reported, estimated and unpriced costs are shown independently", async (t) => {
  const { HERMES_STATE_DB, dataDir } = fixture(t);
  const db = new DatabaseSync(HERMES_STATE_DB);
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions (
    id TEXT, model TEXT, started_at REAL, cwd TEXT, model_config TEXT, parent_session_id TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
    reasoning_tokens INTEGER, actual_cost_usd REAL, estimated_cost_usd REAL, cost_status TEXT, billing_provider TEXT
  )`);
  db.prepare(`INSERT INTO sessions VALUES
    ('estimate','dummy',?,'/test',NULL,NULL,50,5,0,0,0,NULL,1.25,'estimated',NULL),
    ('recorded','unknown',?,'/test',NULL,NULL,50,5,0,0,0,0,2,'included',NULL),
    ('unpriced','unknown',?,'/test',NULL,NULL,50,5,0,0,0,NULL,NULL,NULL,NULL)`)
    .run(first/1000, first/1000, first/1000);
  const { merged } = await new UsageScanner({ dataDir }).readSummary(window);
  assert.deepEqual(merged.costQuality, {
    estimatedUsd: 1.25, reportedUsd: 0, unpricedTokens: 55, unpricedRecords: 1, cacheSavingsUsd: 0,
  });
  const csv = usageCsv({ ...merged, projects: [{ ...merged.projects[0], project: '=HYPERLINK("https://example.test")' }] });
  assert.ok(csv.includes(`"'=HYPERLINK(""https://example.test"")"`));
  assert.ok(csv.includes('"Rate source","Rates fetched"'));
});

test("distinct BB projects and unassigned paths sharing a folder name remain separate", () => {
  const row = (projectPath, costUsd) => ({
    projectPath, costUsd, project: "app", threadId: null, totalTokens: 0, records: 1, costShare: 0,
  });
  const rows = [row("/work/a/app", 1), row("/work/b/app", 9), row("/work/c/app", 2)];
  const catalog = rows.slice(0, 2).map(({ projectPath }, index) => ({
    id: String(index), name: "Customer " + index, kind: "standard", paths: [projectPath],
  }));
  assert.deepEqual(applyProjectCatalog(rows, catalog).map(row => [row.project, row.costUsd]), [
    ["Customer 0", 1], ["Customer 1", 9], ["app", 2],
  ]);
});

test("Claude request copies count once, with the final usage and one-hour rate", async (t) => {
  const { CLAUDE_CONFIG_DIR, dataDir, writeLog } = fixture(t);
  const dir = path.join(CLAUDE_CONFIG_DIR, "projects");
  const entry = (sessionId, timestamp, output_tokens) => ({
    type: "assistant", sessionId, requestId: "req_shared", timestamp: new Date(timestamp).toISOString(),
    cwd: "/" + sessionId,
    message: { id: "msg_shared", model: "dummy", usage: {
      input_tokens: 1, output_tokens, cache_read_input_tokens: 10, cache_creation_input_tokens: 8,
      cache_creation: { ephemeral_1h_input_tokens: 6 },
    } },
  });
  writeLog(dir, "origin.jsonl", [entry("origin", first, 1), entry("origin", first, 5)]);
  writeLog(dir, "fork.jsonl", [entry("fork", next, 5)]);
  const { merged } = await new UsageScanner({ dataDir }).readSummary(window);
  assert.equal(merged.costUsd, 62);
  assert.equal(merged.totalTokens, 24);
  assert.equal(merged.daily.length, 1);
  assert.equal(merged.daily[0].day, window.sinceDay);
  assert.equal(merged.projects[0].projectPath, "/origin");
  assert.equal(merged.costQuality.cacheSavingsUsd, -4);
});

test("Codex keeps equal-size requests and drops repeated cumulative counters", async (t) => {
  const { CODEX_HOME, dataDir, writeLog } = fixture(t);
  const event = (type, payload, timestampMs = first) => ({
    type, timestamp: new Date(timestampMs).toISOString(), payload,
  });
  const delta = { input_tokens: 18, cached_input_tokens: 10, output_tokens: 5, total_tokens: 23 };
  const usage = (total_token_usage, timestampMs) => event("event_msg", {
    type: "token_count", info: { last_token_usage: delta, total_token_usage },
  }, timestampMs);
  const doubled = Object.fromEntries(Object.entries(delta).map(([field, value]) => [field, value * 2]));
  writeLog(path.join(CODEX_HOME, "sessions"), "rollout.jsonl", [
    event("session_meta", { id: "session" }),
    event("turn_context", { model: "dummy", cwd: "/test" }),
    usage(delta, first),
    usage(doubled, first + 100),
    usage(doubled, first + 5_000),
  ]);
  const { merged } = await new UsageScanner({ dataDir }).readSummary(window);
  assert.equal(merged.records, 2);
  assert.equal(merged.totalTokens, 46);
  assert.equal(merged.costUsd, 92);
});

test("growing transcripts resume at a durable byte boundary and keep partial UTF-8 lines", async (t) => {
  const { CODEX_HOME, dataDir, writeLog } = fixture(t);
  const dir = path.join(CODEX_HOME, "sessions");
  const file = path.join(dir, "rollout.jsonl");
  const row = (type, payload) => ({ type, timestamp: new Date(first).toISOString(), payload });
  const count = (n) => row("event_msg", { type: "token_count", info: {
    last_token_usage: { input_tokens: 10, output_tokens: 2 },
    total_token_usage: { input_tokens: 10*n, output_tokens: 2*n },
  }, memo: "😀" });
  writeLog(dir, "rollout.jsonl", [
    row("session_meta", { id: "session" }),
    row("turn_context", { model: "dummy", cwd: "/test" }),
    { type: "padding", filler: "0".repeat(4 * 1024 * 1024) },
    count(1),
  ]);
  const size = fs.statSync(file).size;
  const initial = await new UsageScanner({ dataDir }).readSummary(window);
  assert.equal(initial.merged.totalTokens, 12);
  const tail = Buffer.from(JSON.stringify(count(2)) + "\n");
  fs.appendFileSync(file, tail.subarray(0, tail.length - 4));
  const partial = await new UsageScanner({ dataDir }).readSummary({ ...window, refresh: true });
  assert.equal(partial.merged.totalTokens, 12);
  const cache = JSON.parse(fs.readFileSync(path.join(dataDir, "scan-cache.json")));
  const saved = cache.files[file];
  assert.equal(saved.a.offset, size);
  fs.appendFileSync(file, tail.subarray(tail.length - 4));
  const resumed = await readTranscriptFile(file, "codex", fs.statSync(file).size,
    { size: saved.s, checkpoint: saved.a });
  assert.equal(resumed.start, size);
  assert.equal(resumed.records.length, 1);
  assert.equal(resumed.records[0].model, "dummy");
  const finalUsage = await new UsageScanner({ dataDir }).readSummary({ ...window, refresh: true });
  assert.equal(finalUsage.merged.totalTokens, 24);
  assert.equal(finalUsage.summary.buckets[0].sessionId, "session");
  assert.equal(collapseSessionBuckets(finalUsage.summary.buckets)[0].sessionId, "");
});

test("checkpoint rejects a changed prefix and a replaced transcript", async (t) => {
  const { CLAUDE_CONFIG_DIR, writeLog } = fixture(t);
  const dir = path.join(CLAUDE_CONFIG_DIR, "projects");
  const file = path.join(dir, "test.jsonl");
  writeLog(dir, "test.jsonl", [{ marker: "old" }]);
  const size = fs.statSync(file).size;
  const initial = await readTranscriptFile(file, "claude", size);
  fs.writeFileSync(file, '{"marker":"new"}\n{"more":true}\n');
  const rewritten = await readTranscriptFile(file, "claude", fs.statSync(file).size,
    { size, checkpoint: initial.checkpoint });
  assert.equal(rewritten.start, 0);

  fs.renameSync(file, file + ".old");
  fs.writeFileSync(file, '{"marker":"old"}\n{"more":true}\n');
  const replaced = await readTranscriptFile(file, "claude", fs.statSync(file).size,
    { size, checkpoint: initial.checkpoint });
  assert.equal(replaced.start, 0);
});

test("weekly recap uses the last two complete weeks in the requested time zone", () => {
  const now = new Date("2026-03-29T22:30:00Z");
  const { week, previous } = recapWindows(now, "Europe/Berlin");
  assert.deepEqual(week, { sinceDay: "2026-03-23", untilDay: "2026-03-29", timeZone: "Europe/Berlin" });
  assert.equal(previous.sinceDay, "2026-03-16");
  assert.equal(previous.untilDay, "2026-03-22");
  assert.equal(recapWindows(now, "America/New_York").week.untilDay, "2026-03-22");
});

test("weekly recap counts a linked thread across machines and ranks the top three by tokens", () => {
  const row = (id, totalTokens, threadId = id) => ({ id, name: id, threadId, totalTokens, costUsd: 0 });
  assert.deepEqual(topRecapThreads([
    [row("joined", 40), row("a", 70), row("b", 50), row("unlinked", 200, null)],
    [row("joined", 65), row("c", 30)],
  ]).map(({ id, totalTokens }) => [id, totalTokens]), [["joined", 105], ["a", 70], ["b", 50]]);
});
