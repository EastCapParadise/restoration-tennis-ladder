-- =============================================================================
-- Winter 2027 Men's Doubles League (winter-league.html)
-- -----------------------------------------------------------------------------
-- Run in the Supabase dashboard: SQL Editor → New query → paste → Run.
-- Safe to run again: tables/indexes are "if not exists", policies and
-- functions are replaced, and the seed only fills in what's missing. Re-running
-- after adding a missing player (e.g. Sean McIlroy via join.html) attaches him
-- to the roster and to the weeks he anchors.
--
-- THEN, once, in a separate query (don't commit the passcode to the repo):
--     select public.league_set_commissioner_passcode('<choose a passcode>');
--
-- Structurally separate from the ladder: nothing here reads or writes the
-- ladder's matches/ratings/points. It only references players(id).
--
-- Access model (the site has no Supabase Auth — identity is the same
-- honor-system "My Ladder" pick used elsewhere on the site):
--   * The public site key can SELECT every league table, and nothing else.
--   * Every write goes through a SECURITY DEFINER function below, which does
--     the enforcement server-side: sign-up windows (now() vs opens_at /
--     closes_at), no self-withdraw after close, score validation, and the
--     reported_by / last_edited_by stamps.
--   * Commissioner functions additionally require the commissioner passcode
--     (bcrypt-hashed in a table nobody can read through the API) AND that the
--     acting player is flagged is_commissioner on the roster.
--   * reported_by / last_edited_by / added_by hold the acting PLAYER id (there
--     are no auth user ids on this site).
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

-- ── Tables ──────────────────────────────────────────────────────────────────

create table if not exists public.league_seasons (
  id            bigint generated always as identity primary key,
  name          text not null,
  match_time    text not null default '8:30–10:30 pm',
  points_total  numeric not null default 30 check (points_total > 0),
  level_step    numeric not null default 0.1 check (level_step >= 0),
  min_matches   int not null default 3 check (min_matches >= 1),
  tz            text not null default 'America/New_York'
);
create unique index if not exists league_seasons_name_key on public.league_seasons (name);

create table if not exists public.league_roster (
  season_id       bigint not null references public.league_seasons(id),
  player_id       bigint not null references public.players(id),
  tier            char(1) not null check (tier in ('A','B','C')),
  tier_value      int not null,
  rank            int,
  area            text,
  is_commissioner boolean not null default false,
  primary key (season_id, player_id),
  check (tier_value = case tier when 'A' then 3 when 'B' then 2 else 1 end)
);

create table if not exists public.league_weeks (
  season_id  bigint not null references public.league_seasons(id),
  week_no    int not null check (week_no between 0 and 52),   -- 0 = bonus week
  play_date  date not null,
  venue      text not null,
  anchor_id  bigint references public.players(id),            -- must-attend player
  courts     int not null default 2 check (courts between 2 and 3),
  opens_at   timestamptz not null,
  closes_at  timestamptz not null,
  counts     boolean not null default true,                    -- false = bonus week
  primary key (season_id, week_no),
  check (closes_at > opens_at)
);

create table if not exists public.league_signups (
  id           bigint generated always as identity primary key,
  season_id    bigint not null,
  week_no      int not null,
  player_id    bigint not null references public.players(id),
  signed_at    timestamptz not null default now(),   -- server time, authoritative
  added_by     bigint references public.players(id), -- commissioner who added them
  withdrawn_at timestamptz,
  foreign key (season_id, week_no) references public.league_weeks(season_id, week_no)
);
create unique index if not exists league_signups_one_active
  on public.league_signups (season_id, week_no, player_id) where withdrawn_at is null;

create table if not exists public.league_lineups (
  season_id bigint not null,
  week_no   int not null,
  court     int not null check (court between 1 and 3),
  team      char(1) not null check (team in ('a','b')),
  slot      int not null check (slot in (1,2)),
  player_id bigint not null references public.players(id),
  primary key (season_id, week_no, court, team, slot),
  foreign key (season_id, week_no) references public.league_weeks(season_id, week_no)
);

create table if not exists public.league_matches (
  season_id      bigint not null,
  week_no        int not null,
  court          int not null check (court between 1 and 3),
  s1a int check (s1a >= 0), s1b int check (s1b >= 0),
  s2a int check (s2a >= 0), s2b int check (s2b >= 0),
  s3a int check (s3a >= 0), s3b int check (s3b >= 0),
  third_format   text check (third_format in ('mtb','set')),
  team_a         bigint[] not null,   -- lineup snapshot at first report; score from this
  team_b         bigint[] not null,
  reported_by    bigint references public.players(id),
  reported_at    timestamptz default now(),
  last_edited_by bigint references public.players(id),
  last_edited_at timestamptz,
  primary key (season_id, week_no, court),
  foreign key (season_id, week_no) references public.league_weeks(season_id, week_no)
);

-- Commissioner passcode. RLS on with no policies + no grants = unreadable via API.
create table if not exists public.league_commissioner_secret (
  id            boolean primary key default true check (id),
  passcode_hash text
);

-- ── Row level security: read-only to the site key ──────────────────────────

do $$
declare t text;
begin
  foreach t in array array['league_seasons','league_roster','league_weeks',
                           'league_signups','league_lineups','league_matches'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "League data is public to read" on public.%I', t);
    execute format('create policy "League data is public to read" on public.%I
                      for select to anon, authenticated using (true)', t);
    execute format('revoke insert, update, delete, truncate on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to anon, authenticated', t);
  end loop;
end $$;

alter table public.league_commissioner_secret enable row level security;
revoke all on public.league_commissioner_secret from anon, authenticated;

-- ── Internal helpers (not callable from the site) ──────────────────────────

create or replace function public._league_week(p_season bigint, p_week int)
returns public.league_weeks
language plpgsql stable security definer set search_path = public, extensions, pg_temp
as $$
declare w public.league_weeks;
begin
  select * into w from public.league_weeks where season_id = p_season and week_no = p_week;
  if not found then raise exception 'That week doesn''t exist.'; end if;
  return w;
end $$;

create or replace function public._league_assert_roster(p_season bigint, p_player bigint)
returns void
language plpgsql stable security definer set search_path = public, extensions, pg_temp
as $$
begin
  if p_player is null or not exists (
    select 1 from public.league_roster where season_id = p_season and player_id = p_player
  ) then
    raise exception 'Only players on the league roster can do that.';
  end if;
end $$;

create or replace function public._league_assert_commissioner(p_season bigint, p_actor bigint, p_passcode text)
returns void
language plpgsql stable security definer set search_path = public, extensions, pg_temp
as $$
declare h text;
begin
  select passcode_hash into h from public.league_commissioner_secret where id;
  if h is null then
    raise exception 'The commissioner passcode hasn''t been set up yet.';
  end if;
  if p_passcode is null or extensions.crypt(p_passcode, h) <> h then
    raise exception 'Incorrect commissioner passcode.';
  end if;
  if not exists (
    select 1 from public.league_roster
    where season_id = p_season and player_id = p_actor and is_commissioner
  ) then
    raise exception 'Only league commissioners can do that.';
  end if;
end $$;

revoke execute on function public._league_week(bigint, int)                         from public, anon, authenticated;
revoke execute on function public._league_assert_roster(bigint, bigint)              from public, anon, authenticated;
revoke execute on function public._league_assert_commissioner(bigint, bigint, text) from public, anon, authenticated;

-- Dashboard-only: set or change the commissioner passcode.
create or replace function public.league_set_commissioner_passcode(p_passcode text)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  if p_passcode is null or length(p_passcode) < 8 then
    raise exception 'Use a passcode of at least 8 characters.';
  end if;
  insert into public.league_commissioner_secret (id, passcode_hash)
  values (true, extensions.crypt(p_passcode, extensions.gen_salt('bf', 10)))
  on conflict (id) do update set passcode_hash = excluded.passcode_hash;
end $$;
revoke execute on function public.league_set_commissioner_passcode(text) from public, anon, authenticated;

-- ── Player actions ──────────────────────────────────────────────────────────

-- Sign up. Window enforced against server time.
create or replace function public.league_sign_up(p_season bigint, p_week int, p_player bigint)
returns public.league_signups
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare w public.league_weeks; r public.league_signups;
begin
  perform public._league_assert_roster(p_season, p_player);
  w := public._league_week(p_season, p_week);
  if now() < w.opens_at then raise exception 'Sign-ups for this week aren''t open yet.'; end if;
  if now() >= w.closes_at then raise exception 'Sign-ups for this week have closed.'; end if;
  if w.anchor_id = p_player then
    raise exception 'You''re this week''s must-attend player, so you''re already #1 on the list.';
  end if;
  begin
    insert into public.league_signups (season_id, week_no, player_id)
    values (p_season, p_week, p_player)
    returning * into r;
  exception when unique_violation then
    raise exception 'You''re already signed up for this week.';
  end;
  return r;
end $$;

-- Withdraw yourself. Only before closes_at; afterwards only a commissioner can remove you.
create or replace function public.league_withdraw(p_season bigint, p_week int, p_player bigint)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare w public.league_weeks;
begin
  perform public._league_assert_roster(p_season, p_player);
  w := public._league_week(p_season, p_week);
  if now() >= w.closes_at then
    raise exception 'Sign-ups have closed — ask a commissioner to take you off the list.';
  end if;
  update public.league_signups set withdrawn_at = now()
  where season_id = p_season and week_no = p_week and player_id = p_player and withdrawn_at is null;
  if not found then raise exception 'You''re not signed up for this week.'; end if;
end $$;

-- Report or edit a court's score. Open to any roster player (as Kenny ran it);
-- the first save stamps reported_by/at and snapshots the lineup, every later
-- save stamps last_edited_by/at and keeps the original snapshot.
create or replace function public.league_report_score(
  p_season bigint, p_week int, p_court int, p_reporter bigint,
  p_s1a int, p_s1b int,
  p_s2a int default null, p_s2b int default null,
  p_s3a int default null, p_s3b int default null,
  p_third_format text default null)
returns public.league_matches
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare
  w public.league_weeks; tz text; ta bigint[]; tb bigint[]; m public.league_matches;
begin
  perform public._league_assert_roster(p_season, p_reporter);
  w := public._league_week(p_season, p_week);
  select s.tz into tz from public.league_seasons s where s.id = p_season;
  if p_court is null or p_court < 1 or p_court > w.courts then
    raise exception 'That court isn''t in use this week.';
  end if;
  if (now() at time zone tz)::date < w.play_date then
    raise exception 'Scores can be reported on or after match night.';
  end if;

  if p_s1a is null or p_s1b is null then
    raise exception 'Enter both teams'' games for set 1.';
  end if;
  if (p_s2a is null) <> (p_s2b is null) then
    raise exception 'Enter both teams'' games for set 2, or leave it blank.';
  end if;
  if (p_s3a is null) <> (p_s3b is null) then
    raise exception 'Enter both teams'' scores for the third set, or leave it blank.';
  end if;
  if least(p_s1a, p_s1b, coalesce(p_s2a, 0), coalesce(p_s2b, 0),
           coalesce(p_s3a, 0), coalesce(p_s3b, 0)) < 0 then
    raise exception 'Scores can''t be negative.';
  end if;
  if p_s3a is not null then
    if p_s2a is null or sign(p_s1a - p_s1b) * sign(p_s2a - p_s2b) <> -1 then
      raise exception 'A third set only applies when the first two sets are split.';
    end if;
    if p_third_format is null or p_third_format not in ('mtb','set') then
      raise exception 'Say whether the third was a match tiebreak or a full set.';
    end if;
    if p_third_format = 'mtb' and p_s3a = p_s3b then
      raise exception 'A match tiebreak can''t end tied.';
    end if;
  else
    p_third_format := null;
  end if;

  select array_agg(player_id order by slot) filter (where team = 'a'),
         array_agg(player_id order by slot) filter (where team = 'b')
    into ta, tb
  from public.league_lineups
  where season_id = p_season and week_no = p_week and court = p_court;
  if coalesce(array_length(ta, 1), 0) <> 2 or coalesce(array_length(tb, 1), 0) <> 2 then
    raise exception 'The lineup for this court isn''t set yet.';
  end if;

  insert into public.league_matches as lm
    (season_id, week_no, court, s1a, s1b, s2a, s2b, s3a, s3b, third_format,
     team_a, team_b, reported_by, reported_at)
  values
    (p_season, p_week, p_court, p_s1a, p_s1b, p_s2a, p_s2b, p_s3a, p_s3b, p_third_format,
     ta, tb, p_reporter, now())
  on conflict (season_id, week_no, court) do update set
    s1a = excluded.s1a, s1b = excluded.s1b,
    s2a = excluded.s2a, s2b = excluded.s2b,
    s3a = excluded.s3a, s3b = excluded.s3b,
    third_format   = excluded.third_format,
    last_edited_by = excluded.reported_by,
    last_edited_at = now()
  returning * into m;
  return m;
end $$;

-- ── Commissioner actions (passcode + is_commissioner) ──────────────────────

create or replace function public.league_admin_verify(p_season bigint, p_actor bigint, p_passcode text)
returns boolean
language plpgsql stable security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  return true;
end $$;

-- Add a player on someone's behalf. Ignores the window (a commissioner can add late).
create or replace function public.league_admin_add_signup(
  p_season bigint, p_actor bigint, p_passcode text, p_week int, p_player bigint)
returns public.league_signups
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare w public.league_weeks; r public.league_signups;
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  perform public._league_assert_roster(p_season, p_player);
  w := public._league_week(p_season, p_week);
  if w.anchor_id = p_player then
    raise exception 'That player is this week''s must-attend player and is already #1.';
  end if;
  begin
    insert into public.league_signups (season_id, week_no, player_id, added_by)
    values (p_season, p_week, p_player, p_actor)
    returning * into r;
  exception when unique_violation then
    raise exception 'That player is already signed up for this week.';
  end;
  return r;
end $$;

-- Remove a player at any time (including after close).
create or replace function public.league_admin_remove_signup(
  p_season bigint, p_actor bigint, p_passcode text, p_week int, p_player bigint)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  update public.league_signups set withdrawn_at = now()
  where season_id = p_season and week_no = p_week and player_id = p_player and withdrawn_at is null;
  if not found then raise exception 'That player isn''t signed up for this week.'; end if;
end $$;

-- 2 ↔ 3 courts. The playing list is computed live, so alternates move up on
-- their own. Dropping a court removes that court's lineup rows; it's blocked
-- while that court has a reported score.
create or replace function public.league_admin_set_courts(
  p_season bigint, p_actor bigint, p_passcode text, p_week int, p_courts int)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  perform public._league_week(p_season, p_week);
  if p_courts is null or p_courts not in (2, 3) then
    raise exception 'A week uses 2 or 3 courts.';
  end if;
  if exists (select 1 from public.league_matches
             where season_id = p_season and week_no = p_week and court > p_courts) then
    raise exception 'Court % already has a reported score. Clear it first.', p_courts + 1;
  end if;
  delete from public.league_lineups
  where season_id = p_season and week_no = p_week and court > p_courts;
  update public.league_weeks set courts = p_courts
  where season_id = p_season and week_no = p_week;
end $$;

-- Save a full lineup: p_lineup = [{court, team, slot, player_id}, …].
create or replace function public.league_admin_save_lineup(
  p_season bigint, p_actor bigint, p_passcode text, p_week int, p_lineup jsonb)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare
  w public.league_weeks;
  n int; n_pos int; n_players int; n_null int; n_off_roster int; in_range boolean;
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  w := public._league_week(p_season, p_week);
  if p_lineup is null or jsonb_typeof(p_lineup) <> 'array' then
    raise exception 'The lineup must be a list of slots.';
  end if;

  create temp table _lu on commit drop as
    select (e->>'court')::int as court, (e->>'team')::char(1) as team,
           (e->>'slot')::int as slot, (e->>'player_id')::bigint as player_id
    from jsonb_array_elements(p_lineup) e;

  select count(*),
         count(distinct (court, team, slot)),
         count(distinct player_id),
         count(*) filter (where player_id is null),
         coalesce(bool_and(court between 1 and w.courts and team in ('a','b') and slot in (1,2)), true)
    into n, n_pos, n_players, n_null, in_range
  from _lu;

  if n_null > 0 or n <> w.courts * 4 or n_pos <> n or not in_range then
    raise exception 'Fill every slot on all % courts.', w.courts;
  end if;
  if n_players <> n then
    raise exception 'A player is in the lineup more than once.';
  end if;
  select count(*) into n_off_roster from _lu l
  where not exists (select 1 from public.league_roster r
                    where r.season_id = p_season and r.player_id = l.player_id);
  if n_off_roster > 0 then
    raise exception 'Every player in the lineup must be on the league roster.';
  end if;
  if w.anchor_id is not null and not exists (select 1 from _lu where player_id = w.anchor_id) then
    raise exception 'This week''s must-attend player has to be in the lineup.';
  end if;

  delete from public.league_lineups where season_id = p_season and week_no = p_week;
  insert into public.league_lineups (season_id, week_no, court, team, slot, player_id)
  select p_season, p_week, court, team, slot, player_id from _lu;
  drop table _lu;
end $$;

create or replace function public.league_admin_clear_score(
  p_season bigint, p_actor bigint, p_passcode text, p_week int, p_court int)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  delete from public.league_matches
  where season_id = p_season and week_no = p_week and court = p_court;
  if not found then raise exception 'There''s no score on that court.'; end if;
end $$;

create or replace function public.league_admin_update_season(
  p_season bigint, p_actor bigint, p_passcode text,
  p_name text, p_match_time text, p_points_total numeric, p_level_step numeric, p_min_matches int)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  if coalesce(trim(p_name), '') = '' or coalesce(trim(p_match_time), '') = '' then
    raise exception 'Name and match time can''t be blank.';
  end if;
  if p_points_total is null or p_points_total <= 0 then raise exception 'Points per match must be positive.'; end if;
  if p_level_step is null or p_level_step < 0 then raise exception 'Level step can''t be negative.'; end if;
  if p_min_matches is null or p_min_matches < 1 then raise exception 'Minimum matches must be at least 1.'; end if;
  update public.league_seasons set
    name = trim(p_name), match_time = trim(p_match_time),
    points_total = p_points_total, level_step = p_level_step, min_matches = p_min_matches
  where id = p_season;
end $$;

-- Edit one week. Open/close times are wall-clock times in the season's time
-- zone (the browser sends "2027-03-09 09:00"); Postgres applies DST.
create or replace function public.league_admin_update_week(
  p_season bigint, p_actor bigint, p_passcode text, p_week int,
  p_play_date date, p_venue text, p_anchor bigint,
  p_opens_local timestamp, p_closes_local timestamp, p_counts boolean)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare tz text;
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  perform public._league_week(p_season, p_week);
  select s.tz into tz from public.league_seasons s where s.id = p_season;
  if p_play_date is null or coalesce(trim(p_venue), '') = '' then
    raise exception 'Date and venue are required.';
  end if;
  if p_opens_local is null or p_closes_local is null or p_closes_local <= p_opens_local then
    raise exception 'Sign-ups must close after they open.';
  end if;
  if p_anchor is not null then perform public._league_assert_roster(p_season, p_anchor); end if;
  update public.league_weeks set
    play_date = p_play_date, venue = trim(p_venue), anchor_id = p_anchor,
    opens_at  = p_opens_local  at time zone tz,
    closes_at = p_closes_local at time zone tz,
    counts    = coalesce(p_counts, counts)
  where season_id = p_season and week_no = p_week;
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'league_sign_up(bigint, int, bigint)',
    'league_withdraw(bigint, int, bigint)',
    'league_report_score(bigint, int, int, bigint, int, int, int, int, int, int, text)',
    'league_admin_verify(bigint, bigint, text)',
    'league_admin_add_signup(bigint, bigint, text, int, bigint)',
    'league_admin_remove_signup(bigint, bigint, text, int, bigint)',
    'league_admin_set_courts(bigint, bigint, text, int, int)',
    'league_admin_save_lineup(bigint, bigint, text, int, jsonb)',
    'league_admin_clear_score(bigint, bigint, text, int, int)',
    'league_admin_update_season(bigint, bigint, text, text, text, numeric, numeric, int)',
    'league_admin_update_week(bigint, bigint, text, int, date, text, bigint, timestamp, timestamp, boolean)'
  ] loop
    execute format('revoke execute on function public.%s from public', f);
    execute format('grant execute on function public.%s to anon, authenticated', f);
  end loop;
end $$;

-- =============================================================================
-- Seed: Winter 2027 Men's Doubles
-- =============================================================================

do $$
declare
  v_season  bigint;
  v_tz      text := 'America/New_York';
  v_irby    bigint;
  v_sean    bigint;
  v_kenny   bigint;
  v_missing text;
begin
  insert into public.league_seasons (name, match_time, points_total, level_step, min_matches, tz)
  values ('Winter 2027 Men''s Doubles', '8:30–10:30 pm', 30, 0.1, 3, v_tz)
  on conflict (name) do nothing;
  select id into v_season from public.league_seasons where name = 'Winter 2027 Men''s Doubles';

  -- Kenny's 17-player roster; rank = listing order.
  create temp table _wl_seed (name text, tier char(1), rank int, is_commissioner boolean) on commit drop;
  insert into _wl_seed values
    ('James Janis','A',1,false), ('Endel Liias','A',2,false), ('Mac McCullough','A',3,false),
    ('Jed Royal','A',4,false), ('Danny Crouch','B',5,false), ('Chris Donahoe','B',6,false),
    ('Michael Strickland','B',7,true), ('Kenny Swab','B',8,true), ('Dan Vogel','B',9,false),
    ('Tommy Downs','C',10,false), ('Matt Farrell','C',11,false), ('Michael C Harper','C',12,false),
    ('Chad Kuchem','C',13,false), ('Sean McIlroy','C',14,false), ('Carter Phillips','C',15,false),
    ('Irby Thompson','C',16,false), ('Brett Wierenga','C',17,false);

  -- Flag names that don't match exactly one player.
  select string_agg(s.name || ' (' || coalesce(c.n, 0) || ' matches)', ', ' order by s.rank)
    into v_missing
  from _wl_seed s
  left join (select lower(trim(name)) k, count(*) n from public.players group by 1) c
    on c.k = lower(s.name)
  where coalesce(c.n, 0) <> 1;
  if v_missing is not null then
    raise warning 'WINTER LEAGUE: roster names not matched to exactly one player — skipped: %', v_missing;
  end if;

  insert into public.league_roster (season_id, player_id, tier, tier_value, rank, area, is_commissioner)
  select v_season, p.id, s.tier,
         case s.tier when 'A' then 3 when 'B' then 2 else 1 end,
         s.rank, p.area, s.is_commissioner
  from _wl_seed s
  join public.players p on lower(trim(p.name)) = lower(s.name)
  where (select count(*) from public.players p2 where lower(trim(p2.name)) = lower(s.name)) = 1
  on conflict (season_id, player_id) do nothing;

  select r.player_id into v_irby  from public.league_roster r join public.players p on p.id = r.player_id
    where r.season_id = v_season and p.name = 'Irby Thompson';
  select r.player_id into v_sean  from public.league_roster r join public.players p on p.id = r.player_id
    where r.season_id = v_season and p.name = 'Sean McIlroy';
  select r.player_id into v_kenny from public.league_roster r join public.players p on p.id = r.player_id
    where r.season_id = v_season and p.name = 'Kenny Swab';

  -- Week 0: Dec 22, 2026 bonus night. Opens immediately.
  insert into public.league_weeks
    (season_id, week_no, play_date, venue, anchor_id, courts, opens_at, closes_at, counts)
  values
    (v_season, 0, date '2026-12-22', 'Army Navy', v_sean, 2,
     now(), timestamp '2026-12-22 18:00' at time zone v_tz, false)
  on conflict (season_id, week_no) do update
    set anchor_id = coalesce(public.league_weeks.anchor_id, excluded.anchor_id);

  -- Weeks 1–12: Tuesdays Jan 12 – Mar 30, 2027. River Bend when the next
  -- Tuesday is in another month (the month's last Tuesday), else Army Navy.
  -- Default window: opens Wednesday 9:00am six days before, closes Tuesday
  -- 6:00pm (wall clock, America/New_York; DST handled by Postgres).
  -- Week 1: one-off early open (Dec 18, 10:30am) and 3 courts, from the live config.
  insert into public.league_weeks
    (season_id, week_no, play_date, venue, anchor_id, courts, opens_at, closes_at, counts)
  select v_season, w.n, w.d,
         case when rb then 'River Bend' else 'Army Navy' end,
         case when rb then v_irby else v_sean end,
         case when w.n = 1 then 3 else 2 end,
         case when w.n = 1 then timestamp '2026-12-18 10:30' at time zone v_tz
              else ((w.d - 6) + time '09:00') at time zone v_tz end,
         (w.d + time '18:00') at time zone v_tz,
         true
  from (
    select n, (date '2027-01-12' + (n - 1) * 7) as d,
           extract(month from date '2027-01-12' + (n - 1) * 7 + 7)
             <> extract(month from date '2027-01-12' + (n - 1) * 7) as rb
    from generate_series(1, 12) n
  ) w
  on conflict (season_id, week_no) do update
    set anchor_id = coalesce(public.league_weeks.anchor_id, excluded.anchor_id);

  -- Kenny's two real sign-ups, exact original timestamps.
  if v_kenny is not null then
    insert into public.league_signups (season_id, week_no, player_id, signed_at)
    select v_season, x.wk, v_kenny, x.ts
    from (values
      (0, timestamp '2026-12-18 11:18:27.538' at time zone v_tz),
      (1, timestamp '2026-12-18 10:33:22.539' at time zone v_tz)
    ) x(wk, ts)
    where not exists (select 1 from public.league_signups s
                      where s.season_id = v_season and s.week_no = x.wk and s.player_id = v_kenny);
  end if;

  raise notice 'WINTER LEAGUE: season id %, roster %, weeks %, sign-ups %',
    v_season,
    (select count(*) from public.league_roster  where season_id = v_season),
    (select count(*) from public.league_weeks   where season_id = v_season),
    (select count(*) from public.league_signups where season_id = v_season);
  raise notice 'WINTER LEAGUE: week 1 is set to 3 courts — carried over from live config, confirm with Kenny this was intentional and not a test.';
  if v_sean is null then
    raise warning 'WINTER LEAGUE: Sean McIlroy is not on the roster, so Army Navy weeks have no must-attend player. Add him to players, then run this file again.';
  end if;
end $$;
