import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const appTables = ["user_settings", "nutrition_targets", "foods", "food_servings", "recipes", "recipe_ingredients", "log_entries"];
const migrationTable = "supabase_migrations.schema_migrations";
export const dataTables = [...appTables.map((table) => `public.${table}`), "auth.users", "auth.identities", migrationTable];
export const migrationVersions = ["20261113140529", "20261113140537", "20261120110525", "20261120111815", "20261123090000"];
export const m10MigrationVersions = [...migrationVersions, "20261210120000"];
export const m11MigrationVersions = [...m10MigrationVersions, "20261214120000"];
export const m11OptionalMacroMigrationVersions = [...m11MigrationVersions, "20261214121000"];

export const m15MigrationVersions = [...m11OptionalMacroMigrationVersions, "20261217120000"];
export const b2MigrationVersions = [...m15MigrationVersions, "20261219120000", "20261219121000"];
export const offAccountBudgetMigrationVersions = [...b2MigrationVersions, "20261219122000"];
export const m17MigrationVersions = [...offAccountBudgetMigrationVersions, "20261221123000"];
export const m18MigrationVersions = [...m17MigrationVersions, "20261227231841"];
const hasAiRuntime = (version) => version === "M17" || version === "M18";
export const archiveDataTables = (versions) => hasAiRuntime(backupSchemaVersion(versions))
  ? [...dataTables, "ai_runtime.eligibility"] : dataTables;

export function backupSchemaVersion(versions) {
  const history = JSON.stringify(versions);
  if (history === JSON.stringify(migrationVersions)) return "M9";
  if (history === JSON.stringify(m10MigrationVersions)) return "M10";
  if ([m11MigrationVersions, m11OptionalMacroMigrationVersions].some((versions) => history === JSON.stringify(versions))) return "M11";
  if (history === JSON.stringify(m15MigrationVersions)) return "M15";
  if (history === JSON.stringify(b2MigrationVersions)) return "B2";
  if (history === JSON.stringify(offAccountBudgetMigrationVersions)) return "OFF account budget";
  if (history === JSON.stringify(m17MigrationVersions)) return "M17";
  if (history === JSON.stringify(m18MigrationVersions)) return "M18";
  return null;
}
export const appFunctions = ["log_entries_require_source", "save_food", "save_recipe", "set_updated_at"];
const schemaScopes = ["public", "supabase_migrations"];
const hasSnapshots = (version) => ["B2", "OFF account budget"].includes(version) || hasAiRuntime(version);
const hasOnboarding = (version) => version === "M15" || hasSnapshots(version);
const hasOffRuntime = (versions) => {
  const version = backupSchemaVersion(versions);
  return version === "M11" || hasOnboarding(version);
};
export const archiveSchemaScopes = (versions) =>
  hasAiRuntime(backupSchemaVersion(versions)) ? [...schemaScopes, "off_runtime", "ai_runtime"]
    : hasOffRuntime(versions) ? [...schemaScopes, "off_runtime"] : schemaScopes;
export function archiveFunctions(versions) {
  const names = [...appFunctions];
  if (hasOffRuntime(versions)) names.push("reserve_off_request");
  if (hasSnapshots(backupSchemaVersion(versions))) names.push("export_account", "read_recipe_snapshot");
  if (hasAiRuntime(backupSchemaVersion(versions))) names.push("transition_ai_attempt");
  if (backupSchemaVersion(versions) === "M18") names.push("guard_recipe_ingredients", "require_recipe_ingredients");
  return names.sort();
}
const snapshotPattern = /^[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+$/i;
const psqlArgs = ["-X", "--no-password", "-qAt", "-v", "ON_ERROR_STOP=1"];

export class CaptureError extends Error {}

function assertCapture(condition, message) {
  if (!condition) throw new CaptureError(message);
}

export const managedInventorySql = `
  with objects as (
    select 'schema' as kind, nspname as identity, '' as definition from pg_namespace
      where nspname not in ('public', 'supabase_migrations', 'information_schema') and nspname not like 'pg_%'
    union all select 'relation', nspname || '.' || relname, relkind::text
      from pg_class join pg_namespace on relnamespace = pg_namespace.oid
      where nspname in ('auth','storage','vault','cron','realtime','net','supabase_functions')
        and relkind in ('r','p','v','m','S','f')
    union all select 'routine', nspname || '.' || proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
        prokind::text || ':' || prosecdef::text
      from pg_proc p join pg_namespace on pronamespace = pg_namespace.oid
      where nspname in ('auth','storage','vault','cron','realtime','net','supabase_functions')
    union all select 'policy', schemaname || '.' || tablename || '.' || policyname, to_jsonb(p)::text
      from pg_policies p where schemaname in ('auth','storage','vault','cron','realtime','net','supabase_functions')
    union all select 'trigger', nspname || '.' || relname || '.' || tgname, pg_get_triggerdef(t.oid) || ':' || tgenabled::text
      from pg_trigger t join pg_class c on tgrelid = c.oid join pg_namespace n on c.relnamespace = n.oid
      where nspname in ('auth','storage','vault','cron','realtime','net','supabase_functions') and not tgisinternal
    union all select 'extension', extname, extversion from pg_extension
  )
  select coalesce(jsonb_agg(to_jsonb(objects) order by kind, identity), '[]'::jsonb) from objects`;

export const managedDefaultAclSql = `
  select coalesce(jsonb_agg(jsonb_build_array(defaclobjtype,
    case when grantee = 0 then 'PUBLIC' else grantee::regrole::text end,privilege_type,is_grantable)
    order by defaclobjtype,grantee,privilege_type), '[]'::jsonb)
  from pg_default_acl cross join lateral aclexplode(defaclacl)
  where defaclrole = 'supabase_admin'::regrole and defaclnamespace = 'public'::regnamespace`;

const dependencyInventorySql = `
  with app_objects as (
    select 'pg_class'::regclass as classid, oid from pg_class where relnamespace = 'public'::regnamespace
    union all select 'pg_proc'::regclass, oid from pg_proc where pronamespace = 'public'::regnamespace
    union all select 'pg_constraint'::regclass, oid from pg_constraint where connamespace = 'public'::regnamespace
    union all select 'pg_attrdef'::regclass, a.oid from pg_attrdef a join pg_class c on a.adrelid = c.oid where c.relnamespace = 'public'::regnamespace
    union all select 'pg_rewrite'::regclass, r.oid from pg_rewrite r join pg_class c on r.ev_class = c.oid where c.relnamespace = 'public'::regnamespace
    union all select 'pg_policy'::regclass, p.oid from pg_policy p join pg_class c on p.polrelid = c.oid where c.relnamespace = 'public'::regnamespace
    union all select 'pg_trigger'::regclass, t.oid from pg_trigger t join pg_class c on t.tgrelid = c.oid where not t.tgisinternal and c.relnamespace = 'public'::regnamespace
  ), deps as (
    select distinct 'references' as direction, obj.identity as application, ref.schema as schema, ref.identity as managed
      from app_objects a join pg_depend d on (d.classid, d.objid) = (a.classid, a.oid)
      cross join lateral pg_identify_object(a.classid,a.oid,0) obj
      cross join lateral pg_identify_object(d.refclassid,d.refobjid,d.refobjsubid) ref
      where ref.schema not in ('public','pg_catalog','supabase_migrations','information_schema')
    union
    select distinct 'used-by', f.confrelid::regclass::text, n.nspname, n.nspname || '.' || c.relname || '.' || f.conname
      from pg_constraint f join pg_class c on f.conrelid = c.oid join pg_namespace n on c.relnamespace = n.oid
      join pg_class parent on parent.oid = f.confrelid
      where f.contype = 'f' and parent.relnamespace = 'public'::regnamespace and n.nspname <> 'public'
  )
  select coalesce(jsonb_agg(to_jsonb(deps) order by direction, application, managed), '[]'::jsonb) from deps`;

const m17PrivateInventorySql = readFileSync(new URL("./m17-private-inventory.sql", import.meta.url), "utf8");

export const securityInventorySql = (versions) => `
  with rels as (
    select * from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r','v','p','m','S','f')
  ), funcs as (
    select * from pg_proc p where pronamespace = 'public'::regnamespace and not exists (
      select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
    )
  ), api_roles as (select unnest(array['anon','authenticated','service_role','PUBLIC']) as name)
  select jsonb_build_object(
    'relations', (select jsonb_agg(jsonb_build_object('name',relname,'kind',relkind,'owner',relowner::regrole,
      'rls',relrowsecurity,'forceRls',relforcerowsecurity,'options',reloptions) order by relname) from rels),
    'columns', (select jsonb_agg(jsonb_build_array(relname,attname,format_type(atttypid,atttypmod),attnotnull,attgenerated,
      pg_get_expr(adbin,adrelid)) order by relname,attnum)
      from pg_attribute join rels on attrelid = oid left join pg_attrdef on adrelid = attrelid and adnum = attnum where attnum > 0 and not attisdropped),
    'columnPrivileges', (select jsonb_agg(jsonb_build_array(relname,attname,name,priv,
      case when name = 'PUBLIC' then exists(select from aclexplode(attacl) where grantee = 0 and privilege_type = priv)
      else has_column_privilege(name,attrelid,attnum,priv) end) order by relname,attnum,name,priv)
      from pg_attribute join rels on attrelid = oid cross join api_roles
      cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) as privileges(priv) where attnum > 0 and not attisdropped),
    'constraints', (select jsonb_agg(jsonb_build_object('table',relname,'name',conname,'definition',pg_get_constraintdef(c.oid),
      'validated',convalidated) order by relname,conname) from pg_constraint c join rels on conrelid = rels.oid),
    'indexes', (select jsonb_agg(jsonb_build_array(rels.relname,i.relname,pg_get_indexdef(indexrelid)) order by rels.relname,i.relname)
      from pg_index join rels on indrelid = rels.oid join pg_class i on indexrelid = i.oid),
    'triggers', (select jsonb_agg(jsonb_build_array(relname,tgname,tgenabled,pg_get_triggerdef(t.oid)) order by relname,tgname)
      from pg_trigger t join rels on tgrelid = rels.oid where not tgisinternal),
    'policies', (select jsonb_agg(to_jsonb(p) order by tablename,policyname) from pg_policies p where schemaname = 'public'),
    'view', (select pg_get_viewdef(oid) from rels where relname = 'daily_nutrition_totals'),
    'functions', (select jsonb_agg(jsonb_build_object('name',proname,'signature',pg_get_function_identity_arguments(oid),
      'owner',proowner::regrole,'definer',prosecdef,'settings',proconfig,'definition',pg_get_functiondef(oid))
      order by proname,pg_get_function_identity_arguments(oid)) from funcs),
    'defaultAcl', (select coalesce(jsonb_agg(jsonb_build_array(defaclnamespace::regnamespace,defaclobjtype,
      case when grantee = 0 then 'PUBLIC' else grantee::regrole::text end,privilege_type,is_grantable)
      order by defaclnamespace,defaclobjtype,grantee,privilege_type), '[]'::jsonb)
      from pg_default_acl cross join lateral aclexplode(defaclacl) where defaclrole = 'postgres'::regrole
        and defaclnamespace in (0,'public'::regnamespace)),
    'tablePrivileges', (select jsonb_agg(jsonb_build_array(relname,name,priv,
      case when name = 'PUBLIC' then exists(select from aclexplode(coalesce(relacl,acldefault('r',relowner))) where grantee = 0 and privilege_type = priv)
      else has_table_privilege(name,oid,priv) end) order by relname,name,priv) from rels cross join api_roles
      cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) as privileges(priv)),
    'functionPrivileges', (select jsonb_agg(jsonb_build_array(proname,name,
      case when name = 'PUBLIC' then exists(select from aclexplode(coalesce(proacl,acldefault('f',proowner))) where grantee = 0 and privilege_type = 'EXECUTE')
      else has_function_privilege(name,oid,'EXECUTE') end) order by proname,name) from funcs cross join api_roles)
  ) || coalesce((select jsonb_build_object(
    'onboardingView', pg_get_viewdef(v.oid),
    'onboardingAccess', (
      (select count(*) = 1 and bool_and(grantee = 'authenticated'::regrole and privilege_type = 'SELECT' and not is_grantable)
       from aclexplode(v.relacl) where grantee <> v.relowner)
      and not exists (select from pg_attribute where attrelid = v.oid and attacl is not null)
      and not exists (select from api_roles cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p
        where name <> 'PUBLIC' and has_table_privilege(name,v.oid,p) <> (name = 'authenticated' and p = 'SELECT'))
    )) from rels v where v.relname = 'onboarding_window'), '{}'::jsonb)${hasAiRuntime(backupSchemaVersion(versions)) ? `
  || (select jsonb_build_object('aiRuntime',to_jsonb(i)) from (${m17PrivateInventorySql}) i)` : ""}`;

export const archiveCountsSql = (versions) => `select jsonb_build_object(${archiveDataTables(versions).map((table) => `'${table}', (select count(*)::text from ${table})`).join(", ")})`;
export const countsSql = archiveCountsSql(migrationVersions);
export const migrationsSql = `select jsonb_agg(version order by version) from ${migrationTable}`;

const snapshotInventorySql = (versions) => `
  select jsonb_build_object(
    'serverVersion', current_setting('server_version'), 'serverVersionNumber', current_setting('server_version_num')::integer,
    'role', current_user, 'database', current_database(), 'isReadOnly', current_setting('transaction_read_only') = 'on',
    'backendTls', coalesce((select ssl from pg_stat_ssl where pid = pg_backend_pid()), false),
    'defaultsReadOnly', current_setting('default_transaction_read_only') = 'on',
    'readAllData', pg_has_role(current_user, 'pg_read_all_data', 'USAGE'),
    'runtimeReadOnly', (
      select has_schema_privilege(n.oid, 'USAGE') and not has_schema_privilege(n.oid, 'CREATE, USAGE WITH GRANT OPTION')
        and not exists (select from pg_class c where c.relnamespace = n.oid and c.relkind in ('r','p') and (
          not has_table_privilege(c.oid, 'SELECT') or
          has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN, SELECT WITH GRANT OPTION') or
          has_any_column_privilege(c.oid, 'INSERT, UPDATE, REFERENCES, SELECT WITH GRANT OPTION')))
        and not has_function_privilege(to_regprocedure('public.reserve_off_request(text)'), 'EXECUTE')
      from pg_namespace n where n.nspname = 'off_runtime'),
    'hasAiSchema', to_regnamespace('ai_runtime') is not null,
    'aiBackupReadOnly', (
      select has_schema_privilege(n.oid, 'USAGE') and not has_schema_privilege(n.oid, 'CREATE, USAGE WITH GRANT OPTION')
        and not exists (select from pg_class c where c.relnamespace = n.oid and c.relkind in ('r','v') and (
          (c.relkind = 'r' and not has_table_privilege(c.oid, 'SELECT')) or
          has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN, SELECT WITH GRANT OPTION') or
          has_any_column_privilege(c.oid, 'INSERT, UPDATE, REFERENCES, SELECT WITH GRANT OPTION')))
      from pg_namespace n where n.nspname = 'ai_runtime'),
    'scope', (select jsonb_agg(nspname || '.' || relname order by nspname,relname) from pg_class
      join pg_namespace on relnamespace = pg_namespace.oid where nspname in ('public','supabase_migrations')
      and relkind in ('r','p','v','m','S','f')),
    'counts', (${archiveCountsSql(versions)}), 'migrationVersions', (${migrationsSql}),
    'security', (${securityInventorySql(versions)}), 'managedObjects', (${managedInventorySql}),
    'managedDefaultAcl', (${managedDefaultAclSql}), 'dependencies', (${dependencyInventorySql}),
    'authInstances', (select count(id)::text from auth.instances),
    'roleInventory', (select jsonb_agg(jsonb_build_object('name',rolname,'login',rolcanlogin,'bypassRls',rolbypassrls,
       'createRole',rolcreaterole,'createDb',rolcreatedb,'superuser',rolsuper,'replication',rolreplication) order by rolname)
       from pg_roles where rolname in ('postgres',current_user,'anon','authenticated','service_role'))
  )`;

async function withSnapshot(tools, capture) {
  const session = tools.start("psql", psqlArgs);
  const lines = createInterface({ input: session.stdout, crlfDelay: Infinity });
  const reader = lines[Symbol.asyncIterator]();
  const exited = new Promise((resolve) => {
    session.once("error", () => resolve(false));
    session.once("close", (status) => resolve(status === 0));
  });
  let sqlState;
  session.stderr.on("data", (chunk) => {
    sqlState ??= chunk.toString().match(/(?:ERROR|FATAL):\s+([0-9A-Z]{5})\b/)?.[1];
  });
  const timeout = setTimeout(() => session.kill(), 90_000);
  timeout.unref();
  // If psql stops early, reading stdout or checking its exit status reports the failure.
  session.stdin.on("error", () => {});
  const query = async (sql) => {
    session.stdin.write(`${sql};\n`);
    const line = await reader.next();
    assertCapture(!line.done, `Snapshot session ended before returning a result${sqlState ? ` (${sqlState})` : ""}.`);
    return line.value;
  };
  try {
    session.stdin.write("begin isolation level repeatable read read only;\nset local row_security = off;\nset local timezone = 'UTC';\n");
    const snapshot = await query("select pg_export_snapshot()");
    assertCapture(snapshotPattern.test(snapshot), "Invalid exported PostgreSQL snapshot.");
    const result = await capture(snapshot, query);
    session.stdin.end("commit;\n");
    assertCapture(await exited, "Snapshot transaction did not close successfully.");
    return result;
  } finally {
    if (!session.stdin.writableEnded) session.stdin.end("rollback;\n");
    await exited;
    clearTimeout(timeout);
    lines.close();
  }
}

export async function fileFingerprint(path) {
  const hash = createHash("sha256");
  const stream = createReadStream(path);
  for await (const chunk of stream) hash.update(chunk);
  return { bytes: (await stat(path)).size, sha256: hash.digest("hex") };
}

export function archiveToc(tools, path) {
  return tools.run("pg_restore", ["--list"], { inputFile: path });
}

function tocEntries(list) {
  return list.split(/\r?\n/).filter((line) => /^\d+;/.test(line)).map((line) => line.replace(/^\d+;\s+\d+\s+\d+\s+/, ""));
}

// Compare the deparsed PG17 literal, never a JS Date (which loses microseconds).
export function validateSchema(versions, relations, security) {
  const version = backupSchemaVersion(versions);
  assertCapture(version, "Unexpected migration history.");
  const scope = [...dataTables.filter((name) => !name.startsWith("auth.")), "public.daily_nutrition_totals"];
  if (hasOnboarding(version)) scope.push("public.onboarding_window");
  assertCapture(JSON.stringify([...relations].sort()) === JSON.stringify(scope.sort()), "Unexpected application or history relations.");
  assertCapture(JSON.stringify(security.functions.map(({ name }) => name)) === JSON.stringify(archiveFunctions(versions)),
    "Unexpected application routines.");
  if (hasAiRuntime(version)) {
    const privateChecks = security.aiRuntime?.detail;
    assertCapture(security.aiRuntime?.passed === true && ["runtimeRole","objects","grants","policies","view","dependencies","transition"]
      .every(key => privateChecks?.[key] === true), "Unexpected M17 private security inventory.");
  } else {
    assertCapture(!Object.hasOwn(security, "aiRuntime"), "Private AI inventory predates M17.");
  }
  const status = security.columns?.filter(([, column]) => column === "onboarding_status") ?? [];
  if (!hasOnboarding(version)) {
    assertCapture(!status.length && !Object.hasOwn(security, "onboardingView"), "Onboarding objects predate M15.");
    return;
  }
  const settings = security.relations.find(({ name }) => name === "user_settings");
  const view = security.relations.find(({ name }) => name === "onboarding_window");
  const constraint = security.constraints.find(({ name }) => name === "user_settings_onboarding_status_check");
  assertCapture(settings?.kind === "r" && settings.rls && settings.owner === "postgres" &&
    JSON.stringify(status) === JSON.stringify([["user_settings", "onboarding_status", "text", false, "", null]]) &&
    constraint?.table === "user_settings" && constraint.validated &&
    constraint.definition === "CHECK ((onboarding_status = ANY (ARRAY['offered'::text, 'completed'::text, 'dismissed'::text])))",
  "Unexpected onboarding status column, RLS or constraint.");
  assertCapture(view?.kind === "v" && view.owner === "postgres" && security.onboardingAccess === true &&
    JSON.stringify(view.options) === '["security_invoker=true"]' &&
    JSON.stringify(security.columns.filter(([table]) => table === "onboarding_window")) === JSON.stringify([
      ["onboarding_window", "rollout_at", "timestamp with time zone", false, "", null],
      ["onboarding_window", "has_settings", "boolean", false, "", null],
    ]), "Unexpected onboarding view columns or access.");
  const definition = security.onboardingView?.trim().replace(/\s+/g, " ");
  const literal = definition?.match(/^SELECT '(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?\+00)'/)?.[1];
  assertCapture(literal && definition === "SELECT '" + literal + "'::timestamp with time zone AS rollout_at, " +
    "(s.user_id IS NOT NULL) AS has_settings FROM (( SELECT auth.uid() AS id) owner " +
    "LEFT JOIN user_settings s ON ((s.user_id = owner.id))) WHERE ((owner.id IS NOT NULL) AND (s.onboarding_status IS NULL));",
  "Unexpected onboarding view definition or rollout literal.");
  return literal;
}

export function verifyArchiveStructure(tools, directory, versions = migrationVersions) {
  const schema = join(directory, "schema.dump");
  const data = join(directory, "data.dump");
  const entries = tocEntries(archiveToc(tools, data));
  const actual = entries.filter((entry) => entry.startsWith("TABLE DATA "))
    .map((entry) => entry.split(" ").slice(2, 4).join(".")).sort();
  const tables = archiveDataTables(versions);
  assertCapture(entries.length === tables.length && JSON.stringify(actual) === JSON.stringify([...tables].sort()),
    "Data archive TOC does not match the exact table scope.");
  const definitions = tocEntries(archiveToc(tools, schema));
  for (const table of [...appTables.map((name) => `public ${name}`), "supabase_migrations schema_migrations"]) {
    assertCapture(definitions.filter((entry) => entry.startsWith(`TABLE ${table} `)).length === 1, `Missing schema definition for ${table}.`);
  }
  const expectedKinds = ["VIEW public daily_nutrition_totals ", "POLICY public ", "FK CONSTRAINT public ",
    "TRIGGER public ", "INDEX public ", "ACL public ", "DEFAULT ACL "];
  for (const kind of expectedKinds) {
    assertCapture(definitions.some((entry) => entry.startsWith(kind)), `Schema archive missing ${kind.trim()}.`);
  }
  for (const name of archiveFunctions(versions)) {
    assertCapture(definitions.some((entry) => entry.startsWith(`FUNCTION public ${name}(`)), `Missing function definition for ${name}.`);
  }
  const version = backupSchemaVersion(versions);
  assertCapture(version, "Unsupported archive history.");
  const signatures = [];
  if (hasAiRuntime(version)) {
    assertCapture(definitions.includes("SCHEMA - ai_runtime postgres"), "Missing private AI schema.");
    assertCapture(definitions.includes("FUNCTION public transition_ai_attempt(text, text, uuid, uuid, jsonb) nutrition_ai_runtime"),
      "Unexpected M17 transition signature or owner.");
  }
  if (hasOffRuntime(versions)) {
    assertCapture(definitions.includes("SCHEMA - off_runtime postgres"), "Missing private runtime schema.");
    signatures.push("reserve_off_request(text)");
  }
  if (hasSnapshots(version)) signatures.push("read_recipe_snapshot(uuid)", "export_account(boolean)");
  for (const signature of signatures) {
    assertCapture(definitions.includes("FUNCTION public " + signature + " postgres"), "Unexpected RPC signature or owner.");
  }
  const objects = definitions.filter((item) => /^(?:TABLE|VIEW|MATERIALIZED VIEW|FOREIGN TABLE|SEQUENCE|FUNCTION|PROCEDURE) /.test(item))
    .map((item) => item.split("(")[0].split(" ").slice(0, 3).join(" ")).sort();
  const expected = [...appTables.map((name) => "TABLE public " + name), "TABLE supabase_migrations schema_migrations",
    "VIEW public daily_nutrition_totals", ...archiveFunctions(versions).map((name) => "FUNCTION public " + name)];
  if (hasOnboarding(version)) expected.push("VIEW public onboarding_window");
  if (hasOffRuntime(versions)) expected.push("TABLE off_runtime request_budget");
  if (version === "OFF account budget" || hasAiRuntime(version)) expected.push("TABLE off_runtime account_request_budget");
  if (hasAiRuntime(version)) expected.push("TABLE ai_runtime control", "TABLE ai_runtime eligibility",
    "TABLE ai_runtime attempt", "VIEW ai_runtime verified_accounts");
  assertCapture(JSON.stringify(objects) === JSON.stringify(expected.sort()), "Unexpected archive definitions.");
  if (hasOffRuntime(versions)) {
    assertCapture(definitions.some((entry) => entry.startsWith("TABLE off_runtime request_budget ")),
      "Missing definition for the OFF request budget.");
  }
  for (const path of [schema, data]) tools.run("pg_restore", ["--file=-", "--exit-on-error"], { inputFile: path, discard: true });
}

export async function verifyManifest(directory) {
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  const expected = ["data.dump", "restore_defaults.sql", "schema.dump"];
  assertCapture(manifest.formatVersion === 1 && JSON.stringify(Object.keys(manifest.files).sort()) === JSON.stringify(expected),
    "Unknown backup manifest format or file scope.");
  for (const name of expected) {
    const { bytes, sha256 } = await fileFingerprint(join(directory, name));
    assertCapture(bytes > 0 && bytes === manifest.files[name].bytes && sha256 === manifest.files[name].sha256, `Hash or size mismatch for ${name}.`);
  }
  return manifest;
}

export async function capturePostgresBackup({ tools, directory, sourceCommit, restoreDefaults, validateInventory, afterSnapshot }) {
  assertCapture(/^[a-f0-9]{40}$/.test(sourceCommit) && restoreDefaults.length > 0, "Missing source revision or restore prelude.");
  const toolVersions = Object.fromEntries(["pg_dump", "pg_restore"].map((tool) => [tool, tools.run(tool, ["--version"])]));
  assertCapture(Object.values(toolVersions).every((version) => /\(PostgreSQL\) 17\./.test(version)), "Expected PostgreSQL 17 backup tools.");
  const capturedAt = new Date().toISOString();
  const inventory = await withSnapshot(tools, async (snapshot, query) => {
    if (afterSnapshot) await afterSnapshot();
    const versions = JSON.parse(await query(migrationsSql));
    const version = backupSchemaVersion(versions);
    assertCapture(version, "Unexpected migration history.");
    const result = JSON.parse(await query(snapshotInventorySql(versions)));
    assertCapture(JSON.stringify(result.migrationVersions) === JSON.stringify(versions) &&
      result.counts[migrationTable] === String(versions.length), "Inconsistent snapshot migration history.");
    assertCapture(result.hasAiSchema === hasAiRuntime(version), "Unexpected private AI schema.");
    if (hasAiRuntime(version)) assertCapture(result.aiBackupReadOnly === true, "Unexpected M17 backup privileges.");
    delete result.hasAiSchema;
    delete result.aiBackupReadOnly;
    assertCapture(result.serverVersionNumber >= 170000 && result.serverVersionNumber < 180000 && result.isReadOnly &&
      result.role === "nutrition_backup" && result.database === "postgres", "Unexpected server version, database, or snapshot role.");
    validateSchema(result.migrationVersions, result.scope, result.security);
    const unexpected = result.dependencies.filter(({ direction, schema, managed }) =>
      direction !== "references" || schema !== "auth" || !["auth.users", "auth.users.id", "auth.users_pkey", "auth.uid()"].includes(managed));
    assertCapture(unexpected.length === 0, `Unexpected managed dependencies: ${JSON.stringify(unexpected)}`);
    if (hasOffRuntime(result.migrationVersions)) {
      assertCapture(result.runtimeReadOnly === true, "Unexpected OFF backup privileges.");
    }
    delete result.runtimeReadOnly; // Capture guard only, keep the format 1 inventory unchanged.
    validateInventory(result);
    const args = ["--format=custom", "--no-password", "--lock-wait-timeout=5s", `--snapshot=${snapshot}`];
    tools.run("pg_dump", [...args, "--schema-only", "--strict-names", ...archiveSchemaScopes(result.migrationVersions).map((scopeName) => `--schema=${scopeName}`)],
      { outputFile: join(directory, "schema.dump") });
    tools.run("pg_dump", [...args, "--data-only", "--strict-names", ...archiveDataTables(result.migrationVersions).map((name) => `--table=${name}`)],
      { outputFile: join(directory, "data.dump") });
    return result;
  });

  await writeFile(join(directory, "restore_defaults.sql"), restoreDefaults, { flag: "wx", mode: 0o600 });
  verifyArchiveStructure(tools, directory, inventory.migrationVersions);
  const files = {};
  for (const name of ["schema.dump", "data.dump", "restore_defaults.sql"]) files[name] = await fileFingerprint(join(directory, name));
  const { scope: relations, ...facts } = inventory;
  const manifest = { formatVersion: 1, capturedAt, sourceCommit, toolVersions,
    scope: { dataTables: archiveDataTables(inventory.migrationVersions), schemaSchemas: archiveSchemaScopes(inventory.migrationVersions), relations }, ...facts, files };
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return manifest;
}
