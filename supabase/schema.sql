-- ============================================================
-- 耗材采购台账 · Supabase 初始化脚本
-- 用法：Supabase 控制台 → 左侧 SQL Editor → New query → 整段粘贴 → Run
-- 只需跑一次。重复跑也不会报错（都带 if not exists / on conflict）。
-- ============================================================

alter table public.items add column if not exists price numeric;
alter table public.items add column if not exists total numeric;
alter table public.items add column if not exists link text;

-- ---------- 1. 数据表 ----------
-- 注：items 的 price/total/link 是后加的，用上面的 ALTER 补列

create table if not exists public.members (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.lists (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  list_date date not null default current_date,
  note text not null default '',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.items (
  id uuid primary key default gen_random_uuid(),
  list_id uuid not null references public.lists(id) on delete cascade,
  name text not null,
  spec text not null default '',
  unit text not null default '件',
  qty numeric not null default 1,
  got numeric not null default 0,
  category text not null default '其他',
  note text not null default '',
  position integer not null default 0,
  updated_at timestamptz not null default now()
);
create index if not exists items_list_idx on public.items(list_id);

create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  list_id uuid not null references public.lists(id) on delete cascade,
  number text not null default '',
  issued_on date,
  amount numeric,
  supplier text not null default '',
  verified boolean not null default false,
  file_path text,
  file_name text,
  created_at timestamptz not null default now()
);
create index if not exists invoices_list_idx on public.invoices(list_id);

-- 一张票可以带多个物品
create table if not exists public.invoice_items (
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  item_id uuid not null references public.items(id) on delete cascade,
  primary key (invoice_id, item_id)
);
create index if not exists inv_items_item_idx on public.invoice_items(item_id);

create table if not exists public.photos (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items(id) on delete cascade,
  file_path text not null,
  file_name text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists photos_item_idx on public.photos(item_id);

create table if not exists public.invites (
  code text primary key,
  used_by uuid references auth.users(id) on delete set null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

-- ---------- 2. 行级权限：没登录的一条都看不到 ----------

alter table public.members       enable row level security;
alter table public.lists         enable row level security;
alter table public.items         enable row level security;
alter table public.invoices      enable row level security;
alter table public.invoice_items enable row level security;
alter table public.photos        enable row level security;
alter table public.invites       enable row level security;

drop policy if exists members_rw on public.members;
create policy members_rw on public.members
  for all to authenticated using (true) with check (true);

drop policy if exists lists_rw on public.lists;
create policy lists_rw on public.lists
  for all to authenticated using (true) with check (true);

drop policy if exists items_rw on public.items;
create policy items_rw on public.items
  for all to authenticated using (true) with check (true);

drop policy if exists invoices_rw on public.invoices;
create policy invoices_rw on public.invoices
  for all to authenticated using (true) with check (true);

drop policy if exists inv_items_rw on public.invoice_items;
create policy inv_items_rw on public.invoice_items
  for all to authenticated using (true) with check (true);

drop policy if exists photos_rw on public.photos;
create policy photos_rw on public.photos
  for all to authenticated using (true) with check (true);

-- invites 故意一条 policy 都不建：登录用户也读不到邀请码表，
-- 只能通过下面两个函数校验和核销。

-- ---------- 3. 邀请码校验（不写在前端代码里） ----------

create or replace function public.check_invite(p_code text)
returns boolean
language sql
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.invites
    where code = p_code and used_by is null
  );
$$;

create or replace function public.claim_invite(p_code text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    return false;
  end if;
  update public.invites
     set used_by = v_uid, used_at = now()
   where code = p_code and used_by is null;
  return found;
end;
$$;

grant execute on function public.check_invite(text) to anon, authenticated;
grant execute on function public.claim_invite(text) to authenticated;

-- ---------- 补齐表权限（Supabase 新项目默认不自动授权） ----------
grant usage on schema public to anon, authenticated;

grant select, insert, update, delete
  on public.members, public.lists, public.items,
     public.invoices, public.invoice_items, public.photos
  to authenticated;

grant all on all sequences in schema public to authenticated;

grant execute on function public.check_invite(text) to anon, authenticated;
grant execute on function public.claim_invite(text) to authenticated;

-- ---------- 4. 新用户自动建档 ----------

create or replace function public.on_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.members(id, display_name)
  values (
    new.id,
    coalesce(nullif(new.raw_user_meta_data->>'display_name', ''), split_part(new.email, '@', 1))
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists trg_on_new_user on auth.users;
create trigger trg_on_new_user
  after insert on auth.users
  for each row execute function public.on_new_user();

-- ---------- 5. 文件存储桶（放实物照和发票） ----------

insert into storage.buckets (id, name, public)
values ('ledger', 'ledger', false)
on conflict (id) do nothing;

drop policy if exists ledger_read on storage.objects;
create policy ledger_read on storage.objects
  for select to authenticated using (bucket_id = 'ledger');

drop policy if exists ledger_insert on storage.objects;
create policy ledger_insert on storage.objects
  for insert to authenticated with check (bucket_id = 'ledger');

drop policy if exists ledger_update on storage.objects;
create policy ledger_update on storage.objects
  for update to authenticated using (bucket_id = 'ledger');

drop policy if exists ledger_delete on storage.objects;
create policy ledger_delete on storage.objects
  for delete to authenticated using (bucket_id = 'ledger');

-- ---------- 6. 第一枚邀请码 ----------

insert into public.invites(code) values ('HCLT-2026-FIRST')
on conflict (code) do nothing;
