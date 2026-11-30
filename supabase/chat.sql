-- ============================================================
-- 耗材采购台账 · 好友文字聊天
-- 在 SQL Editor 里整段跑一次。可重复执行。
-- ============================================================

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references auth.users(id) on delete cascade,
  receiver_id uuid not null references auth.users(id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now(),
  read_at timestamptz
);

create index if not exists messages_peer_idx
  on public.messages(sender_id, receiver_id, created_at desc);

alter table public.messages enable row level security;

grant select, insert, update on public.messages to authenticated;

drop policy if exists msg_read on public.messages;
drop policy if exists msg_send on public.messages;
drop policy if exists msg_mark on public.messages;

-- 只有收发双方能读
create policy msg_read on public.messages
  for select to authenticated
  using (sender_id = auth.uid() or receiver_id = auth.uid());

-- 只能以自己的身份发，且必须是好友
create policy msg_send on public.messages
  for insert to authenticated
  with check (
    sender_id = auth.uid()
    and exists (
      select 1 from public.friendships f
      where f.user_id = auth.uid() and f.friend_id = receiver_id
    )
  );

-- 收件人可以把消息标记成已读
create policy msg_mark on public.messages
  for update to authenticated
  using (receiver_id = auth.uid())
  with check (receiver_id = auth.uid());
