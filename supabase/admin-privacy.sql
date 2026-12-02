-- ============================================================
-- 撤回管理员对他人清单的读取权限
-- 管理员只保留「看统计数字」，看不到任何人的清单内容
-- 在 SQL Editor 里整段跑一次。可重复执行。
-- ============================================================

-- 权限判定函数：去掉 is_admin 直通，回到「只认清单成员」
create or replace function public.can_read(p_list uuid)
returns boolean language sql security definer set search_path = public stable
as $$ select public.my_role(p_list) is not null; $$;

create or replace function public.can_write(p_list uuid)
returns boolean language sql security definer set search_path = public stable
as $$ select public.my_role(p_list) in ('owner','full','edit'); $$;

create or replace function public.can_manage(p_list uuid)
returns boolean language sql security definer set search_path = public stable
as $$ select public.my_role(p_list) in ('owner','full'); $$;

grant execute on function public.can_read(uuid)   to authenticated;
grant execute on function public.can_write(uuid)  to authenticated;
grant execute on function public.can_manage(uuid) to authenticated;

-- 删除清单也只能删自己的
drop policy if exists lists_delete on public.lists;
create policy lists_delete on public.lists
  for delete to authenticated
  using (public.my_role(id) = 'owner');

-- 统计函数保持不变：只返回数量与容量，不返回任何清单内容
-- （admin_stats 里没有 name / 物品名 / 照片路径之类的东西）
