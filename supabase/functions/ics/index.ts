// =============================================================================
// ics — Supabase Edge Function: a Winter League week as an .ics calendar file
// -----------------------------------------------------------------------------
//   GET /functions/v1/ics?player=36&week=1      one week
//   GET /functions/v1/ics?player=36&week=all    every week the player is on the
//                                               list for whose sign-ups are still open
//   optional &season=<id> (defaults to the latest season)
//
// Served as text/calendar (not a browser blob) so iPhone Safari hands it
// straight to Calendar. Stable UID per player/week, so re-adding updates the
// event in Apple/Outlook instead of duplicating it.
//
// Reads only the public views (league_calendar_weeks, league_signup_positions)
// with the site's public key — it can't see ratings or par.
//
// Deploy with JWT verification OFF (calendar apps can't send a key):
//   npx supabase functions deploy ics --no-verify-jwt --project-ref jntspohwzkugcuisoofm
// =============================================================================

import { createClient } from 'npm:@supabase/supabase-js@2.104.1';
import './league-calendar.js';

// deno-lint-ignore no-explicit-any
const LC = (globalThis as any).LeagueCalendar;

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? 'https://jntspohwzkugcuisoofm.supabase.co';
// The site's public (publishable) key — already public in the site's JS.
const PUBLIC_KEY = 'sb_publishable_CgGyn2sReCxWz6Li9QnWnw_kC-8CgVO';

function text(status: number, body: string) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

Deno.serve(async (req) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return text(405, 'Method not allowed');
  const params = new URL(req.url).searchParams;
  const player = Number(params.get('player'));
  const weekParam = params.get('week') ?? '';
  const all = weekParam === 'all';
  const week = Number(weekParam);
  if (!Number.isInteger(player) || player <= 0) return text(400, 'Missing or invalid player.');
  if (!all && (weekParam === '' || !Number.isInteger(week) || week < 0)) return text(400, 'Missing or invalid week.');

  const db = createClient(SUPABASE_URL, PUBLIC_KEY, { auth: { persistSession: false } });

  let seasonId = Number(params.get('season')) || null;
  if (!seasonId) {
    const { data, error } = await db.from('league_seasons').select('id').order('id', { ascending: false }).limit(1);
    if (error || !data?.length) return text(404, 'No league season found.');
    seasonId = data[0].id;
  }

  let posQ = db.from('league_signup_positions')
    .select('week_no, player_id, status, alternate_no')
    .eq('season_id', seasonId).eq('player_id', player);
  if (!all) posQ = posQ.eq('week_no', week);
  const [{ data: positions, error: pErr }, { data: weeks, error: wErr }] = await Promise.all([
    posQ,
    db.from('league_calendar_weeks').select('*').eq('season_id', seasonId).order('week_no')
  ]);
  if (pErr || wErr) return text(500, 'Could not load the league schedule.');

  const now = new Date();
  const byWeek = new Map((weeks ?? []).map((w) => [w.week_no, w]));
  const events = (positions ?? [])
    .map((p) => ({ p, w: byWeek.get(p.week_no) }))
    .filter(({ w }) => w && (!all || new Date(w.closes_at) > now))
    .sort((a, b) => a.w.week_no - b.w.week_no)
    .map(({ p, w }) => LC.buildEvent(w, p));

  if (!events.length) {
    return text(404, all
      ? "You're not on the list for any upcoming week."
      : "You're not on the list for that week.");
  }

  const filename = all ? 'winter-league-my-weeks.ics' : `winter-league-${LC.weekName(week).toLowerCase().replace(/\s+/g, '-')}.ics`;
  return new Response(req.method === 'HEAD' ? null : LC.toIcs(events, now), {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'no-store'
    }
  });
});
