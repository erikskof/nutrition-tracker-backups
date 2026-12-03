import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { X509Certificate } from "node:crypto";
import { pathToFileURL } from "node:url";
import { capturePostgresBackup, verifyManifest } from "./postgres-backup-capture.mjs";
import { BackupError, verifyDriveTransfer, privateDriveConfig } from "./drive-transfer.mjs";

export const postgresImage = "docker.io/library/postgres:17.12-bookworm@sha256:c7a16500f728a9c09731e772f228ee7a29615585e8019772f05b620522f62d03";

function requireCheck(condition, message) {
  if (!condition) throw new BackupError(message);
}

function readConfig(env) {
  requireCheck(env.GITHUB_ACTIONS === "true" && env.GITHUB_REF === "refs/heads/main" &&
    ["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) && env.BACKUP_PRODUCTION_ENABLED === "true",
  "Production backup is disabled or this is not a supported main workflow run.");
  const { BACKUP_PROJECT_REF: project, BACKUP_DB_HOST: host, BACKUP_DB_PASSWORD: password,
    BACKUP_AGE_RECIPIENT: recipient, BACKUP_DRIVE_FOLDER_ID: folder, GITHUB_SHA: commit,
    GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt } = env;
  const invalid = "Invalid backup configuration.";
  requireCheck(/^[a-z0-9]{20}$/.test(project ?? "") && /^aws-\d+-eu-central-1\.pooler\.supabase\.com$/.test(host ?? "") &&
    typeof password === "string" && password.length > 0 && password.length <= 2048 && !/[\x00-\x1f\x7f]/.test(password) &&
    /^(age1[0-9a-z]{58}|age1pq1[0-9a-z]{80,3000})$/.test(recipient ?? "") && /^[A-Za-z0-9_-]{10,128}$/.test(folder ?? "") &&
    /^[a-f0-9]{40}$/.test(commit ?? "") && /^[1-9]\d{0,19}$/.test(runId ?? "") && /^[1-9]\d{0,8}$/.test(attempt ?? ""), invalid);
  const encoded = env.BACKUP_DB_CA_B64 ?? "";
  requireCheck(encoded.length <= 16 * 1024 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded), invalid);
  const certBytes = Buffer.from(encoded, "base64");
  const certificate = certBytes.toString("utf8");
  try {
    requireCheck(certBytes.toString("base64") === encoded &&
      /^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/.test(certificate) &&
      !certificate.includes("PRIVATE KEY") && new X509Certificate(certificate).ca, invalid);
  } catch {
    throw new BackupError(invalid);
  }
  return { host, user: "nutrition_backup." + project, password, certificate, recipient, folder, commit, runId, attempt,
    driveConfig: privateDriveConfig(env.BACKUP_RCLONE_CONFIG_B64) };
}

function childEnvironment(env, work) {
  // Ignore ambient database, rclone, cloud, credential, and proxy settings.
  return Object.fromEntries([...Object.entries(env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR)$/i.test(key)), ["HOME", work], ["USERPROFILE", work], ["TMPDIR", work],
  ["TMP", work], ["TEMP", work], ["LANG", "C.UTF-8"]]);
}

function commandRunner(work, env, run) {
  return (program, args, failure, { inputFile, outputFile, discard } = {}) => {
    let source;
    let destination;
    try {
      if (inputFile) source = openSync(inputFile, "r");
      if (outputFile) destination = openSync(outputFile, "wx", 0o600);
      const result = run(program, args, {
        cwd: work, env, stdio: [source ?? "ignore", destination ?? (discard ? "ignore" : "pipe"), "ignore"],
        encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 300_000, killSignal: "SIGKILL", windowsHide: true,
      });
      requireCheck(result.status === 0, failure);
      return result.stdout;
    } catch {
      // Child output and error objects can include credentials or Auth data.
      throw new BackupError(failure);
    } finally {
      if (source !== undefined) closeSync(source);
      if (destination !== undefined) closeSync(destination);
    }
  };
}

function postgresTools(config, control, env, command, start) {
  function argsFor(tool, args) {
    const online = tool === "psql" || (tool === "pg_dump" && !args.includes("--version"));
    const options = ["run", "--rm", "-i", "--pull=never", "--platform=linux/amd64", "--entrypoint", tool];
    if (online) {
      options.push("--mount", "type=bind,src=" + control + ",dst=/run/backup,readonly");
      const pg = {
        PGHOST: config.host, PGUSER: config.user, PGPORT: "5432", PGDATABASE: "postgres",
        PGPASSFILE: "/run/backup/pgpass", PGSSLMODE: "verify-full", PGSSLROOTCERT: "/run/backup/root.crt",
        PGCONNECT_TIMEOUT: "15", PGOPTIONS: "-c statement_timeout=270000 -c idle_in_transaction_session_timeout=660000",
      };
      for (const [key, value] of Object.entries(pg)) options.push("--env", key + "=" + value);
    } else {
      options.push("--network=none");
    }
    return [...options, postgresImage, ...args];
  }
  return {
    run: (tool, args, io) => command("docker", argsFor(tool, args), "PostgreSQL backup tool failed.", io),
    start: (tool, args) => start("docker", argsFor(tool, args), { env, stdio: "pipe", windowsHide: true }),
  };
}

function validateInventory(inventory) {
  const backup = inventory.roleInventory?.find(({ name }) => name === "nutrition_backup");
  requireCheck(inventory.backendTls === true && inventory.defaultsReadOnly === true && inventory.readAllData === true &&
    inventory.authInstances === "0" && backup?.login === true && backup.bypassRls === true &&
    backup.createRole === false && backup.createDb === false && backup.superuser === false && backup.replication === false,
  "PostgreSQL backup role, TLS or Auth scope did not match the reviewed setup.");
}

export async function runBackup(env, { run = spawnSync, start = spawn, tempRoot = tmpdir() } = {}) {
  const config = readConfig(env);
  let work;
  let failure = "The private backup workspace could not be created or cleaned up.";
  try {
    work = await mkdtemp(join(tempRoot, "nutrition-backup-"));
    const control = join(work, "postgres");
    const directory = join(work, "capture");
    await mkdir(control, { mode: 0o700 });
    await mkdir(directory, { mode: 0o700 });
    const pass = config.password.replace(/[:\\]/g, "\\$&");
    await writeFile(join(control, "pgpass"), [config.host, "5432", "postgres", config.user, pass].join(":") + "\n",
      { flag: "wx", mode: 0o600 });
    await writeFile(join(control, "root.crt"), config.certificate, { flag: "wx", mode: 0o600 });
    const configPath = join(work, "drive.conf");
    await writeFile(configPath, config.driveConfig, { flag: "wx", mode: 0o600 });
    const toolEnv = childEnvironment(env, work);
    const command = commandRunner(work, toolEnv, run);

    failure = "PostgreSQL capture or archive validation failed.";
    const tools = postgresTools(config, control, toolEnv, command, start);
    const manifest = await capturePostgresBackup({ tools, directory, sourceCommit: config.commit,
      restoreDefaults: await readFile(new URL("./restore-defaults.sql", import.meta.url), "utf8"), validateInventory });
    await verifyManifest(directory);
    await rm(control, { recursive: true });

    failure = "Archive packaging or encryption failed.";
    const stamp = manifest.capturedAt.replace(/[:.]/g, "");
    const name = ["nutrition", stamp, config.runId, config.attempt].join("-") + ".tar.gz.age";
    const cipher = join(work, name);
    const plain = join(work, "backup.tar.gz");
    command("tar", ["-czf", plain, "-C", directory, "schema.dump", "data.dump", "restore_defaults.sql", "manifest.json"],
      "Archive packaging failed.");
    command("age", ["--encrypt", "--recipient", config.recipient, "--output", cipher, plain], "Archive encryption failed.");
    await rm(plain);
    await rm(directory, { recursive: true });

    failure = "Ciphertext transfer or verification failed.";
    return await verifyDriveTransfer({ command, configPath, folder: config.folder, work, cipher,
      name: basename(cipher), capturedAt: manifest.capturedAt });
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError(failure);
  } finally {
    if (work) {
      try {
        await rm(work, { recursive: true, force: true });
      } catch {
        throw new BackupError("The private backup workspace could not be cleaned up.");
      }
    }
  }
}

export function backupMessage(error) {
  return error instanceof BackupError ? error.message : "Backup failed unexpectedly.";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runBackup(process.env);
    console.log("Encrypted backup and verification receipt confirmed.");
  } catch (error) {
    console.error(backupMessage(error));
    process.exitCode = 1;
  }
}
