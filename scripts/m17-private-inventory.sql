-- Synchronized from nutrition-tracker/scripts/verify-production-security.sql.
-- Copy the complete M17 PRIVATE INVENTORY block when the authoritative check changes.
  with schema_target as (
    select * from pg_namespace where nspname = 'ai_runtime'
  ), runtime_role as (
    select * from pg_roles where rolname = 'nutrition_ai_runtime'
  ), private_objects as (
    select c.* from pg_class c join schema_target s on s.oid = c.relnamespace
    where c.relkind in ('r','v','p','m','S','f')
  ), expected_grants (object_name, column_name, role_name, privilege) as (
    select 'schema', '', 'nutrition_ai_runtime', 'USAGE'
    union all select relname::text, '', 'nutrition_ai_runtime', 'SELECT'
      from (values ('verified_accounts'),('control'),('attempt'),('eligibility')) as r(relname)
    union all select 'attempt', '', 'nutrition_ai_runtime', 'DELETE'
    union all select 'schema', '', 'nutrition_backup', 'USAGE' where to_regrole('nutrition_backup') is not null
    union all select relname, '', 'nutrition_backup', 'SELECT'
      from (values ('control'),('attempt'),('eligibility')) as r(relname) where to_regrole('nutrition_backup') is not null
    union all select object_name, col, 'nutrition_ai_runtime', privilege
      from (values
        ('control','UPDATE',array['enabled','tavily_opening','blocked_until','groq_requests_left','groq_requests_until','groq_tokens_left','groq_tokens_until']),
        ('eligibility','INSERT',array['account_id','acknowledged_version','acknowledged_at']),
        ('eligibility','UPDATE',array['acknowledged_version','acknowledged_at']),
        ('attempt','INSERT',array['account_id','request_id','generation','reserved_at','expires_at','period_start']),
        ('attempt','UPDATE',array['search_at','search_finished_at','credits','generation_at','input_tokens','output_tokens','finished_at'])
      ) as allowed(object_name,privilege,columns) cross join unnest(columns) as col
  ), actual_grants (object_name, column_name, role_name, privilege, grantable) as (
    select 'schema', '', grantee::regrole::text, privilege_type, is_grantable
      from schema_target cross join lateral aclexplode(nspacl) where grantee <> nspowner
    union all select relname::text, '', grantee::regrole::text, privilege_type, is_grantable
      from private_objects cross join lateral aclexplode(relacl) where grantee <> relowner
    union all select relname::text, attname::text, grantee::regrole::text, privilege_type, is_grantable
      from private_objects join pg_attribute on attrelid = oid cross join lateral aclexplode(attacl)
      where attnum > 0 and not attisdropped
  ), grant_drift as (
    (select * from actual_grants except select *, false from expected_grants)
    union all
    (select *, false from expected_grants except select * from actual_grants)
  ), eligibility_view as (
    select * from private_objects where relname = 'verified_accounts'
  ), view_dependencies as (
    select array_agg(pg_describe_object(d.refclassid,d.refobjid,d.refobjsubid) order by d.refobjsubid) as objects
      from eligibility_view v join pg_rewrite w on w.ev_class = v.oid
      join pg_depend d on d.classid = 'pg_rewrite'::regclass and d.objid = w.oid
      where d.deptype = 'n' and (d.refclassid,d.refobjid) <> ('pg_class'::regclass,v.oid)
  ), transition as (
    select * from pg_proc where oid = to_regprocedure('public.transition_ai_attempt(text,text,uuid,uuid,jsonb)')
  ), private_definitions as (
    select 'pg_constraint'::regclass as kind, x.oid from private_objects c join pg_constraint x on x.conrelid=c.oid
    where x.contype <> 'f'
    union all select 'pg_attrdef'::regclass, x.oid from private_objects c join pg_attrdef x on x.adrelid=c.oid
    union all select 'pg_policy'::regclass, x.oid from private_objects c join pg_policy x on x.polrelid=c.oid
  ), checks as (
    select jsonb_build_object(
      'runtimeRole', coalesce((select not rolcanlogin and not rolinherit and not rolbypassrls and not rolsuper
        and not rolcreaterole and not rolcreatedb and not rolreplication
        and not exists(select from pg_auth_members m where m.member=r.oid
          or (m.roleid=r.oid and (m.set_option or m.inherit_option or m.member<>to_regrole('postgres'))))
        and not has_schema_privilege(r.oid,to_regnamespace('auth'),'USAGE')
        and not has_schema_privilege(r.oid,to_regnamespace('public'),'CREATE')
        and not exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
          where n.nspname in ('public','auth','off_runtime') and c.relkind in ('r','v','m','p','f')
            and (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
               or has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
        from runtime_role r),false),
      'objects', coalesce((select nspowner=to_regrole('postgres') from schema_target),false)
        and (select array_agg(relname::text order by relname) = array['attempt','control','eligibility','verified_accounts']
             and bool_and(relowner=to_regrole('postgres') and not relforcerowsecurity and
               case when relname='verified_accounts' then relkind='v' and not relrowsecurity
                 else relkind='r' and relrowsecurity end)
             from private_objects),
      'grants', not exists (select from grant_drift) and not exists (
        select from schema_target s cross join pg_roles r
        where r.rolname in ('authenticator','anon','authenticated','service_role') and
          (has_schema_privilege(r.oid,s.oid,'USAGE,CREATE') or exists (
            select from private_objects c
            where has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
               or has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))),
      'policies', coalesce((select count(*)=3 and count(distinct tablename)=3 and bool_and(
        tablename in ('control','attempt','eligibility') and policyname='ai_' || tablename || '_runtime'
        and permissive='PERMISSIVE' and roles=array['nutrition_ai_runtime']::name[]
        and cmd='ALL' and qual='true' and with_check='true') from pg_policies where schemaname='ai_runtime'),false),
      'view', coalesce((select reloptions is null and
        (select array_agg(attname::text order by attnum) from pg_attribute where attrelid=v.oid and attnum>0 and not attisdropped)
          = array['id','banned_until']
        and regexp_replace(trim(pg_get_viewdef(v.oid)), '\s+', ' ', 'g') =
          'SELECT id, banned_until FROM auth.users WHERE ((email_confirmed_at IS NOT NULL) AND (deleted_at IS NULL) AND (NOT is_anonymous));'
        from eligibility_view v),false),
      'dependencies', coalesce((select cardinality(objects)=5 and objects @> array[
        'column id of table auth.users','column banned_until of table auth.users','column deleted_at of table auth.users',
        'column email_confirmed_at of table auth.users','column is_anonymous of table auth.users']
        from view_dependencies),false)
        and (select count(*)=1 and bool_and(c.relname='eligibility' and x.confrelid=to_regclass('auth.users')
          and x.convalidated and x.confdeltype='c'
          and pg_get_constraintdef(x.oid)='FOREIGN KEY (account_id) REFERENCES auth.users(id) ON DELETE CASCADE')
          from private_objects c join pg_constraint x on x.conrelid=c.oid and x.contype='f')
        and not exists(select from private_objects c join pg_trigger t on t.tgrelid=c.oid where not t.tgisinternal)
        and not exists(select from private_definitions x join pg_depend d on (d.classid,d.objid)=(x.kind,x.oid)
          cross join lateral pg_identify_object(d.refclassid,d.refobjid,d.refobjsubid) ref
          where ref.schema not in ('ai_runtime','pg_catalog')),
      'transition', coalesce((select p.prosecdef and p.proowner=to_regrole('nutrition_ai_runtime')
        and p.proconfig=array['search_path=""','lock_timeout=2s']
        and (select count(*)=1 and bool_and(grantee=to_regrole('authenticated') and privilege_type='EXECUTE' and not is_grantable)
             from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) where grantee<>p.proowner)
        and has_function_privilege('authenticated',p.oid,'EXECUTE')
        and not exists(select from pg_roles r where r.rolname in ('nutrition_backup','authenticator','anon','service_role')
          and has_function_privilege(r.oid,p.oid,'EXECUTE'))
        from transition p),false)
    ) as detail
  )
  select detail, not exists (select from jsonb_each(checks.detail) c where c.value <> 'true'::jsonb) as passed
  from checks
