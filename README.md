# Nutrition Tracker Backups

Logical PostgreSQL 17 backups for Nutrition Tracker. On protected `main`, GitHub Actions takes one consistent snapshot, encrypts it with age, uploads the encrypted archive to Google Drive, and verifies the downloaded ciphertext before recording a receipt. Automatic Google Drive deletion is disabled.

New archives and receipts belong to `mynutritiontracker.app@gmail.com` in **My Drive → Nutrition Tracker Backups** and use that account’s storage allowance. Backups made before the 14 December 2026 cutover remain in the owner’s original Google Drive or in separately retained recovery storage. Both locations use the same offline age identity. For historical backups in Drive, sign in directly to the owner’s original Google account to download the archive and receipt. The retired OAuth client is no longer needed. [First verified backup in the application account](https://github.com/erikskof/nutrition-tracker-backups/actions/runs/49299191681)

## Schedule and alerts

The backup is scheduled for **Sunday at 03:23 UTC** (`23 3 * * 0`). To run a backup on demand, open **Actions → Encrypted PostgreSQL backup → Run workflow** and select `main`. Both triggers use the same concurrency group. The production job requires `BACKUP_PRODUCTION_ENABLED=true` and uses the `production-backup` environment. That environment restricts deployments to protected branches and has no required reviewers or wait timer. Adding an approval rule would pause scheduled runs. [GitHub schedule behavior](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) · [Environment protection rules](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)

In personal GitHub notification settings, open **System → Actions**, choose **Email** or **On GitHub**, and select **Only notify for failed workflows**. The account responsible for the schedule should enable these alerts. GitHub sends scheduled run notifications to the account that sets or last changes the cron expression, or to the account that re-enables a disabled schedule. Check the repository’s **Actions** tab if a weekly run is missing. Scheduled jobs may start late, and schedules in public repositories can be disabled after 60 days without repository activity. [Configure Actions notifications](https://docs.github.com/en/subscriptions-and-notifications/how-tos/managing-github-actions-notifications) · [Who receives scheduled run notifications](https://docs.github.com/en/actions/concepts/workflows-and-actions/notifications-for-workflow-runs)

## Offline tests

Run from the repository root with Node.js 24. No npm install, Docker, credentials, or network access is needed for these tests.

```powershell
node --test scripts/backup.test.mjs scripts/drive-retention.test.mjs
```

## Initial production setup

1. Complete the separately authorized Supabase catalog preflight. Confirm the five expected migrations, managed-schema compatibility, and the proposed dedicated `nutrition_backup` role. Rehearse the role and cross-session snapshot import through the session pooler on a disposable hosted project before using the production login. Confirm frontend and backend TLS, complete Auth visibility, expected memberships, and privilege denials. Use the reviewed provisioning procedure from the private application repository or its deployment record. This repository does not provision roles or change settings.
2. Review changes before merging to protected `main`. Keep the two secrets **only** in the `production-backup` environment and retain its protected-branch restriction. The workflow itself permits production runs only on `main`.
3. Prepare the public age recipient and keep its corresponding identity offline. Test recovery of that identity separately. Configure a dedicated Google OAuth client with rclone scope `drive.file` and confirm unattended refresh. Use a Desktop OAuth client from a Personal mode project owned by the application account. Authorize the client as `mynutritiontracker.app@gmail.com`. Create the production folder through the authorized rclone remote so the `drive.file` scope can access it. Verify the signed-in account, folder ID and ownership before updating GitHub. Use a single `[nutrition-backup]` remote with `type = drive`, `scope = drive.file`, `client_id`, `client_secret`, and the rclone `token` JSON. Exclude root-folder and shared-drive overrides. Keep the production folder separate from any synthetic backups.
4. Configure the GitHub values below. Use the exact session pooler host and CA from the Supabase Dashboard. Put the password and base64-encoded rclone config into GitHub through its secret UI or a private stdin channel. Base64 provides no encryption.
5. Leave production disabled for any new setup until authorization. A run from `main` with production disabled runs offline checks and skips the backup.
6. For a new setup, verify a manual run and complete an independent isolated restore before relying on weekly backups. Require successful capture, encryption, upload, download, and receipt verification.

| Scope | Name | Value |
|---|---|---|
| Repository Actions variable | `BACKUP_PRODUCTION_ENABLED` | Leave unset or `false` until the first approved run. Set `true` for activation. |
| Environment variable | `BACKUP_PROJECT_REF` | Dashboard project reference. Used to construct the pooler login. |
| Environment variable | `BACKUP_DB_HOST` | Frankfurt shared **session** pooler host, without scheme or port. The runner fixes port 5432 and database `postgres`. |
| Environment variable | `BACKUP_DB_CA_B64` | Standard base64 of the Dashboard PEM CA certificate, without line wraps. |
| Environment variable | `BACKUP_AGE_RECIPIENT` | Public age recipient, verified against the offline recovery identity. |
| Environment variable | `BACKUP_DRIVE_FOLDER_ID` | Stable ID of **Nutrition Tracker Backups** in the application account’s My Drive. |
| Environment secret | `BACKUP_DB_PASSWORD` | Password for the dedicated `nutrition_backup` login. |
| Environment secret | `BACKUP_RCLONE_CONFIG_B64` | Standard base64 of the dedicated one-remote rclone config, without line wraps. Contains OAuth credentials. |

The backup role pattern with `pg_read_all_data` and `BYPASSRLS` has broad read access. Its read-only default is a guardrail, since a role can change that setting in its own session. Verify feasible restrictions and residual privileges before provisioning, and keep the credential in the protected job. The runner requires `verify-full` for the pooler and checks that PostgreSQL reports TLS on the backend connection. Supabase SSL enforcement can restart the database. Review that setting independently before any approved change. [Supabase session pooler and SSL](https://supabase.com/docs/guides/database/connecting-to-postgres) · [SSL on both pooler connections](https://supabase.com/docs/guides/platform/ssl-enforcement) · [GitHub environment protection](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)

### Verify pooler TLS without changing settings

In the Supabase Dashboard, inspect **Database → Settings → SSL Configuration → Enforce SSL on incoming connections** without toggling it. To verify the actual backend session, use a separately authorized connection through the same shared session pooler with `sslmode=verify-full` and the Dashboard CA. Run this read-only query on that session.

```sql
SELECT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS backend_tls;
```

If `backend_tls` is false, the backup fails with `PostgreSQL backup role, TLS or Auth scope did not match the reviewed setup.` It stops before either dump, encryption, or Drive upload. Keep the backup disabled and review SSL enforcement separately. Enabling enforcement restarts the database and disconnects clients. [Supabase guidance on pooler backend TLS](https://supabase.com/kb/troubleshooting/pg_stat_ssl-shows-ssl-false-when-connecting-via-the-connection-pooler-59edc3)


## Manual recovery

Work in a private, disposable PostgreSQL 17 Supabase destination with compatible Auth, migration and extension schemas and an empty application dataset. Confirm the destination before running any restore command. Follow the validated local drill in the private application's `docs/POSTGRES_BACKUP_PROTOTYPE.md` for the full verification procedure.

1. Choose a successful backup run in **Actions** and privately download its `.tar.gz.age` and matching `.verified.json` from the Drive account used for that run or from the separately retained recovery point. Confirm the receipt’s archive name, Drive object ID, byte size, and SHA-256. In PowerShell, use `Get-FileHash -Algorithm SHA256` on the downloaded ciphertext. Stop on any mismatch.
2. Decrypt with the offline identity using `age --decrypt --identity <offline-identity-file> --output <private-archive.tar.gz> <backup.tar.gz.age>`. Inspect the tar listing and extract only `schema.dump`, `data.dump`, `restore_defaults.sql`, and `manifest.json` to a private directory outside Git. Verify the three payload files against the manifest sizes and hashes, and inspect both dumps with `pg_restore --list`. The manifest’s `sourceCommit` identifies the backup runner and the migration history identifies the database revision.
3. Verify destination roles, managed-schema inventory and platform defaults. Supply required ACL grantees, including a `NOLOGIN NOBYPASSRLS` placeholder for the backup login if named in archived grants. As `postgres`, apply the archive's **`restore_defaults.sql` before any application schema replay**. It contains the two application privilege-default migrations.
4. Replay `schema.dump` pre-data, then `auth.users`, then `auth.identities`, then the application and migration-history data from `data.dump`, then `schema.dump` post-data. Use a reviewed `pg_restore --use-list` list where needed for that order. Keep ownership and grants. Skip an existing managed object such as the platform-owned `public` schema or its `supabase_admin` default ACL entries only after verifying the destination baseline matches. Treat other restore errors as failures.
5. Compare all table counts, migration history, ownership, effective table, column and function privileges, defaults, RLS policy definitions, and constraints to the manifest. Independently verify RLS isolation, required and denied RPC access, Auth recovery, and representative nutrition totals in the isolated destination. Remove or secure plaintext artifacts before ending the drill.

The archive contains all seven application tables, the Auth `users` and `identities` rows, migration history, application schema, ownership, ACLs and security inventories. It depends on Supabase supplying compatible managed schemas and roles. Auth sessions, MFA, SSO, Storage data and file bytes, project settings, and cluster role passwords are outside this scope. Capture accepts only the reviewed M9, M10, M11 (with or without optional macros), M15, B2 and OFF account-budget histories. M9 archives retain Notes and archive timestamps. M10 archives retain measurement units and manual entries. M11 archives retain barcode and OFF provenance and the private request budget schema. Volatile budget rows are outside the data dump. The PostgreSQL archive format remains version 1. The separate in-app JSON export has its own schema version. Unexpected catalog dependencies, extra application relations and migration versions fail capture. Routine-body dependencies and changes to separately managed service configuration still require review.

### Snapshot and account-budget recovery

B2 extends exact M15 with both 20261219120000 and 20261219121000. The final history adds 20261219122000. Avoid capture during migration. Both histories require the original onboarding cutoff, read_recipe_snapshot(uuid), export_account(boolean) and reserve_off_request(text). Preserve off_runtime.request_budget and, only in the final schema, off_runtime.account_request_budget. Neither table contributes data or counts. Verify both start empty after final replay, with the account table's RLS, index and foreign key intact. The reservation RPC initializes missing rows on use.

Check effective backup USAGE and SELECT without CREATE, writes, grant options or reservation execution. The final migration conditionally grants SELECT to nutrition_backup. Do not expand role membership. Existing pg_read_all_data and BYPASSRLS confer broad read access. Verify the destination's placeholder role separately before any login activation.

### M15 onboarding recovery

M15 requires both M11 versions followed by `20261217120000`. Both M11 histories and exact M9 and M10 histories remain supported. The private OFF request budget schema and reservation function are retained, and volatile budget rows stay excluded. In M15, restore `public.user_settings.onboarding_status` with its constraint and replay `public.onboarding_window` from the archived schema. Never run the M15 clock expression again during recovery. Compare the UTC literal in `pg_get_viewdef('public.onboarding_window'::regclass)` to `security.onboardingView` in the decrypted manifest and the recorded production cutoff, including microseconds. Stop on any difference. Verify authenticated SELECT only, security invoker, owner policies and the full catalog comparison before using a recovered database.

On 17 December 2026 [runner `069b3dfece9e0a8267747454e0c7c64601b8e2fc`](https://github.com/erikskof/nutrition-tracker-backups/commit/069b3dfece9e0a8267747454e0c7c64601b8e2fc) covered both sides of the migration. The [last pre-migration M11 backup](https://github.com/erikskof/nutrition-tracker-backups/actions/runs/50101706134) passed in 1 min 14 s (11 s checks, 52 s capture and verification). The [first M15 backup](https://github.com/erikskof/nutrition-tracker-backups/actions/runs/50110384015) passed in 1 min 25 s (10 s checks, 1 min 7 s capture and verification). Both workflows ran the offline checks before capture. Independent downloads matched the receipts and SHA-256 digests. Decryption, archive checks and isolated offline PostgreSQL 17 restores passed for both. The M15 archive and recovered database retained **2026-12-17 17:10:27.066541 UTC**. The pre-migration ciphertext and receipt are also retained outside routine Drive rotation.

[Application release `89077d5cc203b7f48dfa1fbdd7e82ce184977c9c`](https://github.com/erikskof/nutrition-tracker/commit/89077d5cc203b7f48dfa1fbdd7e82ce184977c9c) passed [CI](https://github.com/erikskof/nutrition-tracker/actions/runs/50104382251) in 26 min 59 s. Deployment `dpl_9baeHxBUE99dCexdNzAuXUXrjGDB` was promoted manually. Preserve the migrated database when fixing application code. M14.1’s wildcard JSON export would expose the status field. Keep the explicit M15 settings projection in any replacement build. The application deployment record covers remaining physical-device checks.

### M17 eligibility recovery

M17 adds migration `20261221123000` to the exact OFF account-budget history. The runner continues to accept the earlier histories listed above. Format 1 gains the `ai_runtime` schema definitions and exactly one data table, `ai_runtime.eligibility`, including declarations and suspension state. Both OFF budgets and the AI control and attempt tables retain their definitions and restore empty. The archive excludes capability digest data, provider credentials and raw provider requests and responses. Review future eligibility changes explicitly for archive scope, dependency and privilege impact.

The M17 private inventory SQL is copied from the marked block in the application repository's `scripts/verify-production-security.sql`. When the approved inventory changes, synchronize that block and rehearse both capture and restore. The runner checks the archived transition signature and owner, and checks effective backup read-only grants during capture. PostgreSQL 17 takes table locks even for schema-only dumps. Keep the migration's reviewed SELECT grants on the AI control and attempt tables for locking. The source login's `pg_read_all_data` and `BYPASSRLS` also give it broad read access, so protect the backup credential and keep the data dump on its explicit allowlist.

Use the M17-compatible application restore tool for offline replay. It creates a non-login runtime owner, gives the restore operator temporary membership and gives the owner temporary public schema CREATE, then revokes both after replay. Verify Auth and application ownership, compare declarations and suspensions, and confirm the empty control and attempt tables deny dispatch even with the former capability. Logical archive recovery leaves AI closed. Physical recovery and point-in-time recovery can recover enabled runtime state and require separately reviewed isolation, disablement and capability rotation before serving traffic.

1. Review the runner revision and the applicable protected-environment, role and session-pooler checks. Confirm the pre-existing backup login can see required rows and that the hosted migration can grant private schema access and table SELECT. Check both frontend and backend TLS, snapshot import, and effective role restrictions. Keep the existing workflow schedule, protected settings and retention.
2. Release the compatible runner while production still uses the OFF account-budget history. Manually run it outside migration activity, independently retrieve and verify the encrypted recovery point and receipt, decrypt and restore offline. Retain the verified pre-migration recovery point outside routine rotation.
3. Apply the exact reviewed M17 migration only after separate authorization. Keep AI disabled. Verify the hosted private inventory and backup role, then run a fresh protected backup and independently verify the receipt, archive scope and offline recovery before clearing the backup readiness gate.
4. Before M17, a runner rollback can use the prior revision. After M17, retain a compatible runner or pause capture if it fails and preserve the last verified recovery points while addressing the failure. Keep the migrated schema and AI disabled during runner remediation. Any database rollback or recovery requires a separate decision and authorization.

### M18 recipe profiles recovery

Migration 20261227231841 extends the exact M17 history. Capture keeps the same format, tables and private AI scope and requires the two M18 recipe trigger routines. Release this runner before applying the migration. Use the M18 application restore tool to verify both recipe types and historical profile snapshots after replay. Keep the compatible runner for all M18 databases.

## Failure handling and retention

The workflow fails if capture, encryption, upload, download, digest comparison, or receipt verification fails. It emits fixed status text and does not publish GitHub artifacts. After an interrupted upload or receipt failure, an unverified object may remain. Keep prior backups. Inspect the specific new object privately and rerun when the cause is understood. Treat any receipt from a failed run as unverified until independently checked.

### Review retention with a dry run

The local retention command lists the configured Drive folder and downloads matching receipts and encrypted archives by file ID. It verifies the receipt metadata, the ciphertext size and SHA-256, and that the listing stayed stable. It keeps the four newest verified pairs by capture time, including multiple backups from the same week. It skips unrelated, incomplete, malformed, or checksum-mismatched objects. Duplicate names or reused IDs involving any recognized pair suppress all deletion proposals. A Drive error or listing change stops the run before publishing a report. [rclone's ID-based file copy](https://rclone.org/drive/#copyid)

After authorizing **read-only Drive access**, run from this repository root in PowerShell with Node 24, the installed rclone version from the backup workflow, and the active `[nutrition-backup]` config and folder ID for the application account. Supply local paths outside any Git checkout on a private disk. The report's parent directory must exist and the report file must be new.

```powershell
$env:BACKUP_DRIVE_FOLDER_ID = '<production-folder-ID>'
$env:BACKUP_RCLONE_CONFIG_FILE = '<absolute private path to the dedicated rclone config>'
$env:BACKUP_RETENTION_REPORT_FILE = '<absolute private path to a new retention-report.json>'
node scripts/drive-retention.mjs
```

Dry-run is the only mode. It uses no database connection and leaves the source rclone config untouched. The terminal prints aggregate counts. Review the report privately and check that `keep` contains the four newest complete pairs and that each proposal identifies both the exact archive ID and exact receipt ID. With four or fewer verified pairs, expect zero proposals. The report includes Drive metadata, so keep it out of Git and public workflow logs. Re-run the review and confirm folder membership and current IDs before separately authorizing and implementing any ID-based removal. Weekly backups never run retention automatically.
