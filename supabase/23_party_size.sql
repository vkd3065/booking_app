-- 정원 2단계: 예약할 때 인원을 넣고, 인원 방식은 정원까지 받음
-- 1인 방식은 지금처럼 uniq_active_slot이 같은 시간 두 번째 예약을 막음
-- 인원 방식은 그 시간을 잠그고(pg_advisory_xact_lock) 인원 합계가 정원을 넘는지 확인

-- 인원 방식 업종 (lib/category.ts와 같은 목록)
create or replace function public.is_group_category(p_category text)
returns boolean
language sql immutable set search_path = ''
as $$
  select p_category in ('restaurant', 'cafe', 'class');
$$;

-- 예약 인원, 인원 방식 예약 표시
alter table public.reservations add column if not exists party_size int not null default 1;
alter table public.reservations drop constraint if exists reservations_party_size_check;
alter table public.reservations add constraint reservations_party_size_check check (party_size between 1 and 100);
alter table public.reservations add column if not exists is_group boolean not null default false;

update public.reservations r set is_group = true
from public.resources x
join public.stores s on s.id = x.store_id
where x.id = r.resource_id and public.is_group_category(s.category) and not r.is_group;

-- 같은 시간 booked 하나는 1인 방식 예약에만 (인원 방식은 합계로 확인)
drop index if exists public.uniq_active_slot;
create unique index uniq_active_slot
  on public.reservations (resource_id, slot)
  where status = 'booked' and not is_group;

-- 이 시간에 이미 받은 인원
create or replace function public.seats_taken(p_resource_id bigint, p_slot timestamptz)
returns int
language sql stable security definer set search_path = ''
as $$
  select coalesce(sum(party_size), 0)::int
  from public.reservations
  where resource_id = p_resource_id and slot = p_slot and status = 'booked';
$$;

-- 남은 자리 (예약 확인 창에 표시)
create or replace function public.seats_left(p_resource_id bigint, p_slot timestamptz)
returns int
language sql stable security definer set search_path = ''
as $$
  select greatest(x.capacity - public.seats_taken(x.id, p_slot), 0)
  from public.resources x
  where x.id = p_resource_id and x.active;
$$;

-- 예약된 시간: 정원이 다 찬 시간만 (1인 방식은 정원이 1이라 예약이 있으면 다 참)
create or replace function public.get_taken_slots(p_resource_id bigint, p_day date)
returns setof timestamptz
language sql stable security definer set search_path = ''
as $$
  select r.slot
  from public.reservations r
  join public.resources x on x.id = r.resource_id
  where r.resource_id = p_resource_id
    and r.status = 'booked'
    and r.slot >= (p_day::timestamp at time zone 'Asia/Seoul')
    and r.slot <  ((p_day + 1)::timestamp at time zone 'Asia/Seoul')
  group by r.slot, x.capacity
  having sum(r.party_size) >= x.capacity;
$$;

-- AI 도우미가 보는 예약된 시간도 같은 기준
create or replace function public.taken_between(p_from timestamptz, p_to timestamptz)
returns table (resource_id bigint, slot timestamptz)
language sql stable security definer set search_path = ''
as $$
  select r.resource_id, r.slot
  from public.reservations r
  join public.resources x on x.id = r.resource_id
  where r.status = 'booked' and r.slot >= p_from and r.slot < p_to
  group by r.resource_id, r.slot, x.capacity
  having sum(r.party_size) >= x.capacity;
$$;

-- 시간 칸을 눌렀을 때: 정원이 다 찬 시간이면 SLOT_TAKEN (나머지는 04와 같음)
create or replace function public.hold_slot(p_resource_id bigint, p_slot timestamptz)
returns int
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'LOGIN_REQUIRED';
  end if;
  if p_slot <= now() then
    raise exception 'PAST_SLOT';
  end if;
  if public.seats_taken(p_resource_id, p_slot) >= (select capacity from public.resources where id = p_resource_id) then
    raise exception 'SLOT_TAKEN';
  end if;

  -- 지난 대기 정리, 내 다른 대기는 하나만 남김
  delete from public.slot_holds where expires_at <= now() or user_id = v_uid;

  insert into public.slot_holds (user_id, resource_id, slot, expires_at)
  values (v_uid, p_resource_id, p_slot, now() + interval '60 seconds');

  return public.hold_position(p_resource_id, p_slot);
end $$;

-- 예약: 인원(p_party)을 받음. 인자가 늘어서 예전 함수는 지움
drop function if exists public.book_slot(bigint, timestamptz);
create or replace function public.book_slot(p_resource_id bigint, p_slot timestamptz, p_party int default 1)
returns bigint
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid   uuid := auth.uid();
  v_score int;
  v_susp  timestamptz;
  v_days  int;
  v_max   int;
  v_count int;
  v_open  int;
  v_close int;
  v_cap   int;
  v_group boolean;
  v_found boolean;
  v_used  int := 0;
  v_hour  int;
  v_id    bigint;
begin
  if v_uid is null then
    raise exception 'LOGIN_REQUIRED';
  end if;

  -- 같은 시간 대기 줄을 잠가서 확인 순서를 한 줄로 세움
  perform 1 from public.slot_holds
  where resource_id = p_resource_id and slot = p_slot
  for update;

  if public.hold_position(p_resource_id, p_slot) > 0 then
    raise exception 'WAIT_TURN';
  end if;

  -- 예약 대상 (정원을 바꾸는 중이면 끝날 때까지 기다림)
  select r.open_hour, r.close_hour, r.capacity, public.is_group_category(s.category)
    into v_open, v_close, v_cap, v_group
  from public.resources r
  join public.stores s on s.id = r.store_id
  where r.id = p_resource_id and r.active
  for share of r;
  v_found := found;

  -- 인원 방식: 같은 대상, 같은 시간 예약은 하나씩 차례로 (트랜잭션이 끝나면 풀림)
  if v_group then
    perform pg_advisory_xact_lock(p_resource_id::int, (extract(epoch from p_slot) / 3600)::int);
  end if;

  select score, suspended_until into v_score, v_susp
  from public.profiles
  where id = v_uid
  for update;

  if v_susp is not null then
    if now() < v_susp then
      raise exception 'SUSPENDED';
    end if;
    perform public.apply_score(v_uid, 50 - v_score, '제한 해제');
    v_score := 50;
  end if;
  if v_score < 50 then
    raise exception 'SUSPENDED';
  end if;

  v_days := case when v_score >= 120 then 30 when v_score >= 80 then 14 else 7 end;
  v_max  := case when v_score >= 120 then 3  when v_score >= 80 then 2  else 1 end;

  if p_slot > now() + make_interval(days => v_days) then
    raise exception 'TOO_FAR';
  end if;

  -- 주의 등급은 인기 시간대 불가
  if v_score < 80 and public.is_peak(p_resource_id, p_slot) then
    raise exception 'PEAK_LIMIT';
  end if;

  select count(*) into v_count
  from public.reservations
  where user_id = v_uid and status = 'booked' and slot > now();
  if v_count >= v_max then
    raise exception 'LIMIT_RESERVATIONS';
  end if;

  if not v_found then
    raise exception 'NO_RESOURCE';
  end if;

  if p_slot <= now() then
    raise exception 'PAST_SLOT';
  end if;
  if date_trunc('hour', p_slot) <> p_slot then
    raise exception 'BAD_SLOT';
  end if;
  v_hour := extract(hour from p_slot at time zone 'Asia/Seoul');
  if v_hour < v_open or v_hour >= v_close then
    raise exception 'CLOSED_HOUR';
  end if;

  -- 인원은 1명부터 정원까지 (1인 방식은 정원이 1이라 1명만)
  if p_party is null or p_party < 1 or p_party > v_cap then
    raise exception 'BAD_PARTY';
  end if;

  if v_group then
    if exists (select 1 from public.reservations
               where user_id = v_uid and resource_id = p_resource_id and slot = p_slot and status = 'booked') then
      raise exception 'ALREADY_MINE';
    end if;
    v_used := public.seats_taken(p_resource_id, p_slot);
    if v_used >= v_cap then
      raise exception 'SLOT_TAKEN';
    end if;
    if v_used + p_party > v_cap then
      raise exception 'NOT_ENOUGH_SEATS';
    end if;
  end if;

  insert into public.reservations (user_id, resource_id, slot, party_size, is_group)
  values (v_uid, p_resource_id, p_slot, p_party, v_group)
  returning id into v_id;

  if v_group and v_used + p_party < v_cap then
    -- 자리가 남으면 내 대기만 지움 (뒷사람은 이어서 예약할 수 있음)
    delete from public.slot_holds where resource_id = p_resource_id and slot = p_slot and user_id = v_uid;
  else
    -- 이 시간 대기는 전부 정리 (뒷사람은 SLOT_TAKEN 안내를 받음)
    delete from public.slot_holds where resource_id = p_resource_id and slot = p_slot;
  end if;
  return v_id;

exception
  when unique_violation then
    raise exception 'SLOT_TAKEN';          -- 이미 예약된 시간 (1인 방식)
end $$;

-- 대기 신청: 정원이 다 찬 시간에만 (나머지는 10과 같음)
create or replace function public.join_waitlist(p_resource_id bigint, p_slot timestamptz)
returns bigint
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid   uuid := auth.uid();
  v_score int;
  v_id    bigint;
begin
  if v_uid is null then
    raise exception 'LOGIN_REQUIRED';
  end if;
  if p_slot <= now() then
    raise exception 'PAST_SLOT';
  end if;

  select score into v_score from public.profiles where id = v_uid;
  if v_score < 50 then
    raise exception 'SUSPENDED';
  end if;

  if exists (select 1 from public.reservations
             where resource_id = p_resource_id and slot = p_slot and status = 'booked' and user_id = v_uid) then
    raise exception 'ALREADY_MINE';
  end if;
  if public.seats_taken(p_resource_id, p_slot) < coalesce((select capacity from public.resources where id = p_resource_id), 1) then
    raise exception 'NOT_TAKEN';
  end if;

  -- 동시에 걸 수 있는 대기는 3건까지
  if (select count(*) from public.waitlist
      where user_id = v_uid and status = 'waiting' and slot > now()) >= 3 then
    raise exception 'WAIT_LIMIT';
  end if;

  insert into public.waitlist (user_id, resource_id, slot)
  values (v_uid, p_resource_id, p_slot)
  returning id into v_id;
  return v_id;
exception
  when unique_violation then
    raise exception 'ALREADY_WAITING';
end $$;

-- 자리가 났을 때 대기자 배정 (17과 같고, 인원 방식은 예약과 같은 자물쇠를 걸고 1명으로 배정)
create or replace function public.assign_waiter(p_resource_id bigint, p_slot timestamptz)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  w       record;
  v_score int;
  v_days  int;
  v_max   int;
  v_count int;
  v_cap   int;
  v_group boolean;
begin
  if p_slot <= now() then
    return null;
  end if;

  select r.capacity, public.is_group_category(s.category) into v_cap, v_group
  from public.resources r
  join public.stores s on s.id = r.store_id
  where r.id = p_resource_id;

  if v_group then
    perform pg_advisory_xact_lock(p_resource_id::int, (extract(epoch from p_slot) / 3600)::int);
    if public.seats_taken(p_resource_id, p_slot) >= v_cap then
      return null;
    end if;
  end if;

  for w in
    select wl.id, wl.user_id
    from public.waitlist wl
    join public.profiles p on p.id = wl.user_id
    where wl.resource_id = p_resource_id and wl.slot = p_slot and wl.status = 'waiting'
    order by p.score desc, wl.created_at, wl.id
  loop
    -- 대기자 점수 행을 잠그고 지금 등급으로 다시 확인
    select score into v_score from public.profiles where id = w.user_id for update;
    v_days := case when v_score >= 120 then 30 when v_score >= 80 then 14 else 7 end;
    v_max  := case when v_score >= 120 then 3 when v_score >= 80 then 2 else 1 end;
    select count(*) into v_count
    from public.reservations
    where user_id = w.user_id and status = 'booked' and slot > now();

    continue when v_score < 50;
    continue when p_slot > now() + make_interval(days => v_days);
    continue when v_count >= v_max;
    continue when v_score < 80 and public.is_peak(p_resource_id, p_slot);
    -- 이미 이 시간에 예약이 있으면 건너뜀
    continue when exists (select 1 from public.reservations
                          where user_id = w.user_id and resource_id = p_resource_id and slot = p_slot and status = 'booked');

    insert into public.reservations (user_id, resource_id, slot, is_group)
    values (w.user_id, p_resource_id, p_slot, v_group);
    update public.waitlist set status = 'assigned' where id = w.id;
    return w.user_id;
  end loop;
  return null;
end $$;

-- 정원 저장 (22와 같고, 이미 받은 인원보다 작게 줄이지 못하게)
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

  -- 예약과 동시에 바뀌지 않게 예약 대상 행을 잠금
  select s.category into v_category
  from public.resources r
  join public.stores s on s.id = r.store_id
  where r.id = p_id
  for update of r;
  -- 1인 방식 업종은 정원 1
  if p_capacity <> 1 and not public.is_group_category(v_category) then
    raise exception 'ONE_PERSON_ONLY';
  end if;
  if exists (select 1 from public.reservations
             where resource_id = p_id and status = 'booked' and slot > now()
             group by slot
             having sum(party_size) > p_capacity) then
    raise exception 'CAPACITY_TOO_SMALL';
  end if;

  update public.resources set capacity = p_capacity where id = p_id;
end $$;

-- 권한
revoke all on function public.seats_taken(bigint, timestamptz) from public, anon, authenticated;
revoke all on function public.seats_left(bigint, timestamptz) from public, anon;
grant execute on function public.seats_left(bigint, timestamptz) to authenticated;
revoke all on function public.book_slot(bigint, timestamptz, int) from public, anon;
grant execute on function public.book_slot(bigint, timestamptz, int) to authenticated;
