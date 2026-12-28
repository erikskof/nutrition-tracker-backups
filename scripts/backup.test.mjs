import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { rootCertificates } from "node:tls";
import { test } from "node:test";
import { backupMessage, postgresImage, runBackup } from "./backup.mjs";
import { chooseWeeklyBackups } from "./drive-transfer.mjs";
import { appFunctions, appTables, dataTables, migrationVersions, m10MigrationVersions, m11MigrationVersions, m11OptionalMacroMigrationVersions, m15MigrationVersions, b2MigrationVersions, offAccountBudgetMigrationVersions, m17MigrationVersions, m18MigrationVersions, backupSchemaVersion, countsSql, archiveDataTables, archiveFunctions } from "./postgres-backup-capture.mjs";

const settings = "[nutrition-backup]\ntype = drive\nscope = drive.file\nclient_id = sample.apps.googleusercontent.com\n" +
  "client_secret = mock-oauth-secret\ntoken = " + JSON.stringify({
    access_token: "mock-access-token", refresh_token: "mock-refresh-token", token_type: "Bearer",
    expiry: "2020-01-01T00:00:00.000Z",
  });
const base64 = (value) => Buffer.from(value).toString("base64");
const env = {
  GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1",
  BACKUP_PRODUCTION_ENABLED: "true", BACKUP_PROJECT_REF: "a".repeat(20),
  BACKUP_DB_HOST: "aws-1-eu-central-1.pooler.supabase.com", BACKUP_DB_PASSWORD: "mock:db\\secret",
  BACKUP_DB_CA_B64: base64(rootCertificates[0]), BACKUP_AGE_RECIPIENT: "age1" + "q".repeat(58),
  BACKUP_DRIVE_FOLDER_ID: "mockFolder42", BACKUP_RCLONE_CONFIG_B64: base64(settings),
  PGHOST: "unexpected-override", PGPASSWORD: "mock-inherited-secret",
  RCLONE_CONFIG_NUTRITION_BACKUP_TOKEN: "mock-inherited-token", BACKUP_RETENTION_ENABLED: "true",
};
const snapshot = "00000001-00000001-1";
const plaintextRow = "synthetic owner nutrition row";
const ciphertext = Buffer.from("sealed synthetic content");
const receiptSuffix = ".verified.json";
const rollout = "2026-12-17 01:02:03.123456+00";
const onboarding = {
  relations: [
    { name: "user_settings", kind: "r", owner: "postgres", rls: true },
    { name: "onboarding_window", kind: "v", owner: "postgres", options: ["security_invoker=true"] },
  ],
  columns: [
    ["user_settings", "onboarding_status", "text", false, "", null],
    ["onboarding_window", "rollout_at", "timestamp with time zone", false, "", null],
    ["onboarding_window", "has_settings", "boolean", false, "", null],
  ],
  constraints: [{ name: "user_settings_onboarding_status_check", table: "user_settings", validated: true,
    definition: "CHECK ((onboarding_status = ANY (ARRAY['offered'::text, 'completed'::text, 'dismissed'::text])))" }],
  onboardingAccess: true,
  onboardingView: ` SELECT '${rollout}'::timestamp with time zone AS rollout_at,
    (s.user_id IS NOT NULL) AS has_settings
   FROM (( SELECT auth.uid() AS id) owner
     LEFT JOIN user_settings s ON ((s.user_id = owner.id)))
  WHERE ((owner.id IS NOT NULL) AND (s.onboarding_status IS NULL));`,
};

const inventory = {
  role: "nutrition_backup", database: "postgres", serverVersion: "17.11", serverVersionNumber: 170011,
  isReadOnly: true, backendTls: true, defaultsReadOnly: true, readAllData: true, authInstances: "0",
  roleInventory: [{ name: "nutrition_backup", login: true, bypassRls: true, createRole: false, createDb: false,
    superuser: false, replication: false }],
  scope: [...dataTables.filter((name) => !name.startsWith("auth.")), "public.daily_nutrition_totals"],
  migrationVersions, security: { functions: appFunctions.map((name) => ({ name })) },
  dependencies: [], counts: Object.fromEntries(dataTables.map((table) => [table, "1"])),
};
const schemaToc = [
  ...appTables.map((name) => "TABLE public " + name + " postgres"),
  "TABLE supabase_migrations schema_migrations postgres",
  "VIEW public daily_nutrition_totals postgres", "POLICY public sample", "FK CONSTRAINT public sample",
  "TRIGGER public sample", "INDEX public sample", "ACL public sample", "DEFAULT ACL public sample",
  ...appFunctions.map((name) => "FUNCTION public " + name + "() postgres"),
];
const toc = (entries) => entries.map((entry, index) => (index + 1) + "; 1 1 " + entry).join("\n");
const success = (stdout = "") => ({ status: 0, stdout });

function mockTools(mode = "") {
  const m17 = mode.startsWith("m17");
  const final = m17 || mode.startsWith("off");
  const approvedTables = m17 ? [...dataTables, "ai_runtime.eligibility"] : dataTables;
  const snapshots = final || mode.startsWith("b2");
  const m15 = snapshots || mode.startsWith("m15");
  const runtime = mode.startsWith("m11") || m15;
  const calls = [];
  const files = new Map();
  const sql = [];
  let activeSnapshot = false;
  let packManifest;
  let injectedError;
  let nextId = 0;
  const inspectCall = (program, args, options) => {
    calls.push({ program, args });
    const childValues = [...args, ...Object.values(options.env)];
    for (const secret of [env.BACKUP_DB_PASSWORD, "mock-oauth-secret", "mock-access-token", "mock-refresh-token",
      env.PGPASSWORD, env.RCLONE_CONFIG_NUTRITION_BACKUP_TOKEN, env.PGHOST, env.BACKUP_RCLONE_CONFIG_B64]) {
      assert.ok(!childValues.some((value) => value.includes(secret)), "secret or override passed to child");
    }
  };

  function start(program, args, options) {
    inspectCall(program, args, options);
    assert.equal(program, "docker");
    assert.ok(args.includes("psql"));
    assert.ok(args.includes(postgresImage));
    assert.ok(args.includes("PGSSLMODE=verify-full"));
    assert.ok(args.includes("PGPORT=5432"));
    assert.ok(args.includes("PGUSER=nutrition_backup." + env.BACKUP_PROJECT_REF));
    const mount = args.find((arg) => arg.startsWith("type=bind,src="));
    const ctl = mount.slice("type=bind,src=".length, mount.indexOf(",dst="));
    assert.ok(readFileSync(join(ctl, "pgpass"), "utf8").endsWith(":mock\\:db\\\\secret\n"));
    assert.ok(!existsSync(join(ctl, "drive.conf")));
    const session = new EventEmitter();
    session.stdout = new PassThrough();
    session.stderr = new PassThrough();
    session.kill = () => session.stdin.end();
    session.stdin = new Writable({
      write(bytes, _, done) {
        const statement = bytes.toString("utf8");
        sql.push(statement);
        if (statement.includes("pg_export_snapshot()")) {
          activeSnapshot = true;
          session.stdout.write(snapshot + "\n");
        }
        if (statement.startsWith("select jsonb_agg(version order by version)")) {
          const versions = mode === "unknown-history" ? [...m10MigrationVersions, "20261211000000"]
            : mode === "m15-history" ? [...m11MigrationVersions, "20261217120000"]
              : m17 ? m17MigrationVersions : final ? offAccountBudgetMigrationVersions : snapshots ? b2MigrationVersions
                : m15 ? m15MigrationVersions : mode === "m11" ? m11MigrationVersions
                  : runtime ? m11OptionalMacroMigrationVersions : mode === "m10" ? m10MigrationVersions : migrationVersions;
          session.stdout.write(JSON.stringify(versions) + "\n");
        }
        if (statement.includes("'migrationVersions'")) {
          const result = structuredClone(inventory);
          for (const key of ["backendTls", "defaultsReadOnly", "readAllData"]) {
            if (!statement.includes("'" + key + "'")) delete result[key];
          }
          if (mode === "m10") result.migrationVersions = m10MigrationVersions;
          if (runtime) {
            result.migrationVersions = m15 ? m15MigrationVersions : mode === "m11" ? m11MigrationVersions : m11OptionalMacroMigrationVersions;
            if (snapshots) result.migrationVersions = final ? offAccountBudgetMigrationVersions : b2MigrationVersions;
            result.runtimeReadOnly = mode !== "off-write";
            result.security.functions = archiveFunctions(result.migrationVersions).map((name) => ({ name }));
          }
          result.hasAiSchema = m17 || mode === "off-ai-schema";
          if (m17) {
            assert.match(statement, /pg_get_viewdef\(v\.oid\)/);
            result.migrationVersions = m17MigrationVersions;
            result.aiBackupReadOnly = mode !== "m17-write";
            result.counts["ai_runtime.eligibility"] = "2";
            result.security.functions = archiveFunctions(m17MigrationVersions).map((name) => ({ name }));
            const detail = Object.fromEntries(["runtimeRole", "objects", "grants", "policies", "view", "dependencies", "transition"]
              .map((key) => [key, mode !== "m17-drift-" + key]));
            result.security.aiRuntime = { detail, passed: Object.values(detail).every(Boolean) };
            if (mode === "m17-changed-history") result.migrationVersions = offAccountBudgetMigrationVersions;
          }
          result.counts["supabase_migrations.schema_migrations"] = String(result.migrationVersions.length);
          if (mode === "m17-history-count") result.counts["supabase_migrations.schema_migrations"] = "0";
          if (m15) {
            result.scope.push("public.onboarding_window");
            Object.assign(result.security, structuredClone(onboarding));
            if (mode === "b2-missing-rpc") result.security.functions.shift();
            if (mode === "off-extra-rpc") result.security.functions.push({ name: "extra" });
            if (mode === "m15-extra") result.scope.push("public.extra");
            if (mode === "m15-grant") result.security.onboardingAccess = false;
            if (mode === "m15-clock") result.security.onboardingView = "SELECT now() AS rollout_at";
            if (mode === "m15-column") result.security.columns[0][3] = true;
            if (mode === "m15-history") result.migrationVersions = [...m11MigrationVersions, "20261217120000"];
          }
          if (mode === "unknown-history") result.migrationVersions = [...m10MigrationVersions, "20261211000000"];
          if (mode === "scope") result.dependencies.push({ schema: "auth", managed: "auth.sessions" });
          if (mode === "tls") result.backendTls = false;
          if (mode === "role") result.roleInventory[0].superuser = true;
          session.stdout.write(JSON.stringify(result) + "\n");
        }
        done();
      },
      final(done) {
        activeSnapshot = false;
        session.stdout.end();
        session.stderr.end();
        session.emit("close", 0);
        done();
      },
    });
    return session;
  }

  function run(program, args, options) {
    try {
      inspectCall(program, args, options);
      assert.equal(options.stdio[2], "ignore");
      const fail = () => ({ status: 1, stdout: settings, stderr: env.BACKUP_DB_PASSWORD });
      if (program === "docker") {
        assert.ok(args.includes(postgresImage));
        const tool = args[args.indexOf("--entrypoint") + 1];
        if (args.includes("--version")) {
          assert.ok(args.includes("--network=none"));
          return success(tool + " (PostgreSQL) 17.12");
        }
        if (tool === "pg_dump") {
          assert.ok(activeSnapshot && args.includes("--snapshot=" + snapshot));
          if (args.includes("--data-only")) {
            assert.deepEqual(args.filter((arg) => arg.startsWith("--table=")), approvedTables.map((table) => "--table=" + table));
          }
          if (args.includes("--schema-only")) {
            assert.equal(args.includes("--schema=off_runtime"), runtime);
            assert.equal(args.includes("--schema=ai_runtime"), m17);
          }
          if (mode === "dump") return fail();
          writeFileSync(options.stdio[1], args.includes("--data-only") ? plaintextRow : "synthetic schema");
          return success();
        }
        assert.equal(tool, "pg_restore");
        assert.ok(!activeSnapshot && args.includes("--network=none") && !args.includes("--mount"));
        if (!args.includes("--list")) return success();
        const raw = readFileSync(options.stdio[0], "utf8");
        if (raw !== plaintextRow) {
          const schema = [...schemaToc];
          if (runtime && mode !== "off-no-schema") schema.push("SCHEMA - off_runtime postgres");
          if (runtime && mode !== "off-no-global") schema.push("TABLE off_runtime request_budget postgres", "FUNCTION public reserve_off_request(text) postgres");
          if (snapshots) {
            if (mode !== "off-no-export") schema.push("FUNCTION public export_account(boolean) postgres");
            if (mode !== "b2-no-recipe") schema.push(mode === "off-signature"
              ? "FUNCTION public read_recipe_snapshot(text) postgres" : "FUNCTION public read_recipe_snapshot(uuid) postgres");
          }
          if ((final && mode !== "off-no-account") || mode === "b2-account") schema.push("TABLE off_runtime account_request_budget postgres");
          if (m17) {
            if (mode !== "m17-missing-schema") schema.push("SCHEMA - ai_runtime postgres");
            schema.push("TABLE ai_runtime control postgres", "TABLE ai_runtime eligibility postgres",
              "TABLE ai_runtime attempt postgres", "VIEW ai_runtime verified_accounts postgres",
              "FUNCTION public transition_ai_attempt(text, text, uuid, uuid, jsonb) " +
                (mode === "m17-wrong-owner" ? "postgres" : "nutrition_ai_runtime"));
          }
          if (m15 && mode !== "m15-missing") schema.push("VIEW public onboarding_window postgres");
          if (mode === "m15-unknown") schema.push("VIEW public unexpected postgres");
          return success(toc(schema));
        }
        const tables = mode === "bad-toc" ? dataTables.slice(1) : [...approvedTables];
        if (mode === "m17-no-eligibility") tables.pop();
        if (mode === "m17-control-data") tables.push("ai_runtime.control");
        if (mode === "m17-attempt-data") tables.push("ai_runtime.attempt");
        if (mode === "off-global-data" || mode === "off-account-data") {
          const table = mode === "off-global-data" ? "request_budget" : "account_request_budget";
          return success(toc([...tables, "off_runtime." + table].map((name) => "TABLE DATA " + name.replace(".", " ") + " postgres")));
        }
        return success(toc(tables.map((table) => "TABLE DATA " + table.replace(".", " ") + " postgres")));
      }
      if (program === "tar") {
        assert.deepEqual(args.slice(4), ["schema.dump", "data.dump", "restore_defaults.sql", "manifest.json"]);
        packManifest = JSON.parse(readFileSync(join(args[3], "manifest.json"), "utf8"));
        assert.match(readFileSync(join(args[3], "restore_defaults.sql"), "utf8"),
          /revoke execute on functions from public;[\s\S]+revoke all on tables from anon, authenticated;/);
        writeFileSync(args[1], plaintextRow);
        return success();
      }
      if (program === "age") {
        if (mode === "age") return fail();
        assert.equal(readFileSync(args.at(-1), "utf8"), plaintextRow);
        writeFileSync(args[4], ciphertext);
        return success();
      }
      assert.equal(program, "rclone");
      assert.ok(!existsSync(join(options.cwd, "backup.tar.gz")) && !existsSync(join(options.cwd, "capture")) &&
        !existsSync(join(options.cwd, "postgres")), "plaintext or DB credentials present during transfer");
      assert.ok(args.includes(env.BACKUP_DRIVE_FOLDER_ID));
      assert.ok(["lsjson", "cat", "copyto"].includes(args[0]), "deletion or unexpected Drive operation");
      if (args[0] === "lsjson") {
        const listing = [...files.entries()].map(([Name, item]) =>
          ({ Name, Path: Name, ID: item.id, Size: item.data.length, IsDir: false }));
        if (mode === "duplicate" && listing.length) listing.push(listing[0]);
        return success(JSON.stringify(listing));
      }
      if (args[0] === "copyto") {
        if (mode === "upload") return fail();
        const name = basename(args[1]);
        const data = readFileSync(args[1]);
        const isReceipt = name.endsWith(receiptSuffix);
        if (isReceipt && mode === "receipt-upload") return fail();
        assert.equal(args[2], "nutrition-backup:" + name);
        assert.ok(args.includes("--immutable"));
        assert.ok(!files.has(name));
        if (!isReceipt) assert.deepEqual(data, ciphertext);
        files.set(name, { id: "mockObject" + ++nextId, data });
        return success();
      }
      const filename = args[1].slice("nutrition-backup:".length);
      const entry = files.get(filename);
      if (filename.endsWith(receiptSuffix)) {
        return success(mode === "receipt-download" ? "wrong receipt" : entry.data.toString("utf8"));
      }
      if (mode === "download") return fail();
      if (mode === "identity") entry.id = "changedObjectId";
      const bytes = Buffer.from(entry.data);
      if (mode === "checksum") bytes[0] ^= 0xff;
      writeFileSync(options.stdio[1], bytes);
      return success();
    } catch (error) {
      injectedError = error;
      throw error;
    }
  }

  return { run, start, calls, files, sql, manifest: () => packManifest, injectedError: () => injectedError };
}

async function fixture(t, mode) {
  const tempRoot = await mkdtemp(join(tmpdir(), "mock-backup-suite-"));
  const mock = mockTools(mode);
  t.after(async () => {
    try {
      assert.ifError(mock.injectedError());
      assert.deepEqual(await readdir(tempRoot), []);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
  return { ...mock, execute: (overrides = {}) => runBackup({ ...env, ...overrides }, { ...mock, tempRoot }) };
}

for (const event of ["schedule", "workflow_dispatch"]) {
  test(event + " on main exports one snapshot, sends only ciphertext and verifies the receipt", async (t) => {
    const f = await fixture(t);
    const receipt = await f.execute({ GITHUB_EVENT_NAME: event });
    assert.match(f.sql[0], /repeatable read read only;\nset local row_security = off/);
    assert.equal(f.sql.at(-1), "commit;\n");
    assert.deepEqual(f.manifest().scope.dataTables, dataTables);
    assert.deepEqual(f.manifest().migrationVersions, migrationVersions);
    assert.equal(f.manifest().sourceCommit, env.GITHUB_SHA);
    assert.equal(f.files.size, 2);
    assert.equal(receipt.id, f.files.get(receipt.archive).id);
    assert.equal(receipt.bytes, ciphertext.length);
    assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(JSON.parse(f.files.get(receipt.archive + receiptSuffix).data), receipt);
    assert.ok(!JSON.stringify(receipt).includes(plaintextRow));
    assert.deepEqual(f.calls.filter(({ program }) => program === "rclone").map(({ args }) => args[0]),
      ["lsjson", "lsjson", "copyto", "lsjson", "cat", "lsjson", "copyto", "lsjson", "cat", "lsjson", "lsjson"]);
  });
}

test("captures the exact M10 migration history with the same archive format", async (t) => {
  const f = await fixture(t, "m10");
  await f.execute();
  assert.equal(f.manifest().formatVersion, 1);
  assert.deepEqual(f.manifest().migrationVersions, m10MigrationVersions);
  assert.deepEqual(f.manifest().scope.dataTables, dataTables);
});


test("captures M11 provenance while omitting volatile request budget rows", async (t) => {
  const f = await fixture(t, "m11");
  await f.execute();
  assert.equal(f.manifest().formatVersion, 1);
  assert.deepEqual(f.manifest().migrationVersions, m11MigrationVersions);
  assert.deepEqual(f.manifest().scope.schemaSchemas, ["public", "supabase_migrations", "off_runtime"]);
  assert.deepEqual(f.manifest().scope.dataTables, dataTables);
});

for (const [mode, versions] of [["m11-macros", m11OptionalMacroMigrationVersions], ["m15", m15MigrationVersions]]) {
  test("preserves exact history, runtime schema and snapshot inventory for " + mode, async (t) => {
    const f = await fixture(t, mode);
    await f.execute();
    const manifest = f.manifest();
    assert.deepEqual(manifest.migrationVersions, versions);
    assert.deepEqual(manifest.scope.schemaSchemas, ["public", "supabase_migrations", "off_runtime"]);
    assert.deepEqual(manifest.scope.dataTables, dataTables);
    if (mode === "m15") assert.equal(manifest.security.onboardingView, onboarding.onboardingView);
  });
}

test("only complete, ordered snapshot histories extend M15", () => {
  const pair = [...m15MigrationVersions, "20261219120000", "20261219121000"];
  const last = "20261219122000";
  assert.equal(backupSchemaVersion(pair), "B2");
  assert.equal(backupSchemaVersion([...pair, last]), "OFF account budget");
  for (const invalid of [pair.slice(0, -1), [...m15MigrationVersions, pair.at(-1)], [...m15MigrationVersions, last],
    [...m15MigrationVersions, pair.at(-1), pair.at(-2)], [...pair, last, last], [...pair, "20261219123000"]]) {
    assert.equal(backupSchemaVersion(invalid), null);
  }
});

for (const [mode, versions] of [["b2", b2MigrationVersions], ["off", offAccountBudgetMigrationVersions]]) {
  test("preserves both RPCs and the original cutoff without budget data for " + mode, async (t) => {
    const f = await fixture(t, mode);
    await f.execute();
    const manifest = f.manifest();
    assert.equal(manifest.formatVersion, 1);
    assert.deepEqual(manifest.migrationVersions, versions);
    assert.deepEqual(manifest.scope.schemaSchemas, ["public", "supabase_migrations", "off_runtime"]);
    assert.equal(manifest.security.onboardingView, onboarding.onboardingView);
    assert.deepEqual(manifest.security.functions.map(({ name }) => name), [
      "export_account", "log_entries_require_source", "read_recipe_snapshot", "reserve_off_request",
      "save_food", "save_recipe", "set_updated_at",
    ]);
    assert.equal(manifest.scope.dataTables.length, 10);
    assert.ok(manifest.scope.dataTables.every((table) => !table.startsWith("off_runtime.")));
    assert.doesNotMatch(countsSql, /off_runtime|request_budget/);
  });
}

for (const mode of ["off-write", "off-no-schema", "off-no-global", "off-no-account", "off-no-export", "b2-no-recipe",
  "off-signature", "off-global-data", "off-account-data", "b2-account", "b2-missing-rpc", "off-extra-rpc",
  "m15-extra", "m15-grant", "m15-clock", "m15-column", "m15-history", "m15-missing", "m15-unknown"]) {
  test("rejects schema drift before packaging: " + mode, async (t) => {
    const f = await fixture(t, mode);
    await assert.rejects(f.execute(), /archive validation failed/);
    assert.ok(f.calls.every(({ program }) => program === "docker"));
  });
}

test("rejects unknown history before either dump or transfer", async (t) => {
  const f = await fixture(t, "unknown-history");
  await assert.rejects(f.execute(), /archive validation failed/);
  assert.equal(f.sql.at(-1), "rollback;\n");
  assert.ok(f.calls.every(({ program, args }) => program === "docker" &&
    (!args.includes("pg_dump") || args.includes("--version"))));
});

for (const [scenario, overrides] of [
  ["manual activation unset", { BACKUP_PRODUCTION_ENABLED: "" }],
  ["manual run from another branch", { GITHUB_REF: "refs/heads/codex/test" }],
  ["scheduled run from another branch", { GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/codex/test" }],
  ["scheduled activation off", { GITHUB_EVENT_NAME: "schedule", BACKUP_PRODUCTION_ENABLED: "false" }],
  ["tag named main", { GITHUB_REF: "refs/tags/main" }],
  ["push event", { GITHUB_EVENT_NAME: "push" }],
  ["pull request event", { GITHUB_EVENT_NAME: "pull_request" }],
  ["unexpected database host", { BACKUP_DB_HOST: "localhost" }],
  ["multiline password", { BACKUP_DB_PASSWORD: "multi\nline" }],
  ["invalid CA", { BACKUP_DB_CA_B64: base64("invalid certificate") }],
  ["unrestricted Drive scope", { BACKUP_RCLONE_CONFIG_B64: base64(settings.replace("drive.file", "drive")) }],
  ["Drive folder override", { BACKUP_RCLONE_CONFIG_B64: base64(settings + "\nroot_folder_id = otherDriveId") }],
]) {
  test("rejects unsafe configuration before any tool call: " + scenario, async (t) => {
    const f = await fixture(t);
    await assert.rejects(f.execute(overrides), /disabled|Invalid/);
    assert.deepEqual(f.calls, []);
  });
}

for (const [mode, expected] of [
  ["tls", /TLS/], ["role", /role/], ["dump", /PostgreSQL backup tool failed/], ["scope", /archive validation failed/],
  ["bad-toc", /archive validation failed/], ["age", /encryption failed/],
  ["upload", /upload failed/], ["duplicate", /Duplicate/], ["download", /download failed/],
  ["checksum", /SHA-256/], ["identity", /identity/], ["receipt-upload", /receipt/], ["receipt-download", /receipt/],
]) {
  test("fails safely and removes the private workspace: " + mode, async (t) => {
    const f = await fixture(t, mode);
    await assert.rejects(f.execute(), (error) => {
      const message = backupMessage(error);
      assert.match(message, expected);
      assert.doesNotMatch(message, /mock-|synthetic owner/);
      return true;
    });
    if (["tls", "role", "dump", "scope"].includes(mode)) assert.equal(f.sql.at(-1), "rollback;\n");
    if (["tls", "role", "dump", "scope", "bad-toc", "age"].includes(mode)) assert.equal(f.files.size, 0);
    if (mode !== "receipt-download") assert.ok([...f.files.keys()].every((name) => !name.endsWith(receiptSuffix)));
  });
}

function exampleReceipt(timestamp, run) {
  return { capturedAt: timestamp, id: "ObjectIdExample" + run, version: 1, bytes: 42, sha256: "a".repeat(64),
    archive: "nutrition-" + timestamp.replace(/[:.]/g, "") + "-" + run + "-1.tar.gz.age" };
}

test("retention planning keeps the newest verified backup in each of four UTC weeks", () => {
  const dates = ["2026-12-07", "2026-12-06", "2026-12-04", "2026-11-25", "2026-11-18", "2026-11-11"];
  const receipts = dates.map((date, index) => exampleReceipt(date + "T01:00:00.000Z", index + 1));
  assert.deepEqual(chooseWeeklyBackups(receipts.toReversed()), [receipts[0], receipts[1], receipts[3], receipts[4]]);
  const invalid = { ...receipts[0], id: "differentObjectId" };
  assert.deepEqual(chooseWeeklyBackups([invalid, ...receipts, null]), [receipts[1], receipts[3], receipts[4], receipts[5]]);
});

test("workflow allows only Sunday scheduling and manual runs on main without automatic pruning", () => {
  const yml = readFileSync(new URL("../.github/workflows/backup.yml", import.meta.url), "utf8");
  assert.match(yml, /^on:\r?\n  schedule:\r?\n    - cron: '23 3 \* \* 0'\r?\n  workflow_dispatch:\r?\n\r?\npermissions:\r?\n  contents: read$/m);
  assert.match(yml, /if: \(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\) && github\.ref == 'refs\/heads\/main' && vars\.BACKUP_PRODUCTION_ENABLED == 'true'/);
  assert.match(yml, /^concurrency:\r?\n  group: nutrition-tracker-production-backup\r?\n  cancel-in-progress: false$/m);
  assert.match(yml, /environment: production-backup/);
  assert.doesNotMatch(yml, /delete|purge|trash|upload-artifact|pull_request|BACKUP_RETENTION/);
  const actions = [...yml.matchAll(/uses: actions\/[\w-]+@([a-f0-9]+) # v\d+[^ \r\n]*/g)];
  assert.equal(actions.length, 4);
  assert.ok(actions.every(([, pin]) => pin.length === 40));
  assert.equal((yml.match(/\$\{\{\s*secrets\./g) ?? []).length, 2);
});

test("M17 requires the complete ordered OFF history plus the finalized migration", () => {
  const prior = [...offAccountBudgetMigrationVersions];
  const version = "20261221123000";
  assert.deepEqual(m17MigrationVersions, [...prior, version]);
  assert.equal(backupSchemaVersion([...prior, version]), "M17");
  for (const invalid of [[version], [...prior.slice(0, -1), version], [...prior, version, version],
    [version, ...prior], [...prior, "20261221123001"], [...prior, version, "20261221123001"]]) {
    assert.equal(backupSchemaVersion(invalid), null);
  }
});

test("M17 captures eligibility and the private definitions in a format 1 archive", async (t) => {
  const f = await fixture(t, "m17");
  await f.execute();
  const manifest = f.manifest();
  const expected = [...dataTables, "ai_runtime.eligibility"];
  assert.equal(manifest.formatVersion, 1);
  assert.deepEqual(manifest.migrationVersions, m17MigrationVersions);
  assert.deepEqual(archiveDataTables(m17MigrationVersions), expected);
  assert.deepEqual(manifest.scope.dataTables, expected);
  assert.deepEqual(Object.keys(manifest.counts), expected);
  assert.equal(manifest.counts["ai_runtime.eligibility"], "2");
  assert.deepEqual(manifest.scope.schemaSchemas, ["public", "supabase_migrations", "off_runtime", "ai_runtime"]);
  assert.equal(manifest.security.aiRuntime.passed, true);
  assert.equal(Object.hasOwn(manifest, "aiBackupReadOnly"), false);
});

for (const mode of ["off-ai-schema", "m17-write", "m17-changed-history", "m17-history-count",
  ...["runtimeRole", "objects", "grants", "policies", "view", "dependencies", "transition"].map((key) => "m17-drift-" + key)]) {
  test("rejects inconsistent M17 inventory before dumping: " + mode, async (t) => {
    const f = await fixture(t, mode);
    await assert.rejects(f.execute(), /archive validation failed/);
    assert.equal(f.sql.at(-1), "rollback;\n");
    assert.ok(f.calls.every(({ program, args }) => program === "docker" &&
      (!args.includes("pg_dump") || args.includes("--version"))));
  });
}

for (const mode of ["m17-missing-schema", "m17-wrong-owner", "m17-no-eligibility", "m17-control-data", "m17-attempt-data"]) {
  test("rejects M17 archive drift before encryption: " + mode, async (t) => {
    const f = await fixture(t, mode);
    await assert.rejects(f.execute(), /archive validation failed/);
    assert.ok(f.calls.every(({ program }) => program === "docker"));
  });
}

test("M18 admits only the finalized migration and adds both recipe trigger routines", () => {
  assert.equal(backupSchemaVersion(m18MigrationVersions), "M18");
  assert.equal(backupSchemaVersion([...m18MigrationVersions, "20261227231842"]), null);
  assert.deepEqual(archiveDataTables(m18MigrationVersions), archiveDataTables(m17MigrationVersions));
  assert.deepEqual(archiveFunctions(m18MigrationVersions), [...archiveFunctions(m17MigrationVersions),
    "guard_recipe_ingredients", "require_recipe_ingredients"].sort());
});
