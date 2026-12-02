-- ============================================================
-- 耗材采购台账 · 昵称每月可改一次
-- 在 SQL Editor 里整段跑一次。可重复执行。
-- ============================================================

alter table public.members add column if not exists nickname_updated_at timestamptz;

create or replace function public.change_nickname(p_name text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_last timestamptz;
  v_clean text := trim(coalesce(p_name, ''));
begin
  if v_me is null then
    return 'NOT_LOGGED_IN';
  end if;
  if length(v_clean) = 0 then
    return 'EMPTY';
  end if;
  if length(v_clean) > 24 then
    return 'TOO_LONG';
  end if;

  select nickname_updated_at into v_last from public.members where id = v_me;

  if v_last is not null and v_last > now() - interval '30 days' then
    return 'TOO_SOON:' || to_char(v_last + interval '30 days', 'YYYY-MM-DD');
  end if;

  update public.members
     set display_name = v_clean,
         nickname_updated_at = now()
   where id = v_me;

  return 'OK';
end;
$$;

grant execute on function public.change_nickname(text) to authenticated;

-- 看看自己上次改名是什么时候
create or replace function public.my_nickname_info()
returns table(display_name text, nickname_updated_at timestamptz, next_change_at timestamptz)
language sql
security definer
set search_path = public
stable
as $$
  select m.display_name,
         m.nickname_updated_at,
         case when m.nickname_updated_at is null then null
              else m.nickname_updated_at + interval '30 days' end
  from public.members m
  where m.id = auth.uid();
$$;

grant execute on function public.my_nickname_info() to authenticated;
