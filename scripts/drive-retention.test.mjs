import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { backupMessage } from "./backup.mjs";
import { runRetentionDryRun } from "./drive-retention.mjs";

const settings = "[nutrition-backup]\ntype = drive\nscope = drive.file\nclient_id = sample.apps.googleusercontent.com\n" +
  "client_secret = mock-oauth-secret\ntoken = " + JSON.stringify({
    access_token: "mock-access-token", refresh_token: "mock-refresh-token", token_type: "Bearer",
    expiry: "2020-01-01T00:00:00.000Z",
  }) + "\n";
const folder = "mockFolder12345";
const receiptSuffix = ".verified.json";
const baseTime = Date.UTC(2026, 11, 6, 3, 23);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function object(name, id, bytes, modTime) {
  return { entry: { Name: name, Path: name, ID: id, Size: bytes.length, IsDir: false, ModTime: modTime }, bytes };
}

function backup(index, options = {}) {
  // All fixtures are from the same UTC week.
  const capturedAt = new Date(baseTime + (options.sameTime ? 0 : index * 1000)).toISOString();
  const archive = "nutrition-" + capturedAt.replace(/[:.]/g, "") + "-42-" + index + ".tar.gz.age";
  const ciphertext = Buffer.from("sealed synthetic content for pair " + index);
  const id = "MockArchive" + index;
  const receipt = { version: 1, archive, id, bytes: ciphertext.length, sha256: sha256(ciphertext), capturedAt };
  const receiptBytes = Buffer.from(options.raw ?? JSON.stringify({ ...receipt, ...options.receipt }) + "\n");
  return [
    object(archive, id, options.ciphertext ?? ciphertext, capturedAt),
    object(archive + receiptSuffix, "MockReceipt" + index, receiptBytes, capturedAt),
  ];
}

const backups = (count) => Array.from({ length: count }, (_, i) => backup(i + 1)).flat();

async function fixture(t, files, mode = "") {
  const root = await mkdtemp(join(tmpdir(), "retention-suite-"));
  const tempRoot = join(root, "workspaces");
  await mkdir(tempRoot);
  const source = join(root, "local.conf");
  const report = join(root, "report.json");
  await writeFile(source, settings);
  const env = {
    BACKUP_DRIVE_FOLDER_ID: folder, BACKUP_RCLONE_CONFIG_FILE: source, BACKUP_RETENTION_REPORT_FILE: report,
    BACKUP_DB_PASSWORD: "mock-database-secret", RCLONE_CONFIG_NUTRITION_BACKUP_TOKEN: "mock-override-token",
    BACKUP_RETENTION_ENABLED: "true",
  };
  const calls = [];
  let listing = 0;
  let mockError;
  t.after(async () => {
    try {
      assert.ifError(mockError);
      assert.deepEqual(await readdir(tempRoot), []);
      assert.equal(await readFile(source, "utf8"), settings);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  function run(program, args, options) {
    try {
      calls.push(args);
      assert.equal(program, "rclone");
      assert.ok(args.includes(folder));
      assert.ok(args.includes("--drive-skip-shortcuts"));
      assert.equal(options.stdio[2], "ignore");
      const values = [...args, ...Object.values(options.env)];
      for (const secret of ["mock-oauth-secret", "mock-access-token", "mock-refresh-token", env.BACKUP_DB_PASSWORD,
        env.RCLONE_CONFIG_NUTRITION_BACKUP_TOKEN]) assert.ok(values.every((value) => !value.includes(secret)));
      const config = args[args.indexOf("--config") + 1];
      assert.notEqual(config, source);
      assert.equal(readFileSync(config, "utf8"), settings);
      const fail = () => ({ status: 1, stdout: settings, stderr: env.BACKUP_DB_PASSWORD });
      if (args[0] === "lsjson") {
        assert.equal(args[1], "nutrition-backup:");
        listing++;
        if (mode === "listing-error" || (mode === "second-listing-error" && listing === 2)) return fail();
        if (mode === "invalid-listing") return { status: 0, stdout: JSON.stringify({ secret: settings }) };
        const items = files.map(({ entry }) => ({ ...entry }));
        if (listing === 2 && mode === "changed-listing") items[0].ID = "ChangedArchiveId";
        return { status: 0, stdout: JSON.stringify(listing === 2 ? items.reverse() : items) };
      }
      assert.deepEqual(args.slice(0, 2), ["backend", "copyid"]);
      const [separator, remote, id, destination] = args.slice(-4);
      assert.equal(separator, "--");
      assert.equal(remote, "nutrition-backup:");
      assert.equal(destination, "retention-download");
      const file = files.find(({ entry }) => entry.ID === id);
      assert.ok(file, "download must target an exact listed ID");
      assert.equal(args[args.indexOf("--max-transfer") + 1], String(file.entry.Size + 1) + "B");
      const isReceipt = file.entry.Name.endsWith(receiptSuffix);
      if ((mode === "receipt-error" && isReceipt) || (mode === "archive-error" && !isReceipt)) return fail();
      writeFileSync(join(options.cwd, destination), file.bytes, { flag: "wx" });
      return { status: 0 };
    } catch (error) {
      mockError = error;
      throw error;
    }
  }
  return {
    calls, report,
    execute: (overrides = {}) => runRetentionDryRun({ ...env, ...overrides }, { run, tempRoot }),
    readReport: async () => JSON.parse(await readFile(report, "utf8")),
  };
}

test("dry run keeps the four newest pairs within the same week and proposes exact archive and receipt IDs", async (t) => {
  const files = backups(6).reverse();
  const fixtureRun = await fixture(t, files);
  assert.deepEqual(await fixtureRun.execute(), { kept: 4, proposed: 2, skipped: { incomplete: 0, invalid: 0, ambiguous: 0 } });
  const report = await fixtureRun.readReport();
  assert.equal(report.mode, "dry-run");
  assert.equal(report.folderId, folder);
  assert.deepEqual(report.keep.map(({ archiveId }) => archiveId), [6, 5, 4, 3].map((n) => "MockArchive" + n));
  assert.deepEqual(report.proposedDeletions.map(({ archiveId, receiptId }) => [archiveId, receiptId]),
    [["MockArchive2", "MockReceipt2"], ["MockArchive1", "MockReceipt1"]]);
  assert.ok(fixtureRun.calls.every((args) => args[0] === "lsjson" || (args[0] === "backend" && args[1] === "copyid")));
  assert.doesNotMatch(JSON.stringify(report), /mock-oauth-secret|mock-access-token|mock-refresh-token|sealed synthetic content/);
});

test("keeps all pairs when there are fewer than four", async (t) => {
  const fixtureRun = await fixture(t, backups(3));
  assert.equal((await fixtureRun.execute()).kept, 3);
  assert.deepEqual((await fixtureRun.readReport()).proposedDeletions, []);
});

test("orders equal timestamps by numeric run and attempt without conflating distinct pairs", async (t) => {
  const files = [1, 8, 9, 10, 11].flatMap((n) => backup(n, { sameTime: true }));
  const fixtureRun = await fixture(t, files);
  await fixtureRun.execute();
  const report = await fixtureRun.readReport();
  assert.deepEqual(report.keep.map(({ archiveId }) => archiveId), [11, 10, 9, 8].map((n) => "MockArchive" + n));
  assert.deepEqual(report.proposedDeletions.map(({ archiveId }) => archiveId), ["MockArchive1"]);
});

for (const [label, addDuplicate] of [
  ["duplicate archive name", (files) => ({ ...files[0].entry, ID: "DifferentArchiveId" })],
  ["duplicate receipt name", (files) => ({ ...files[1].entry, ID: "DifferentReceiptId" })],
  ["shared ID under another name", (files) => ({ ...files[0].entry, Name: "unrelated name", Path: "unrelated name" })],
]) {
  test("suppresses all proposals on " + label, async (t) => {
    const files = backups(6);
    files.push({ entry: addDuplicate(files), bytes: files[0].bytes });
    const fixtureRun = await fixture(t, files);
    const result = await fixtureRun.execute();
    assert.equal(result.skipped.ambiguous, 1);
    assert.deepEqual((await fixtureRun.readReport()).proposedDeletions, []);
    assert.ok(fixtureRun.calls.every((args) => !args.includes("MockArchive1") && !args.includes("MockReceipt1")));
  });
}

test("never counts or proposes incomplete, malformed, mismatched, corrupt or unrelated objects", async (t) => {
  const invalidCases = [
    ...backup(7, { raw: "{not json}" }),
    ...backup(8, { receipt: { id: "AnotherArchiveId" } }),
    ...backup(9, { receipt: { capturedAt: "2026-12-05T03:23:00.000Z" } }),
    ...backup(10, { receipt: { version: 99 } }),
    ...backup(11, { receipt: { bytes: 42 } }),
    ...backup(12, { ciphertext: Buffer.from("sealed synthetic content for pair 99") }),
    ...backup(13, { raw: "x".repeat(1025) }),
  ];
  const incomplete = [backup(14)[0], backup(15)[1]];
  const unrelated = object("unrelated report.json", "Unrelated12345", Buffer.from("not a backup"), new Date(baseTime).toISOString());
  const fixtureRun = await fixture(t, [...invalidCases, ...incomplete, unrelated, ...backups(6)]);
  const result = await fixtureRun.execute();
  assert.deepEqual(result, { kept: 4, proposed: 2, skipped: { incomplete: 2, invalid: 7, ambiguous: 0 } });
  assert.deepEqual((await fixtureRun.readReport()).proposedDeletions.map(({ archiveId }) => archiveId),
    ["MockArchive2", "MockArchive1"]);
  assert.ok(fixtureRun.calls.every((args) => !args.includes("Unrelated12345") &&
    !args.includes("MockArchive14") && !args.includes("MockReceipt15") && !args.includes("MockReceipt13")));
});

for (const [mode, reason] of [
  ["listing-error", /listing could not be verified/],
  ["invalid-listing", /listing could not be verified/],
  ["second-listing-error", /listing could not be verified/],
  ["changed-listing", /changed during verification/],
  ["receipt-error", /download failed/],
  ["archive-error", /download failed/],
]) {
  test("leaves no report and hides child output on " + mode, async (t) => {
    const fixtureRun = await fixture(t, backups(5), mode);
    await assert.rejects(fixtureRun.execute(), (error) => {
      const message = backupMessage(error);
      assert.match(message, reason);
      assert.doesNotMatch(message, /mock-|MockArchive|sealed synthetic content/);
      return true;
    });
    assert.ok(!existsSync(fixtureRun.report));
  });
}

test("refuses hosted execution and reports inside a Git working tree before calling rclone", async (t) => {
  const fixtureRun = await fixture(t, backups(5));
  const inside = fileURLToPath(new URL("../retention-report.json", import.meta.url));
  await assert.rejects(fixtureRun.execute({ GITHUB_ACTIONS: "true" }), /private config file/);
  await assert.rejects(fixtureRun.execute({ BACKUP_RETENTION_REPORT_FILE: inside }), /private report path/);
  assert.deepEqual(fixtureRun.calls, []);
});

test("rejects all CLI modes other than dry run", () => {
  const path = fileURLToPath(new URL("./drive-retention.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [path, "--apply"], { encoding: "utf8" });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /^Only dry-run retention is supported\./m);
  assert.equal(child.stdout, "");
});
