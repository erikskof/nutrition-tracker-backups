# Nutrition Tracker Backups

Logical PostgreSQL 17 backups for Nutrition Tracker. The manually dispatched GitHub Actions workflow takes one consistent snapshot, encrypts the archive with age, uploads it to a dedicated Google Drive folder, and verifies the downloaded ciphertext before recording a receipt. The production job is disabled until explicitly enabled. The workflow has no schedule and cannot delete or trash Drive objects.

## Offline tests

Run from the repository root with Node.js 24. No npm install, Docker, credentials, or network access is needed for these tests.

```powershell
node --test scripts/backup.test.mjs
```

## Initial production setup

1. Complete the separately authorized Supabase catalog preflight. Confirm the five expected migrations, managed-schema compatibility, and the proposed dedicated `nutrition_backup` role. Rehearse the role and cross-session snapshot import through the session pooler on a disposable hosted project before using the production login. Confirm frontend and backend TLS, complete Auth visibility, expected memberships, and privilege denials. Use the reviewed provisioning procedure from the private application repository or its deployment record. This repository does not provision roles or change settings.
2. Review and merge this workflow to protected `main`. On GitHub, create the `production-backup` environment, restrict deployments to the `main` branch, and configure required review for the first run. Store the two secrets **only** in that environment. Keep the environment and branch restrictions intact. Required reviewers will also gate future runs unless separately changed.
3. Prepare the public age recipient and keep its corresponding identity offline. Test recovery of that identity separately. Configure a dedicated Google OAuth client with rclone scope `drive.file` and confirm unattended refresh. Ensure the intended **production** folder is visible to that OAuth client and independently verify the folder ID. Use a single `[nutrition-backup]` remote with `type = drive`, `scope = drive.file`, `client_id`, `client_secret`, and the rclone `token` JSON. Exclude root-folder and shared-drive overrides. Keep the production folder separate from any synthetic backups.
4. Configure the GitHub values below. Use the exact session pooler host and CA from the Supabase Dashboard. Put the password and base64-encoded rclone config into GitHub through its secret UI or a private stdin channel. Base64 provides no encryption.
5. In GitHub personal notification settings, enable Actions notifications for failed workflows and confirm that the dispatching operator receives them. Before activation, a manual dispatch from `main` runs offline checks and skips production.
6. Only after approval, set the activation variable and run **Encrypted PostgreSQL backup** from **Actions → Run workflow → main**. Approve the protected job. Require a successful capture, download, SHA-256 comparison, and receipt verification. Independently download the exact ciphertext, verify its receipt and hash, then complete the isolated restore below. Keep weekly scheduling and automatic retention disabled until that restore passes.

| Scope | Name | Value |
|---|---|---|
| Repository Actions variable | `BACKUP_PRODUCTION_ENABLED` | Leave unset or `false` until the first approved run. Set `true` for activation. |
| Environment variable | `BACKUP_PROJECT_REF` | Dashboard project reference. Used to construct the pooler login. |
| Environment variable | `BACKUP_DB_HOST` | Frankfurt shared **session** pooler host, without scheme or port. The runner fixes port 5432 and database `postgres`. |
| Environment variable | `BACKUP_DB_CA_B64` | Standard base64 of the Dashboard PEM CA certificate, without line wraps. |
| Environment variable | `BACKUP_AGE_RECIPIENT` | Public age recipient, verified against the offline recovery identity. |
| Environment variable | `BACKUP_DRIVE_FOLDER_ID` | Stable ID of the dedicated production folder visible to the OAuth client. |
| Environment secret | `BACKUP_DB_PASSWORD` | Password for the dedicated `nutrition_backup` login. |
| Environment secret | `BACKUP_RCLONE_CONFIG_B64` | Standard base64 of the dedicated one-remote rclone config, without line wraps. Contains OAuth credentials. |

The backup role pattern with `pg_read_all_data` and `BYPASSRLS` has broad read access. Its read-only default is a guardrail, since a role can change that setting in its own session. Verify feasible restrictions and residual privileges before provisioning, and keep the credential in the protected job. The runner requires `verify-full` for the pooler and checks that PostgreSQL reports TLS on the backend connection. Supabase SSL enforcement can restart the database. Review that setting independently before any approved change. [Supabase session pooler and SSL](https://supabase.com/docs/guides/database/connecting-to-postgres) · [SSL on both pooler connections](https://supabase.com/docs/guides/platform/ssl-enforcement) · [GitHub environment protection](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)

### Verify pooler TLS without changing settings

In the Supabase Dashboard, inspect **Database → Settings → SSL Configuration → Enforce SSL on incoming connections** without toggling it. To verify the actual backend session, use a separately authorized connection through the same shared session pooler with `sslmode=verify-full` and the Dashboard CA. Run this read-only query on that session.

```sql
SELECT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS backend_tls;
```

If `backend_tls` is false, the backup fails with `PostgreSQL backup role, TLS or Auth scope did not match the reviewed setup.` It stops before either dump, encryption, or Drive upload. Keep the backup disabled and review SSL enforcement separately. Enabling enforcement restarts the database and disconnects clients. [Supabase guidance on pooler backend TLS](https://supabase.com/kb/troubleshooting/pg_stat_ssl-shows-ssl-false-when-connecting-via-the-connection-pooler-59edc3)


## Verify and restore

Work in a private, disposable PostgreSQL 17 Supabase destination with compatible Auth, migration and extension schemas and an empty application dataset. Confirm the destination before running any restore command. Follow the validated local drill in the private application's `docs/POSTGRES_BACKUP_PROTOTYPE.md` for the full verification procedure.

1. Match the receipt to the ciphertext name, Drive object ID, size, and locally computed SHA-256 before decrypting with the offline age identity. Extract only the expected four files into a private directory outside the repository. Check the recorded file sizes and hashes in `manifest.json`, and inspect both archives with `pg_restore --list`. The manifest's `sourceCommit` is the backup runner's Git commit. The five migration versions identify the database revision.
2. Verify destination roles, managed-schema inventory and platform defaults. Supply required ACL grantees, including a `NOLOGIN NOBYPASSRLS` placeholder for the backup login if named in archived grants. As `postgres`, apply the archive's **`restore_defaults.sql` before any application schema replay**. It contains the two application privilege-default migrations.
3. Replay `schema.dump` pre-data, then `auth.users`, then `auth.identities`, then the application and migration-history data from `data.dump`, then `schema.dump` post-data. Use a reviewed `pg_restore --use-list` list where needed for that order. Keep ownership and grants. Skip an existing managed object such as the platform-owned `public` schema or its `supabase_admin` default ACL entries only after verifying the destination baseline matches. Treat other restore errors as failures.
4. Compare all table counts, migration history, ownership, effective table, column and function privileges, defaults, RLS policy definitions, and constraints to the manifest. Independently verify RLS isolation, required and denied RPC access, Auth recovery, and representative nutrition totals in the isolated destination. Remove or secure plaintext artifacts before ending the drill.

The archive contains all seven application tables, the Auth `users` and `identities` rows, migration history, application schema, ownership, ACLs and security inventories. It depends on Supabase supplying compatible managed schemas and roles. Auth sessions, MFA, SSO, Storage data and file bytes, project settings, and cluster role passwords are outside this scope. Unexpected catalog dependencies, extra application relations and migration versions fail capture. Routine-body dependencies and changes to separately managed service configuration still require review.

## Failure handling and weekly retention

The workflow fails if capture, encryption, upload, download, digest comparison, or receipt verification fails. It emits fixed status text and does not publish GitHub artifacts. After an interrupted upload or receipt failure, an unverified object may remain. Keep prior backups. Inspect the specific new object privately and rerun when the cause is understood. Treat any receipt from a failed run as unverified until independently checked.

After the first production restore passes, add a weekly schedule through review and update both the workflow and runner trigger guards. Review how to authorize unattended runs without weakening the protected branch. The current code includes an offline retention planner. It selects the latest reverified backup in each of the four most recent successful UTC weeks, with Monday as the week boundary. Before enabling automatic removal, review and test an ID-based Trash operation separately. Require a successful new upload and receipt, freshly rehash the retained ciphertext, and recheck exact object IDs and folder membership. If fewer than four verified weekly recovery points remain or anything is ambiguous, keep all objects.
