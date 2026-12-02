-- ============================================================
-- 耗材采购台账 · 管理员账号 + 全站统计
-- 在 SQL Editor 里整段跑一次。可重复执行。
-- ============================================================

-- ---------- 1. 成员表补字段 ----------

alter table public.members add column if not exists username text;
alter table public.members add column if not exists is_admin boolean not null default false;

create unique index if not exists members_username_uniq
  on public.members (lower(username)) where username is not null;

-- ---------- 2. 是不是管理员 ----------

create or replace function public.is_admin()
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select coalesce(
    (select m.is_admin from public.members m where m.id = auth.uid()),
    false
  );
$$;

grant execute on function public.is_admin() to authenticated;

-- ---------- 3. 用「用户名或邮箱」换登录邮箱 ----------

create or replace function public.email_of_login(p_login text)
returns text
language sql
security definer
set search_path = public
stable
as $$
  select m.email
  from public.members m
  where lower(m.username) = lower(trim(p_login))
     or lower(m.email)    = lower(trim(p_login))
  limit 1;
$$;

grant execute on function public.email_of_login(text) to anon, authenticated;

-- ---------- 4. 权限函数加「管理员直通」 ----------

create or replace function public.can_read(p_list uuid)
returns boolean language sql security definer set search_path = public stable
as $$ select public.is_admin() or public.my_role(p_list) is not null; $$;

create or replace function public.can_write(p_list uuid)
returns boolean language sql security definer set search_path = public stable
as $$ select public.is_admin() or public.my_role(p_list) in ('owner','full','edit'); $$;

create or replace function public.can_manage(p_list uuid)
returns boolean language sql security definer set search_path = public stable
as $$ select public.is_admin() or public.my_role(p_list) in ('owner','full'); $$;

grant execute on function public.can_read(uuid)   to authenticated;
grant execute on function public.can_write(uuid)  to authenticated;
grant execute on function public.can_manage(uuid) to authenticated;

-- 管理员也能删任何清单
drop policy if exists lists_delete on public.lists;
create policy lists_delete on public.lists
  for delete to authenticated
  using (public.is_admin() or public.my_role(id) = 'owner');

-- ---------- 5. 全站统计（只有管理员能读） ----------

create or replace function public.admin_stats()
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_admin boolean;
  v_storage_bytes bigint;
  v_storage_files bigint;
  v_db_bytes bigint;
begin
  select coalesce((select m.is_admin from public.members m where m.id = auth.uid()), false) into v_admin;
  if not v_admin then
    raise exception 'not_admin';
  end if;

  begin
    select coalesce(sum((o.metadata->>'size')::bigint), 0), count(*)
      into v_storage_bytes, v_storage_files
      from storage.objects o;
  exception when others then
    v_storage_bytes := 0;
    v_storage_files := 0;
  end;

  begin
    v_db_bytes := pg_database_size(current_database());
  exception when others then
    v_db_bytes := 0;
  end;

  return json_build_object(
    'users',        (select count(*) from public.members),
    'admins',       (select count(*) from public.members where is_admin),
    'lists',        (select count(*) from public.lists),
    'items',        (select count(*) from public.items),
    'invoices',     (select count(*) from public.invoices),
    'photos',       (select count(*) from public.photos),
    'messages',     (select count(*) from public.messages),
    'friendships',  (select count(*) from public.friendships),
    'storage_bytes', v_storage_bytes,
    'storage_files', v_storage_files,
    'db_bytes',      v_db_bytes
  );
end;
$$;

grant execute on function public.admin_stats() to authenticated;

-- ---------- 6. 把「凤梨」设成管理员 ----------

update public.members
   set username = '凤梨',
       is_admin = true,
       display_name = '凤梨'
 where lower(email) = 'fengli@yzz.local';

-- 管理员名单（看一眼）
select id, display_name, username, email, is_admin from public.members where is_admin;
