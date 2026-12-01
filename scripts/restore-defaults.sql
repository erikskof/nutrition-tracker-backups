-- Keep local and deployed migration behavior tied to the verified migration role.
do $$
begin
  if current_user <> 'postgres' then
    raise exception 'default privilege migration must run as postgres; current_user is %', current_user;
  end if;
end
$$;

-- New public tables, sequences, and functions created by postgres require
-- explicit API-role grants. These are schema-specific defaults.
alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on functions from anon, authenticated, service_role;

-- PostgreSQL's default EXECUTE grant to PUBLIC is global and additive with
-- schema-specific ACLs, so revoke it separately at the global level.
alter default privileges for role postgres
  revoke execute on functions from public;

-- Global defaults are additive with schema-specific defaults. Keep new tables
-- created by the verified migration role inaccessible until explicitly granted.
do $migration_guard$
begin
  if current_user <> 'postgres' then
    raise exception 'global table default privilege migration must run as postgres; current_user is %', current_user;
  end if;
end
$migration_guard$;

alter default privileges for role postgres
  revoke all on tables from anon, authenticated;
