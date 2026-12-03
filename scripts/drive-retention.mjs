import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { backupMessage } from "./backup.mjs";
import { BackupError, privateDriveConfig } from "./drive-transfer.mjs";
import { fileFingerprint } from "./postgres-backup-capture.mjs";

const remote = "nutrition-backup:";
const idPattern = /^[A-Za-z0-9_-]{10,128}$/;
const receiptSuffix = ".verified.json";
const archivePattern = /^nutrition-\d{4}-\d\d-\d\dT\d{9}Z-[1-9]\d{0,19}-[1-9]\d{0,8}\.tar\.gz\.age$/;
const maxReceiptBytes = 1024;
const configFailure = "Set the Drive folder ID, private config file and new private report path.";
const invalidListing = "Drive folder listing could not be verified.";

function outsideGit(path) {
  // Check real parents so a junction into a checkout cannot redirect private files.
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    if (existsSync(join(directory, ".git"))) return false;
    if (directory === dirname(directory)) return true;
  }
}

function validEntry(entry) {
  return entry.IsDir === false && entry.Path === entry.Name &&
    typeof entry.ID === "string" && idPattern.test(entry.ID) &&
    Number.isSafeInteger(entry.Size) && entry.Size > 0 && entry.Size < Number.MAX_SAFE_INTEGER &&
    typeof entry.ModTime === "string" && Number.isFinite(Date.parse(entry.ModTime));
}

function matchingReceipt(bytes, archive) {
  let receipt;
  try {
    receipt = JSON.parse(bytes);
  } catch {
    return undefined;
  }
  if (!receipt || Object.keys(receipt).sort().join(",") !== "archive,bytes,capturedAt,id,sha256,version" ||
    receipt.version !== 1 || receipt.archive !== archive.Name || receipt.id !== archive.ID || receipt.bytes !== archive.Size ||
    typeof receipt.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.sha256) ||
    typeof receipt.capturedAt !== "string") return undefined;
  const time = Date.parse(receipt.capturedAt);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== receipt.capturedAt ||
    !archive.Name.startsWith("nutrition-" + receipt.capturedAt.replace(/[:.]/g, "") + "-")) return undefined;
  return receipt;
}

function listingFingerprint(files) {
  return files.map(({ Name, Path, ID, Size, IsDir, ModTime }) => JSON.stringify([Name, Path, ID, Size, IsDir, ModTime]))
    .sort().join("\n");
}

function driveReader(run, env, configPath, folder, work) {
  const flags = ["--config", configPath, "--drive-root-folder-id", folder,
    "--drive-skip-shortcuts", "--retries", "1", "--log-level", "ERROR"];
  const toolEnv = Object.fromEntries([
    ...Object.entries(env).filter(([name]) => /^(PATH|SYSTEMROOT|WINDIR)$/i.test(name)),
    ...["HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP"].map((name) => [name, work]),
  ]);
  const command = (args, failure) => {
    try {
      const result = run("rclone", args, {
        cwd: work, env: toolEnv, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024, timeout: 300_000, killSignal: "SIGKILL", windowsHide: true,
      });
      if (result.status === 0) return result.stdout;
    } catch {
      // Process errors and child output can contain private configuration.
    }
    throw new BackupError(failure);
  };
  const localName = "retention-download";
  const path = join(work, localName);
  return {
    list() {
      const output = command(["lsjson", remote, ...flags], invalidListing);
      try {
        const files = JSON.parse(output);
        if (Array.isArray(files) && files.every((entry) => entry && typeof entry.Name === "string" &&
          typeof entry.IsDir === "boolean")) return files;
      } catch {
        // Malformed output is never logged.
      }
      throw new BackupError(invalidListing);
    },
    async download(entry, read) {
      try {
        // The destination is a fixed local filename in the private working directory.
        command(["backend", "copyid", ...flags, "--max-transfer", String(entry.Size + 1) + "B",
          "--", remote, entry.ID, localName], "Drive verification download failed.");
        return await read(path);
      } finally {
        await rm(path, { force: true });
      }
    },
  };
}

async function planRetention(drive) {
  const files = drive.list();
  const byName = new Map();
  const byId = new Map();
  const candidateNames = new Set();
  for (const entry of files) {
    if (!byName.has(entry.Name)) byName.set(entry.Name, []);
    byName.get(entry.Name).push(entry);
    byId.set(entry.ID, (byId.get(entry.ID) ?? 0) + 1);
    const name = entry.Name.endsWith(receiptSuffix) ? entry.Name.slice(0, -receiptSuffix.length) : entry.Name;
    if (archivePattern.test(name)) candidateNames.add(name);
  }

  const verified = [];
  const skipped = { incomplete: 0, invalid: 0, ambiguous: 0 };
  for (const name of candidateNames) {
    const archives = byName.get(name) ?? [];
    const receipts = byName.get(name + receiptSuffix) ?? [];
    if (archives.length > 1 || receipts.length > 1 ||
      [...archives, ...receipts].some(({ ID }) => typeof ID === "string" && byId.get(ID) > 1)) {
      skipped.ambiguous++;
      continue;
    }
    const [archive] = archives;
    const [receiptFile] = receipts;
    if (!archive || !receiptFile) {
      skipped.incomplete++;
      continue;
    }
    if (!validEntry(archive) || !validEntry(receiptFile) || receiptFile.Size > maxReceiptBytes) {
      skipped.invalid++;
      continue;
    }
    const receipt = await drive.download(receiptFile, async (path) => {
      if ((await stat(path)).size !== receiptFile.Size) return undefined;
      return matchingReceipt(await readFile(path, "utf8"), archive);
    });
    if (!receipt) {
      skipped.invalid++;
      continue;
    }
    const { bytes, sha256 } = await drive.download(archive, fileFingerprint);
    if (bytes !== receipt.bytes || sha256 !== receipt.sha256) {
      skipped.invalid++;
      continue;
    }
    verified.push({
      archive: receipt.archive, archiveId: archive.ID, receiptId: receiptFile.ID,
      capturedAt: receipt.capturedAt, bytes, sha256,
    });
  }

  if (listingFingerprint(drive.list()) !== listingFingerprint(files)) {
    throw new BackupError("Drive folder changed during verification. No retention report was written.");
  }
  verified.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt) || b.archive.localeCompare(a.archive, "en", { numeric: true }));
  return {
    keep: verified.slice(0, 4),
    proposedDeletions: skipped.ambiguous === 0 ? verified.slice(4) : [],
    skipped,
  };
}

export async function runRetentionDryRun(env, { run = spawnSync, tempRoot = tmpdir() } = {}) {
  const { BACKUP_DRIVE_FOLDER_ID: folder, BACKUP_RCLONE_CONFIG_FILE: source, BACKUP_RETENTION_REPORT_FILE: report } = env;
  if (env.GITHUB_ACTIONS === "true" || typeof folder !== "string" || !idPattern.test(folder) ||
    !source || !isAbsolute(source) || !report || !isAbsolute(report)) throw new BackupError(configFailure);
  const sourcePath = await realpath(source);
  const reportPath = join(await realpath(dirname(report)), basename(report));
  const scratchParent = await realpath(tempRoot);
  if (!outsideGit(sourcePath) || !outsideGit(reportPath) || !outsideGit(join(scratchParent, "retention-scratch")) ||
    existsSync(reportPath)) throw new BackupError(configFailure);
  const info = await stat(sourcePath);
  if (!info.isFile() || info.size === 0 || info.size > 36 * 1024) throw new BackupError(configFailure);
  const config = privateDriveConfig((await readFile(sourcePath)).toString("base64"));

  const work = await mkdtemp(join(scratchParent, "nutrition-retention-"));
  try {
    const configPath = join(work, "drive.conf");
    await writeFile(configPath, config, { flag: "wx", mode: 0o600 });
    const plan = await planRetention(driveReader(run, env, configPath, folder, work));
    await writeFile(reportPath, JSON.stringify({
      version: 1, mode: "dry-run", folderId: folder, checkedAt: new Date().toISOString(), ...plan,
    }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return { kept: plan.keep.length, proposed: plan.proposedDeletions.length, skipped: plan.skipped };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length > 2 && !(process.argv.length === 3 && process.argv[2] === "--dry-run")) {
      throw new BackupError("Only dry-run retention is supported.");
    }
    const { kept, proposed, skipped } = await runRetentionDryRun(process.env);
    console.log("Retention dry run: " + kept + " kept, " + proposed + " proposed; skipped " +
      skipped.incomplete + " incomplete, " + skipped.invalid + " invalid, " + skipped.ambiguous + " ambiguous. Review the private report.");
  } catch (error) {
    console.error(backupMessage(error));
    process.exitCode = 1;
  }
}
