-- =============================================================================
-- Find a Match (find-a-match.html): player availability + court-booking links
-- -----------------------------------------------------------------------------
-- Run in the Supabase dashboard: SQL Editor → New query → paste → Run.
-- Run supabase/winter_league.sql first: the court settings reuse its
-- commissioner list and passcode. Re-running this file is safe; it never
-- overwrites players' availability or the saved court settings.
--
-- Access model (same as the Winter League; the site has no Supabase Auth):
--   * Anyone with the public site key can read these tables. They hold player
--     ids and times only, never contact details.
--   * Writes go only through the functions below. A player is whoever is picked
--     under "My Ladder" (honor system), so the functions check that the player
--     exists and the times make sense, not who is really asking.
--   * Court settings need the commissioner passcode, checked here.
--
-- BEFORE LAUNCH: the booking link and the preferred courts start out empty and
-- the page shows a marked placeholder for each. Fill them in on the page:
-- Find a Match → Book a Court → Edit (visible to commissioners).
-- =============================================================================

create table if not exists public.player_availability (
  id          bigint generated always as identity primary key,
  player_id   bigint not null references public.players(id) on delete cascade,
  day_of_week smallint not null check (day_of_week between 1 and 7),  -- 1 = Monday
  start_time  time not null,
  end_time    time not null,
  check (start_time < end_time)
);
create index if not exists player_availability_player_idx on public.player_availability (player_id);

-- One date only. 'extra' adds time; 'off' removes usual weekly time.
-- 'off' with no times means the whole day.
create table if not exists public.player_availability_exceptions (
  id          bigint generated always as identity primary key,
  player_id   bigint not null references public.players(id) on delete cascade,
  on_date     date not null,
  kind        text not null check (kind in ('extra', 'off')),
  start_time  time,
  end_time    time,
  check ((start_time is null) = (end_time is null)),
  check (start_time < end_time),
  check (kind = 'off' or start_time is not null)
);
create index if not exists player_availability_exceptions_idx
  on public.player_availability_exceptions (on_date, player_id);

create table if not exists public.court_settings (
  id          boolean primary key default true check (id),  -- single row
  booking_url text,
  courts      text[] not null default '{}'
);
insert into public.court_settings (id) values (true) on conflict (id) do nothing;

do $$
declare t text;
begin
  foreach t in array array['player_availability','player_availability_exceptions','court_settings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "Public read" on public.%I', t);
    execute format('create policy "Public read" on public.%I for select to anon, authenticated using (true)', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to anon, authenticated', t);
  end loop;
end $$;

-- ── Checks shared by the two "add" functions ───────────────────────────────

create or replace function public._availability_check(p_player bigint, p_start time, p_end time)
returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if not exists (select 1 from public.players where id = p_player) then
    raise exception 'Pick your name under My Ladder first.';
  end if;
  if p_start is null or p_end is null then
    raise exception 'Choose a start and end time.';
  end if;
  if p_end <= p_start then
    raise exception 'The end time has to be after the start time.';
  end if;
  if p_start < time '06:00' or p_end > time '23:00'
     or extract(epoch from p_start)::int % 1800 <> 0
     or extract(epoch from p_end)::int % 1800 <> 0 then
    raise exception 'Times run from 6 am to 11 pm, in half-hour steps.';
  end if;
  -- One change at a time per player, so a double tap can't add a slot twice.
  perform pg_advisory_xact_lock(hashtext('player_availability'), p_player::int);
end $$;

-- ── Player actions ──────────────────────────────────────────────────────────

create or replace function public.availability_add_weekly(
  p_player bigint, p_day int, p_start time, p_end time)
returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  perform public._availability_check(p_player, p_start, p_end);
  if p_day is null or p_day not between 1 and 7 then
    raise exception 'Choose a day of the week.';
  end if;
  if exists (select 1 from public.player_availability
             where player_id = p_player and day_of_week = p_day
               and start_time < p_end and end_time > p_start) then
    raise exception 'That overlaps a time you already have on that day. Remove the old one first.';
  end if;
  if (select count(*) from public.player_availability where player_id = p_player) >= 21 then
    raise exception 'That''s the most weekly times one player can have (21).';
  end if;
  insert into public.player_availability (player_id, day_of_week, start_time, end_time)
  values (p_player, p_day, p_start, p_end);
end $$;

create or replace function public.availability_remove_weekly(p_player bigint, p_id bigint)
returns void
language sql security definer set search_path = public, pg_temp
as $$
  delete from public.player_availability where id = p_id and player_id = p_player;
$$;

create or replace function public.availability_add_exception(
  p_player bigint, p_date date, p_kind text, p_start time default null, p_end time default null)
returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_today   date := (now() at time zone 'America/New_York')::date;
  v_all_day boolean := p_kind = 'off' and p_start is null and p_end is null;
begin
  if p_kind is null or p_kind not in ('extra', 'off') then
    raise exception 'Choose whether you''re free or not available.';
  end if;
  perform public._availability_check(
    p_player,
    case when v_all_day then time '06:00' else p_start end,
    case when v_all_day then time '23:00' else p_end end);
  if p_date is null or p_date < v_today or p_date > v_today + 90 then
    raise exception 'Choose a date in the next 90 days.';
  end if;
  if exists (select 1 from public.player_availability_exceptions
             where player_id = p_player and on_date = p_date and kind = p_kind
               and (v_all_day or start_time is null
                    or (start_time < p_end and end_time > p_start))) then
    raise exception 'That overlaps a one-time change you already have on that date. Remove the old one first.';
  end if;
  if (select count(*) from public.player_availability_exceptions
      where player_id = p_player and on_date >= v_today) >= 40 then
    raise exception 'That''s the most upcoming one-time changes one player can have (40).';
  end if;
  insert into public.player_availability_exceptions (player_id, on_date, kind, start_time, end_time)
  values (p_player, p_date, p_kind, p_start, p_end);
end $$;

create or replace function public.availability_remove_exception(p_player bigint, p_id bigint)
returns void
language sql security definer set search_path = public, pg_temp
as $$
  delete from public.player_availability_exceptions where id = p_id and player_id = p_player;
$$;

-- ── Commissioner: booking link + preferred courts ───────────────────────────

create or replace function public.court_settings_save(
  p_actor bigint, p_passcode text, p_booking_url text, p_courts text[])
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare
  v_url    text := nullif(trim(p_booking_url), '');
  v_courts text[];
begin
  perform public._league_assert_commissioner(
    (select max(season_id) from public.league_roster where player_id = p_actor and is_commissioner),
    p_actor, p_passcode);
  if v_url is not null and (v_url !~* '^https?://[^[:space:]]+$' or length(v_url) > 500) then
    raise exception 'The booking link has to be a full web address starting with https://';
  end if;
  select coalesce(array_agg(trim(c) order by n), '{}') into v_courts
  from unnest(p_courts) with ordinality as x(c, n) where trim(c) <> '';
  if cardinality(v_courts) > 12 or exists (select 1 from unnest(v_courts) c where length(c) > 100) then
    raise exception 'List up to 12 courts, 100 characters each.';
  end if;
  insert into public.court_settings (id, booking_url, courts) values (true, v_url, v_courts)
  on conflict (id) do update set booking_url = excluded.booking_url, courts = excluded.courts;
end $$;

-- ── Who may call what ───────────────────────────────────────────────────────

revoke execute on function public._availability_check(bigint, time, time) from public, anon, authenticated;
do $$
declare f text;
begin
  foreach f in array array[
    'availability_add_weekly(bigint, int, time, time)',
    'availability_remove_weekly(bigint, bigint)',
    'availability_add_exception(bigint, date, text, time, time)',
    'availability_remove_exception(bigint, bigint)',
    'court_settings_save(bigint, text, text, text[])'
  ] loop
    execute format('revoke execute on function public.%s from public', f);
    execute format('grant execute on function public.%s to anon, authenticated', f);
  end loop;
end $$;

-- Make the new tables and functions visible to the site right away.
notify pgrst, 'reload schema';
