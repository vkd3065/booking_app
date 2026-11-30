-- 여러 매장: 매장 주인 권한
-- 판정, 예약 현황, 예약 대상, 인기 시간대는 그 매장 주인만 처리 (사이트 관리자도 자기 매장만)
-- 회원 점수, 통계, 이의신청, AI 도우미는 신용 점수가 회원 전체 공통이라 사이트 관리자가 계속 담당

-- 이 예약 대상이 내 매장 것인지
create or replace function public.owns_resource(p_resource bigint)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.resources r
    join public.stores s on s.id = r.store_id
    where r.id = p_resource and s.owner_id = auth.uid()
  );
$$;

-- 이 회원이 내 매장에 예약한 적이 있는지 (판정 화면에서 회원 이름을 보기 위해)
create or replace function public.is_my_customer(p_user uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.reservations v
    join public.resources r on r.id = v.resource_id
    join public.stores s on s.id = r.store_id
    where v.user_id = p_user and s.owner_id = auth.uid()
  );
$$;

-- 판정: 내 매장 예약만
create or replace function public.mark_visit(p_id bigint)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_user  uuid;
  v_res   bigint;
  v_delta int;
begin
  select user_id, resource_id into v_user, v_res
  from public.reservations
  where id = p_id and status = 'booked' and slot <= now()
  for update;
  if not found then
    raise exception 'CANNOT_DECIDE';
  end if;
  if not public.owns_resource(v_res) then
    raise exception 'NOT_OWNER';
  end if;
  v_delta := public.apply_score(v_user, 5, '방문', p_id);
  update public.reservations set status = 'done', score_delta = v_delta where id = p_id;
end $$;

create or replace function public.mark_no_show(p_id bigint)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_user  uuid;
  v_res   bigint;
  v_slot  timestamptz;
  v_delta int;
begin
  select user_id, resource_id, slot into v_user, v_res, v_slot
  from public.reservations
  where id = p_id and status = 'booked' and slot <= now()
  for update;
  if not found then
    raise exception 'CANNOT_DECIDE';
  end if;
  if not public.owns_resource(v_res) then
    raise exception 'NOT_OWNER';
  end if;
  -- 노쇼 기준: 예약 시각 15분 경과까지 미방문
  if now() < v_slot + interval '15 minutes' then
    raise exception 'NO_SHOW_TOO_EARLY';
  end if;
  v_delta := public.apply_score(v_user, -30, '노쇼', p_id);
  update public.reservations set status = 'no_show', score_delta = v_delta where id = p_id;
end $$;

create or replace function public.undo_decision(p_id bigint)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_user  uuid;
  v_res   bigint;
  v_delta int;
begin
  select user_id, resource_id, score_delta into v_user, v_res, v_delta
  from public.reservations
  where id = p_id and status in ('done', 'no_show')
  for update;
  if not found then
    raise exception 'CANNOT_UNDO';
  end if;
  if not public.owns_resource(v_res) then
    raise exception 'NOT_OWNER';
  end if;
  -- 결제 기록이 방문의 근거라서 되돌리지 않음
  if exists (select 1 from public.payments where reservation_id = p_id) then
    raise exception 'PAID_VISIT';
  end if;
  perform public.apply_score(v_user, -v_delta, '판정 취소', p_id);
  update public.reservations set status = 'booked', score_delta = 0 where id = p_id;
end $$;

-- 예약 대상: 새로 만들면 내 매장에, 수정은 내 매장 것만
create or replace function public.save_resource(p_id bigint, p_name text, p_open int, p_close int)
returns bigint
language plpgsql security definer set search_path = ''
as $$
declare
  v_store bigint;
  v_id    bigint;
begin
  if coalesce(trim(p_name), '') = '' then
    raise exception 'BAD_NAME';
  end if;
  if p_open < 0 or p_close > 24 or p_open >= p_close then
    raise exception 'BAD_HOURS';
  end if;

  if p_id is null then
    select id into v_store from public.stores where owner_id = auth.uid();
    if v_store is null then
      raise exception 'NO_STORE';
    end if;
    insert into public.resources (store_id, name, open_hour, close_hour)
    values (v_store, trim(p_name), p_open, p_close)
    returning id into v_id;
    return v_id;
  end if;

  if not public.owns_resource(p_id) then
    raise exception 'NOT_OWNER';
  end if;
  -- 운영 시간을 줄일 때, 줄어든 시간에 잡힌 예약이 있으면 막음
  if exists (
    select 1 from public.reservations
    where resource_id = p_id and status = 'booked' and slot > now()
      and (extract(hour from slot at time zone 'Asia/Seoul') < p_open
        or extract(hour from slot at time zone 'Asia/Seoul') >= p_close)
  ) then
    raise exception 'HAS_RESERVATIONS';
  end if;

  update public.resources
  set name = trim(p_name), open_hour = p_open, close_hour = p_close
  where id = p_id;
  return p_id;
end $$;

create or replace function public.set_resource_active(p_id bigint, p_active boolean)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.owns_resource(p_id) then
    raise exception 'NOT_OWNER';
  end if;
  -- 남은 예약이 있으면 숨길 수 없음
  if not p_active and exists (
    select 1 from public.reservations
    where resource_id = p_id and status = 'booked' and slot > now()
  ) then
    raise exception 'HAS_RESERVATIONS';
  end if;
  update public.resources set active = p_active where id = p_id;
end $$;

create or replace function public.set_resource_price(p_id bigint, p_price integer)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.owns_resource(p_id) then
    raise exception 'NOT_OWNER';
  end if;
  if p_price is null or p_price < 0 then
    raise exception 'BAD_PRICE';
  end if;
  update public.resources set price = p_price where id = p_id;
end $$;

-- 조회 규칙: 매장 주인은 자기 매장 예약, 숨긴 예약 대상, 예약한 회원을 봄
drop policy if exists "매장 주인은 자기 매장 예약 조회" on public.reservations;
create policy "매장 주인은 자기 매장 예약 조회"
  on public.reservations for select
  to authenticated
  using (public.owns_resource(resource_id));

drop policy if exists "매장 주인은 숨긴 자원도 조회" on public.resources;
create policy "매장 주인은 숨긴 자원도 조회"
  on public.resources for select
  to authenticated
  using (public.owns_resource(id));

drop policy if exists "매장 주인은 예약한 회원 조회" on public.profiles;
create policy "매장 주인은 예약한 회원 조회"
  on public.profiles for select
  to authenticated
  using (public.is_my_customer(id));

-- 인기 시간대: 자기 매장 예약 대상만
drop policy if exists "관리자만 인기 시간대 추가" on public.peak_hours;
drop policy if exists "관리자만 인기 시간대 삭제" on public.peak_hours;
drop policy if exists "매장 주인만 인기 시간대 추가" on public.peak_hours;
drop policy if exists "매장 주인만 인기 시간대 삭제" on public.peak_hours;
create policy "매장 주인만 인기 시간대 추가"
  on public.peak_hours for insert
  to authenticated
  with check (public.owns_resource(resource_id));
create policy "매장 주인만 인기 시간대 삭제"
  on public.peak_hours for delete
  to authenticated
  using (public.owns_resource(resource_id));

revoke all on function public.owns_resource(bigint) from public, anon;
revoke all on function public.is_my_customer(uuid) from public, anon;
grant execute on function public.owns_resource(bigint) to authenticated;
grant execute on function public.is_my_customer(uuid) to authenticated;
