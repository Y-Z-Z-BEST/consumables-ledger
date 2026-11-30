-- ============================================================
-- 耗材采购台账 · 好友与清单协作权限
-- 在 SQL Editor 里整段跑一次。可重复执行。
-- ============================================================

-- ---------- 1. members 补 email，注册时自动写入 ----------

alter table public.members add column if not exists email text;

create or replace function public.on_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.members(id, display_name, email)
  values (
    new.id,
    coalesce(nullif(new.raw_user_meta_data->>'display_name', ''), split_part(new.email, '@', 1)),
    new.email
  )
  on conflict (id) do update set email = excluded.email;
  return new;
end;
$$;

-- 把已经注册的用户补上 email
insert into public.members(id, display_name, email)
select id,
       coalesce(nullif(raw_user_meta_data->>'display_name', ''), split_part(email, '@', 1)),
       email
from auth.users
on conflict (id) do update set email = excluded.email;

-- ---------- 2. 好友表（双向存两条） ----------

create table if not exists public.friendships (
  user_id uuid not null references auth.users(id) on delete cascade,
  friend_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, friend_id)
);

-- ---------- 3. 清单成员与角色 ----------
-- role: owner（创建人）/ full（完全访问）/ edit（可编辑）/ upload（仅可上传）

create table if not exists public.list_members (
  list_id uuid not null references public.lists(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'edit',
  created_at timestamptz not null default now(),
  primary key (list_id, user_id)
);

-- 已有的清单，创建人补成 owner
insert into public.list_members(list_id, user_id, role)
select id, created_by, 'owner' from public.lists where created_by is not null
on conflict (list_id, user_id) do nothing;

-- ---------- 4. 权限判定函数 ----------

create or replace function public.my_role(p_list uuid)
returns text
language sql
security definer
set search_path = public
stable
as $$
  select coalesce(
    (select lm.role from public.list_members lm
      where lm.list_id = p_list and lm.user_id = auth.uid()),
    (select case when l.created_by = auth.uid() then 'owner' end
       from public.lists l where l.id = p_list)
  );
$$;

create or replace function public.can_read(p_list uuid)
returns boolean language sql security definer set search_path = public stable
as $$ select public.my_role(p_list) is not null; $$;

create or replace function public.can_write(p_list uuid)
returns boolean language sql security definer set search_path = public stable
as $$ select public.my_role(p_list) in ('owner','full','edit'); $$;

create or replace function public.can_manage(p_list uuid)
returns boolean language sql security definer set search_path = public stable
as $$ select public.my_role(p_list) in ('owner','full'); $$;

grant execute on function public.my_role(uuid)   to authenticated;
grant execute on function public.can_read(uuid)  to authenticated;
grant execute on function public.can_write(uuid) to authenticated;
grant execute on function public.can_manage(uuid) to authenticated;

-- ---------- 5. 按邮箱找人（给「添加好友」用） ----------

create or replace function public.find_user_by_email(p_email text)
returns table(id uuid, display_name text)
language sql
security definer
set search_path = public
stable
as $$
  select m.id, coalesce(m.display_name, split_part(m.email, '@', 1))
  from public.members m
  where lower(m.email) = lower(trim(p_email))
  limit 1;
$$;

grant execute on function public.find_user_by_email(text) to authenticated;

-- 加好友（双向写两条，必须走 definer，前端插别人的行会被 RLS 拒）
create or replace function public.add_friend(p_email text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_other uuid;
  v_name text;
begin
  if v_me is null then return 'NOT_LOGGED_IN'; end if;
  select m.id, coalesce(m.display_name, m.email)
    into v_other, v_name
    from public.members m
   where lower(m.email) = lower(trim(p_email))
   limit 1;
  if v_other is null then return 'NOT_FOUND'; end if;
  if v_other = v_me then return 'SELF'; end if;
  insert into public.friendships(user_id, friend_id) values (v_me, v_other) on conflict do nothing;
  insert into public.friendships(user_id, friend_id) values (v_other, v_me) on conflict do nothing;
  return 'OK:' || coalesce(v_name, '');
end;
$$;

create or replace function public.remove_friend(p_friend uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare v_me uuid := auth.uid();
begin
  if v_me is null then return false; end if;
  delete from public.friendships
   where (user_id = v_me and friend_id = p_friend)
      or (user_id = p_friend and friend_id = v_me);
  return true;
end;
$$;

grant execute on function public.add_friend(text) to authenticated;
grant execute on function public.remove_friend(uuid) to authenticated;

-- 顺便：看看自己是谁
create or replace function public.whoami_id()
returns uuid language sql stable as $$ select auth.uid(); $$;
grant execute on function public.whoami_id() to authenticated;

-- ---------- 6. 表权限 ----------

grant usage on schema public to anon, authenticated;

grant select, insert, update, delete
  on public.friendships, public.list_members
  to authenticated;

-- ---------- 7. 重写行级权限：从「全员可见」改成「按清单成员」 ----------

alter table public.friendships  enable row level security;
alter table public.list_members enable row level security;

-- members：登录后可读（要显示名字），只能改自己
drop policy if exists members_rw on public.members;
drop policy if exists members_read on public.members;
drop policy if exists members_self on public.members;
create policy members_read on public.members
  for select to authenticated using (true);
create policy members_self on public.members
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- lists
drop policy if exists lists_rw on public.lists;
drop policy if exists lists_read on public.lists;
drop policy if exists lists_insert on public.lists;
drop policy if exists lists_update on public.lists;
drop policy if exists lists_delete on public.lists;
create policy lists_read on public.lists
  for select to authenticated using (public.can_read(id));
create policy lists_insert on public.lists
  for insert to authenticated with check (created_by = auth.uid());
create policy lists_update on public.lists
  for update to authenticated using (public.can_manage(id)) with check (public.can_manage(id));
create policy lists_delete on public.lists
  for delete to authenticated using (public.my_role(id) = 'owner');

-- items
drop policy if exists items_rw on public.items;
drop policy if exists items_read on public.items;
drop policy if exists items_write on public.items;
create policy items_read on public.items
  for select to authenticated using (public.can_read(list_id));
create policy items_write on public.items
  for all to authenticated using (public.can_write(list_id)) with check (public.can_write(list_id));

-- invoices（仅可上传的角色也能传票）
drop policy if exists invoices_rw on public.invoices;
drop policy if exists invoices_read on public.invoices;
drop policy if exists invoices_write on public.invoices;
create policy invoices_read on public.invoices
  for select to authenticated using (public.can_read(list_id));
create policy invoices_write on public.invoices
  for all to authenticated using (public.can_read(list_id)) with check (public.can_read(list_id));

-- invoice_items
drop policy if exists inv_items_rw on public.invoice_items;
drop policy if exists inv_items_read on public.invoice_items;
drop policy if exists inv_items_write on public.invoice_items;
create policy inv_items_read on public.invoice_items
  for select to authenticated using (
    exists (select 1 from public.invoices v where v.id = invoice_id and public.can_read(v.list_id))
  );
create policy inv_items_write on public.invoice_items
  for all to authenticated using (
    exists (select 1 from public.invoices v where v.id = invoice_id and public.can_read(v.list_id))
  ) with check (
    exists (select 1 from public.invoices v where v.id = invoice_id and public.can_read(v.list_id))
  );

-- photos
drop policy if exists photos_rw on public.photos;
drop policy if exists photos_read on public.photos;
drop policy if exists photos_write on public.photos;
create policy photos_read on public.photos
  for select to authenticated using (
    exists (select 1 from public.items i where i.id = item_id and public.can_read(i.list_id))
  );
create policy photos_write on public.photos
  for all to authenticated using (
    exists (select 1 from public.items i where i.id = item_id and public.can_read(i.list_id))
  ) with check (
    exists (select 1 from public.items i where i.id = item_id and public.can_read(i.list_id))
  );

-- list_members：成员可见，管理权限者可增删改
drop policy if exists lm_read on public.list_members;
drop policy if exists lm_write on public.list_members;
create policy lm_read on public.list_members
  for select to authenticated using (public.can_read(list_id) or user_id = auth.uid());
create policy lm_write on public.list_members
  for all to authenticated using (public.can_manage(list_id)) with check (public.can_manage(list_id));

-- friendships：自己的关系
drop policy if exists fr_read on public.friendships;
drop policy if exists fr_write on public.friendships;
create policy fr_read on public.friendships
  for select to authenticated using (user_id = auth.uid() or friend_id = auth.uid());
create policy fr_write on public.friendships
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
