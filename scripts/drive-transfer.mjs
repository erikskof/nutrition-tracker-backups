import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileFingerprint } from "./postgres-backup-capture.mjs";

const remote = "nutrition-backup:";
const idPattern = /^[A-Za-z0-9_-]{10,128}$/;
const receiptSuffix = ".verified.json";

export class BackupError extends Error {}

function requireCheck(condition, message) {
  if (!condition) throw new BackupError(message);
}

function parseJson(value, message) {
  try {
    return JSON.parse(value);
  } catch {
    throw new BackupError(message);
  }
}

// Restricted to the remote format exercised by the synthetic prototype.
export function privateDriveConfig(encoded) {
  const invalid = "Invalid dedicated Drive configuration.";
  requireCheck(typeof encoded === "string" && encoded.length <= 48 * 1024 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(encoded), invalid);
  const bytes = Buffer.from(encoded, "base64");
  requireCheck(bytes.toString("base64") === encoded, invalid);
  const lines = bytes.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !/^[#;]/.test(line));
  requireCheck(lines.shift() === "[nutrition-backup]", invalid);
  const fields = new Map();
  for (const line of lines) {
    const [, key, value] = line.match(/^([a-z_]+)\s*=\s*(.*)$/) ?? [];
    requireCheck(key && !fields.has(key) &&
      ["type", "scope", "client_id", "client_secret", "token", "team_drive", "root_folder_id"].includes(key), invalid);
    fields.set(key, value);
  }
  requireCheck(fields.get("type") === "drive" && fields.get("scope") === "drive.file" &&
    !fields.get("team_drive") && !fields.get("root_folder_id") &&
    /^[a-z0-9-]+\.apps\.googleusercontent\.com$/i.test(fields.get("client_id") ?? "") &&
    /^[a-zA-Z0-9_-]+$/.test(fields.get("client_secret") ?? ""), invalid);
  const token = parseJson(fields.get("token") ?? "", invalid);
  requireCheck(token && typeof token.access_token === "string" && token.access_token &&
    typeof token.refresh_token === "string" && token.refresh_token && token.token_type === "Bearer" &&
    typeof token.expiry === "string" && Number.isFinite(Date.parse(token.expiry)), invalid);
  const { access_token, refresh_token, token_type, expiry } = token;
  return ["[nutrition-backup]", "type = drive", "scope = drive.file", "client_id = " + fields.get("client_id"),
    "client_secret = " + fields.get("client_secret"), "token = " +
    JSON.stringify({ access_token, refresh_token, token_type, expiry }), ""].join("\n");
}

export async function verifyDriveTransfer({ command, configPath, folder, work, cipher, name, capturedAt }) {
  const drive = (args, failure, io) => {
    requireCheck(["lsjson", "cat", "copyto"].includes(args[0]), "Drive operation is disabled.");
    return command("rclone", [...args, "--config", configPath, "--drive-root-folder-id", folder,
      "--drive-skip-shortcuts", "--retries", "1", "--log-level", "ERROR"], failure, io);
  };
  const lookup = (target) => {
    const failure = "Drive folder listing could not be verified.";
    const files = parseJson(drive(["lsjson", remote], failure), failure);
    requireCheck(Array.isArray(files), failure);
    const matches = files.filter((entry) => entry?.Name === target);
    requireCheck(matches.length <= 1, "Duplicate file names in the backup folder.");
    return matches[0];
  };
  const requireEntry = (target, bytes, failure) => {
    const entry = lookup(target);
    requireCheck(entry && entry.Path === target && entry.IsDir === false &&
      idPattern.test(entry.ID ?? "") && entry.Size === bytes, failure);
    return entry;
  };

  const { bytes, sha256 } = await fileFingerprint(cipher);
  requireCheck(bytes > 0, "Empty ciphertext.");
  const receiptName = name + receiptSuffix;
  requireCheck(!lookup(name) && !lookup(receiptName), "This backup name already exists.");
  drive(["copyto", cipher, remote + name, "--immutable", "--ignore-times"], "Ciphertext upload failed.");
  const archive = requireEntry(name, bytes, "Uploaded ciphertext identity or size mismatch.");
  const downloaded = join(work, "ciphertext.download");
  drive(["cat", remote + name, "--count", String(bytes + 1)], "Ciphertext download failed.", { outputFile: downloaded });
  const fingerprint = await fileFingerprint(downloaded);
  requireCheck(fingerprint.bytes === bytes && fingerprint.sha256 === sha256 &&
    requireEntry(name, bytes, "Ciphertext identity changed.").ID === archive.ID, "Ciphertext SHA-256 or identity mismatch.");

  const receipt = { version: 1, archive: name, id: archive.ID, bytes, sha256, capturedAt };
  const path = join(work, receiptName);
  const body = JSON.stringify(receipt) + "\n";
  const length = Buffer.byteLength(body);
  await writeFile(path, body, { flag: "wx", mode: 0o600 });
  const failure = "Verification receipt could not be published and checked.";
  drive(["copyto", path, remote + receiptName, "--immutable", "--ignore-times"], failure);
  const receiptEntry = requireEntry(receiptName, length, failure);
  requireCheck(drive(["cat", remote + receiptName, "--count", String(length + 1)], failure) === body &&
    requireEntry(receiptName, length, failure).ID === receiptEntry.ID &&
    requireEntry(name, bytes, failure).ID === archive.ID, failure);
  return receipt;
}

// Offline planning only. Inputs must be receipts matched to freshly rehashed ciphertext.
// Unknown, invalid and ambiguous objects remain untouched; this code has no Drive adapter.
export function chooseWeeklyBackups(receipts) {
  const idCounts = new Map();
  const nameCounts = new Map();
  for (const receipt of receipts) {
    idCounts.set(receipt?.id, (idCounts.get(receipt?.id) ?? 0) + 1);
    nameCounts.set(receipt?.archive, (nameCounts.get(receipt?.archive) ?? 0) + 1);
  }
  const eligible = receipts.filter((receipt) => {
    if (!receipt || receipt.version !== 1 || !idPattern.test(receipt.id ?? "") ||
      !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0 || !/^[a-f0-9]{64}$/.test(receipt.sha256 ?? "") ||
      idCounts.get(receipt.id) !== 1 || nameCounts.get(receipt.archive) !== 1) return false;
    const millis = Date.parse(receipt.capturedAt);
    if (!Number.isFinite(millis) || new Date(millis).toISOString() !== receipt.capturedAt) return false;
    const prefix = "nutrition-" + receipt.capturedAt.replace(/[:.]/g, "") + "-";
    return typeof receipt.archive === "string" && receipt.archive.startsWith(prefix) &&
      /^[1-9]\d{0,19}-[1-9]\d{0,8}\.tar\.gz\.age$/.test(receipt.archive.slice(prefix.length));
  }).sort((a, b) => b.capturedAt.localeCompare(a.capturedAt) || b.archive.localeCompare(a.archive));
  const weeks = new Set();
  const keep = [];
  for (const receipt of eligible) {
    const monday = new Date(receipt.capturedAt);
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    const week = monday.toISOString().slice(0, 10);
    if (weeks.has(week)) continue;
    weeks.add(week);
    keep.push(receipt);
    if (keep.length === 4) break;
  }
  return keep;
}
