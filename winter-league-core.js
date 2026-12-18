/* =============================================================================
   WINTER LEAGUE CORE — Winter 2027 Men's Doubles (winter-league.html)
   -----------------------------------------------------------------------------
   Pure functions: no DOM, no Supabase. Scoring per Kenny's formulas, the live
   playing list, standings, and the ratings-calibration report. Nothing here
   touches the ladder's ratings or points.
   Loaded as a plain <script> in the browser (window.WinterLeague) and as a
   CommonJS module by the Node tests.
   ========================================================================== */

(function (root) {
  'use strict';

  const TIER_VALUE = { A: 3, B: 2, C: 1 };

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
          ? { status: 'playing', n: i + 1 }
          : { status: 'alternate', n: i - capacity + 1 };
      }
    };
  }

  // ── Scoring ────────────────────────────────────────────────────────────────

  function present(a, b) { return a != null && b != null; }

  // Per-set breakdown. Third slot: full set → its games count; match tiebreak
  // → exactly 1 game to the winner.
  function matchGames(m) {
    const sets = [];
    if (present(m.s1a, m.s1b)) sets.push({ a: m.s1a, b: m.s1b, ga: m.s1a, gb: m.s1b });
    if (present(m.s2a, m.s2b)) sets.push({ a: m.s2a, b: m.s2b, ga: m.s2a, gb: m.s2b });
    if (present(m.s3a, m.s3b)) {
      if (m.third_format === 'mtb') {
        sets.push({ a: m.s3a, b: m.s3b, ga: m.s3a > m.s3b ? 1 : 0, gb: m.s3b > m.s3a ? 1 : 0, mtb: true });
      } else {
        sets.push({ a: m.s3a, b: m.s3b, ga: m.s3a, gb: m.s3b });
      }
    }
    let gamesA = 0, gamesB = 0, setsA = 0, setsB = 0;
    sets.forEach((s) => {
      gamesA += s.ga; gamesB += s.gb;
      if (s.a > s.b) setsA++; else if (s.b > s.a) setsB++;
    });
    // W/L only when one team won more of the entered sets; otherwise blank.
    const winner = setsA > setsB ? 'a' : setsB > setsA ? 'b' : null;
    return { sets, gamesA, gamesB, setsA, setsB, winner };
  }

  function teamLevel(team, tierOf) {
    return team.reduce((sum, pid) => sum + (tierOf(pid) || 0), 0);
  }

  // Full result for one reported match. tierOf(pid) → 3/2/1.
  function scoreMatch(m, tierOf, settings) {
    const pointsTotal = Number(settings.points_total ?? 30);
    const step = Number(settings.level_step ?? 0.1);
    const g = matchGames(m);
    const levelA = teamLevel(m.team_a, tierOf);
    const levelB = teamLevel(m.team_b, tierOf);
    const gap = Math.abs(levelA - levelB);
    // The lower-level team's games are boosted; higher or equal count ×1.
    const multA = levelA < levelB ? 1 + step * gap : 1;
    const multB = levelB < levelA ? 1 + step * gap : 1;
    const weightedA = g.gamesA * multA;
    const weightedB = g.gamesB * multB;
    const totalW = weightedA + weightedB;
    const pointsA = totalW > 0 ? round1(pointsTotal * weightedA / totalW) : round1(pointsTotal / 2);
    const pointsB = round1(pointsTotal - pointsA);
    return { ...g, levelA, levelB, gap, multA, multB, weightedA, weightedB, pointsA, pointsB };
  }

  function scoreText(m) {
    const parts = [];
    if (present(m.s1a, m.s1b)) parts.push(`${m.s1a}-${m.s1b}`);
    if (present(m.s2a, m.s2b)) parts.push(`${m.s2a}-${m.s2b}`);
    if (present(m.s3a, m.s3b)) parts.push(m.third_format === 'mtb' ? `[${m.s3a}-${m.s3b}]` : `${m.s3a}-${m.s3b}`);
    return parts.join(', ');
  }

  // ── Standings ──────────────────────────────────────────────────────────────

  // Per-player totals over matches whose week counts (bonus week excluded
  // unless includeBonus). Returns Map pid → stats.
  function playerTotals(ctx, opts = {}) {
    const { roster, weeks, matches, settings } = ctx;
    const tierOf = (pid) => roster.get(pid)?.tier_value || 0;
    const countsByWeek = new Map(weeks.map((w) => [w.week_no, w.counts]));
    const stats = new Map();
    const blank = () => ({
      mp: 0, w: 0, l: 0, undecided: 0, gw: 0, gl: 0, points: 0,
      ownLevelSum: 0, oppLevelSum: 0
    });
    roster.forEach((_, pid) => stats.set(pid, blank()));

    matches.forEach((m) => {
      if (!opts.includeBonus && !countsByWeek.get(m.week_no)) return;
      if (!present(m.s1a, m.s1b)) return;
      const r = scoreMatch(m, tierOf, settings);
      const sides = [
        { team: m.team_a, gw: r.gamesA, gl: r.gamesB, pts: r.pointsA, own: r.levelA, opp: r.levelB, won: r.winner === 'a' },
        { team: m.team_b, gw: r.gamesB, gl: r.gamesA, pts: r.pointsB, own: r.levelB, opp: r.levelA, won: r.winner === 'b' }
      ];
      sides.forEach((side) => side.team.forEach((pid) => {
        if (!stats.has(pid)) stats.set(pid, blank());
        const s = stats.get(pid);
        s.mp++;
        if (r.winner == null) s.undecided++; else if (side.won) s.w++; else s.l++;
        s.gw += side.gw; s.gl += side.gl;
        s.points += side.pts;
        s.ownLevelSum += side.own; s.oppLevelSum += side.opp;
      }));
    });

    stats.forEach((s) => {
      s.points = round1(s.points);
      s.avg = s.mp ? s.points / s.mp : 0;
      s.gameShare = s.gw + s.gl ? s.gw / (s.gw + s.gl) : 0;
      s.avgOwnLevel = s.mp ? s.ownLevelSum / s.mp : null;
      s.avgOppLevel = s.mp ? s.oppLevelSum / s.mp : null;
    });
    return stats;
  }

  const EPS = 1e-9;
  function desc(a, b) { return Math.abs(a - b) < EPS ? 0 : b - a; }

  // Avg points/match → total points → wins → share of games won → matches
  // played → roster rank.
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

  // ── Ratings-calibration report (read-only; never written anywhere) ───────

  function calibration(ctx, opts = {}) {
    const totals = playerTotals(ctx, opts);
    const rows = [];
    totals.forEach((s, pid) => {
      const r = ctx.roster.get(pid);
      if (!r) return;
      rows.push({
        player_id: pid, name: ctx.nameOf(pid), tier: r.tier, tier_value: r.tier_value,
        mp: s.mp, w: s.w, l: s.l, undecided: s.undecided, gw: s.gw, gl: s.gl,
        game_share: s.gw + s.gl ? s.gw / (s.gw + s.gl) : null,
        total_points: s.points,
        avg_points: s.mp ? s.avg : null,
        avg_own_level: s.avgOwnLevel,
        avg_opp_level: s.avgOppLevel
      });
    });
    return rows.sort((a, b) => b.tier_value - a.tier_value || (b.avg_points ?? -1) - (a.avg_points ?? -1));
  }

  function toCsv(rows) {
    const cols = [
      ['player_id', 'player_id'], ['name', 'name'], ['tier', 'tier'],
      ['matches_played', 'mp'], ['wins', 'w'], ['losses', 'l'], ['no_decision', 'undecided'],
      ['games_won', 'gw'], ['games_lost', 'gl'], ['game_share', 'game_share'],
      ['total_points', 'total_points'], ['avg_points_per_match', 'avg_points'],
      ['avg_own_team_level', 'avg_own_level'], ['avg_opponent_team_level', 'avg_opp_level']
    ];
    const cell = (v) => {
      if (v == null) return '';
      if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(3);
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return [cols.map((c) => c[0]).join(',')]
      .concat(rows.map((r) => cols.map((c) => cell(r[c[1]])).join(',')))
      .join('\n') + '\n';
  }

  const api = {
    TIER_VALUE, round1, zonedDate, zonedLocalInput, isLastTuesdayOfMonth, weekStatus,
    playingList, matchGames, teamLevel, scoreMatch, scoreText,
    playerTotals, compareStandings, standings, calibration, toCsv
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WinterLeague = api;
})(typeof window !== 'undefined' ? window : globalThis);
