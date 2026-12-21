/* =============================================================================
   WINTER LEAGUE CORE — Winter 2027 Men's Doubles (winter-league.html)
   -----------------------------------------------------------------------------
   Pure functions: no DOM, no Supabase. The live playing list, standings, par
   (for the commissioner lineup editor), and the ratings-calibration report.

   Match points are NOT computed here: they come from league_matches_public,
   where Postgres scores each match from its frozen par snapshot (see
   league_match_points in supabase/winter_league.sql). That keeps one copy of
   the formula, and keeps par out of anything a player's browser receives.

   Nothing here touches the ladder's ratings or points.
   Loaded as a plain <script> in the browser (window.WinterLeague) and as a
   CommonJS module by the Node tests.
   ========================================================================== */

(function (root) {
  'use strict';

  const TIER_VALUE = { A: 3, B: 2, C: 1 };   // display labels only

  function round1(x) {
    return Math.round((Number(x) + Number.EPSILON) * 10) / 10;
  }

  // ── Dates (America/New_York) ───────────────────────────────────────────────

  // 'YYYY-MM-DD' for an instant in the given zone.
  function zonedDate(instant, tz) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(instant);
    const get = (t) => parts.find((p) => p.type === t).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  }

  // 'YYYY-MM-DDTHH:MM' wall-clock time in the zone (for datetime-local inputs).
  function zonedLocalInput(instant, tz) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(instant);
    const get = (t) => parts.find((p) => p.type === t).value;
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
  }

  // A week is a River Bend week if the following Tuesday is in another month.
  function isLastTuesdayOfMonth(isoDate) {
    const d = new Date(isoDate + 'T12:00:00Z');
    const next = new Date(d.getTime() + 7 * 86400000);
    return next.getUTCMonth() !== d.getUTCMonth();
  }

  function weekStatus(week, now) {
    const t = now.getTime();
    if (t < new Date(week.opens_at).getTime()) return 'upcoming';
    if (t < new Date(week.closes_at).getTime()) return 'open';
    return 'closed';
  }

  // ── Playing list ───────────────────────────────────────────────────────────
  // Must-attend player first (no sign-up needed), then active sign-ups by
  // signed_at, filling courts × 4 spots; the rest are alternates. Computed
  // live — never stored — so withdrawals and court changes reflow it.
  // (Same rule as the league_signup_positions view used by the .ics function.)
  function playingList(week, signups) {
    const capacity = week.courts * 4;
    const active = signups
      .filter((s) => s.season_id === week.season_id && s.week_no === week.week_no && !s.withdrawn_at)
      .filter((s) => s.player_id !== week.anchor_id)
      .slice()
      .sort((a, b) => new Date(a.signed_at) - new Date(b.signed_at) || a.id - b.id);

    const entries = [];
    if (week.anchor_id != null) entries.push({ player_id: week.anchor_id, anchor: true });
    active.forEach((s) => entries.push({
      player_id: s.player_id, signed_at: s.signed_at, added_by: s.added_by, signup_id: s.id
    }));

    const playing = entries.slice(0, capacity);
    const alternates = entries.slice(capacity);
    const openSpots = capacity - (week.anchor_id != null ? 1 : 0);
    return {
      capacity,
      openSpots,                                   // spots that sign-ups fill
      signedUp: active.length,
      playing,
      alternates,
      positionOf(pid) {
        const i = entries.findIndex((e) => e.player_id === pid);
        if (i < 0) return null;
        return i < capacity
          ? { status: 'playing', n: i + 1, anchor: !!entries[i].anchor }
          : { status: 'alternate', n: i - capacity + 1, anchor: false };
      }
    };
  }

  // ── Par (commissioner views) ───────────────────────────────────────────────

  // Expected share of games for team A: logistic in the team-rating gap.
  // Same formula and 4-decimal rounding the database freezes at lineup save.
  function par(ratingA, ratingB, k) {
    const p = 1 / (1 + Math.exp(-Number(k) * (Number(ratingA) - Number(ratingB))));
    return Math.round(p * 1e4) / 1e4;
  }

  function teamRating(team, ratingOf) {
    const r = team.map(ratingOf);
    if (r.some((x) => x == null || !Number.isFinite(Number(x)))) return null;
    return r.reduce((s, x) => s + Number(x), 0) / r.length;
  }

  function present(a, b) { return a != null && b != null; }

  function scoreText(m) {
    const parts = [];
    if (present(m.s1a, m.s1b)) parts.push(`${m.s1a}-${m.s1b}`);
    if (present(m.s2a, m.s2b)) parts.push(`${m.s2a}-${m.s2b}`);
    if (present(m.s3a, m.s3b)) parts.push(m.third_format === 'mtb' ? `[${m.s3a}-${m.s3b}]` : `${m.s3a}-${m.s3b}`);
    return parts.join(', ');
  }

  // ── Standings ──────────────────────────────────────────────────────────────
  // Matches are league_matches_public rows: games_a/games_b (sets 1–2 only),
  // winner ('a' | 'b' | null), pts_a/pts_b.

  function playerTotals(ctx, opts = {}) {
    const { roster, weeks, matches } = ctx;
    const countsByWeek = new Map(weeks.map((w) => [w.week_no, w.counts]));
    const stats = new Map();
    const blank = () => ({ mp: 0, w: 0, l: 0, undecided: 0, gw: 0, gl: 0, points: 0 });
    roster.forEach((_, pid) => stats.set(pid, blank()));

    matches.forEach((m) => {
      if (!opts.includeBonus && !countsByWeek.get(m.week_no)) return;
      if (m.pts_a == null) return;
      const sides = [
        { team: m.team_a, gw: m.games_a, gl: m.games_b, pts: Number(m.pts_a), side: 'a' },
        { team: m.team_b, gw: m.games_b, gl: m.games_a, pts: Number(m.pts_b), side: 'b' }
      ];
      sides.forEach((s) => s.team.forEach((pid) => {
        if (!stats.has(pid)) stats.set(pid, blank());
        const t = stats.get(pid);
        t.mp++;
        if (m.winner == null) t.undecided++; else if (m.winner === s.side) t.w++; else t.l++;
        t.gw += s.gw; t.gl += s.gl;
        t.points += s.pts;
      }));
    });

    stats.forEach((s) => {
      s.points = round1(s.points);
      s.avg = s.mp ? s.points / s.mp : 0;
      s.gameShare = s.gw + s.gl ? s.gw / (s.gw + s.gl) : 0;
    });
    return stats;
  }

  const EPS = 1e-9;
  function desc(a, b) { return Math.abs(a - b) < EPS ? 0 : b - a; }

  // Avg points/match → total points → wins → share of games won (sets 1–2) →
  // matches played → roster rank.
  function compareStandings(a, b) {
    return desc(a.avg, b.avg)
      || desc(a.points, b.points)
      || desc(a.w, b.w)
      || desc(a.gameShare, b.gameShare)
      || desc(a.mp, b.mp)
      || ((a.rank ?? 1e9) - (b.rank ?? 1e9))
      || String(a.name).localeCompare(String(b.name));
  }

  function standings(ctx) {
    const min = Number(ctx.settings.min_matches ?? 3);
    const totals = playerTotals(ctx);
    const rows = [];
    totals.forEach((s, pid) => {
      const r = ctx.roster.get(pid);
      if (!r) return;
      rows.push({ player_id: pid, name: ctx.nameOf(pid), tier: r.tier, rank: r.rank, ...s });
    });
    const ranked = rows.filter((r) => r.mp >= min).sort(compareStandings);
    const unranked = rows.filter((r) => r.mp < min)
      .sort((a, b) => b.mp - a.mp || (a.rank ?? 1e9) - (b.rank ?? 1e9));
    return { ranked, unranked };
  }

  // ── Ratings-calibration report (commissioners; read-only) ────────────────
  // priv = league_admin_private(): { ratings: {pid: rating}, matches: [snapshots] }.

  function calibration(ctx, priv, opts = {}) {
    const countsByWeek = new Map(ctx.weeks.map((w) => [w.week_no, w.counts]));
    const snap = new Map((priv?.matches || []).map((m) => [`${m.week_no}-${m.court}`, m]));
    const totals = playerTotals(ctx, opts);
    const acc = new Map();
    ctx.matches.forEach((m) => {
      if (!opts.includeBonus && !countsByWeek.get(m.week_no)) return;
      if (m.pts_a == null) return;
      const s = snap.get(`${m.week_no}-${m.court}`);
      if (!s || s.par_a == null) return;
      const ga = m.games_a, gb = m.games_b;
      const shareA = ga + gb ? ga / (ga + gb) : Number(s.par_a);
      [
        { team: m.team_a, own: s.rating_a, opp: s.rating_b, par: Number(s.par_a), share: shareA },
        { team: m.team_b, own: s.rating_b, opp: s.rating_a, par: Number(s.par_b), share: 1 - shareA }
      ].forEach((side) => side.team.forEach((pid) => {
        const a = acc.get(pid) || { n: 0, own: 0, opp: 0, par: 0, vsPar: 0 };
        a.n++; a.own += Number(side.own); a.opp += Number(side.opp);
        a.par += side.par; a.vsPar += side.share - side.par;
        acc.set(pid, a);
      }));
    });

    const rows = [];
    totals.forEach((t, pid) => {
      const r = ctx.roster.get(pid);
      if (!r) return;
      const a = acc.get(pid);
      const rating = priv?.ratings?.[String(pid)];
      rows.push({
        player_id: pid, name: ctx.nameOf(pid), tier: r.tier,
        rating: rating == null ? null : Number(rating),
        mp: t.mp, w: t.w, l: t.l, undecided: t.undecided, gw: t.gw, gl: t.gl,
        game_share: t.gw + t.gl ? t.gw / (t.gw + t.gl) : null,
        total_points: t.points,
        avg_points: t.mp ? t.avg : null,
        avg_team_rating: a ? a.own / a.n : null,
        avg_opp_rating: a ? a.opp / a.n : null,
        avg_par: a ? a.par / a.n : null,
        share_vs_par: a ? a.vsPar / a.n : null
      });
    });
    return rows.sort((x, y) => (y.rating ?? -1) - (x.rating ?? -1) || String(x.name).localeCompare(String(y.name)));
  }

  function toCsv(rows) {
    const cols = [
      ['player_id', 'player_id'], ['name', 'name'], ['tier', 'tier'], ['league_rating', 'rating'],
      ['matches_played', 'mp'], ['wins', 'w'], ['losses', 'l'], ['no_decision', 'undecided'],
      ['games_won_sets_1_2', 'gw'], ['games_lost_sets_1_2', 'gl'], ['game_share', 'game_share'],
      ['total_points', 'total_points'], ['avg_points_per_match', 'avg_points'],
      ['avg_own_team_rating', 'avg_team_rating'], ['avg_opponent_team_rating', 'avg_opp_rating'],
      ['avg_par', 'avg_par'], ['avg_share_minus_par', 'share_vs_par']
    ];
    const cell = (v) => {
      if (v == null) return '';
      if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 1e4) / 1e4);
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return [cols.map((c) => c[0]).join(',')]
      .concat(rows.map((r) => cols.map((c) => cell(r[c[1]])).join(',')))
      .join('\n') + '\n';
  }

  const api = {
    TIER_VALUE, round1, zonedDate, zonedLocalInput, isLastTuesdayOfMonth, weekStatus,
    playingList, par, teamRating, scoreText,
    playerTotals, compareStandings, standings, calibration, toCsv
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WinterLeague = api;
})(typeof window !== 'undefined' ? window : globalThis);
