-- 정원 1단계: 예약 대상마다 정원(같은 시간에 받을 수 있는 인원)
-- 인원 방식 업종(식당, 카페, 공방)만 정원을 바꿀 수 있고, 1인 방식 업종은 1명 그대로
-- 예약할 때 인원을 넣고 정원까지 받는 것은 다음 단계

alter table public.resources add column if not exists capacity int not null default 1;
alter table public.resources drop constraint if exists resources_capacity_check;
alter table public.resources add constraint resources_capacity_check check (capacity between 1 and 100);

-- 정원 저장 (내 매장 예약 대상만)
create or replace function public.set_resource_capacity(p_id bigint, p_capacity int)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_category text;
begin
  if not public.owns_resource(p_id) then
    raise exception 'NOT_OWNER';
  end if;
  if p_capacity is null or p_capacity < 1 or p_capacity > 100 then
    raise exception 'BAD_CAPACITY';
  end if;

  select s.category into v_category
  from public.resources r
  join public.stores s on s.id = r.store_id
  where r.id = p_id;
  -- 1인 방식 업종은 정원 1
  if p_capacity <> 1 and v_category not in ('restaurant', 'cafe', 'class') then
    raise exception 'ONE_PERSON_ONLY';
  end if;

  update public.resources set capacity = p_capacity where id = p_id;
end $$;

revoke all on function public.set_resource_capacity(bigint, int) from public, anon;
grant execute on function public.set_resource_capacity(bigint, int) to authenticated;
