/* =============================================================================
   LEAGUE CALENDAR — event text, Google/Outlook links, and .ics files
   -----------------------------------------------------------------------------
   One copy, used by both:
     * winter-league.html (classic <script>, sets window.LeagueCalendar) for
       the Google / Outlook "add event" links, and
     * the `ics` Supabase Edge Function (imported as a module) for .ics files.

   Input times come from the league_calendar_weeks view, where Postgres has
   already turned the Eastern wall-clock match time into UTC (DST-correct).
   Everything here works in UTC ("…Z"); there is no hardcoded offset.

   Privacy: an event only ever describes the player it's for — week, venue,
   their own playing/alternate status. Never other players, ratings, or par.
   ========================================================================== */

(function (root) {
  'use strict';

  const SIGNUP_URL = 'https://restotennis.com/winter-league#signup';
  const UID_PREFIX = 'winter2027';
  const UID_DOMAIN = 'restotennis.com';

  function weekName(weekNo) {
    return Number(weekNo) === 0 ? 'Bonus Night' : `Week ${weekNo}`;
  }

  // "6:00 pm" in the season's zone.
  function clockTime(ts, tz) {
    return new Date(ts).toLocaleTimeString('en-US', {
      timeZone: tz || 'America/New_York', hour: 'numeric', minute: '2-digit'
    }).replace(/\s?([AP])M$/i, (_, m) => ` ${m.toLowerCase()}m`);
  }

  // week: a league_calendar_weeks row (season_name, tz, week_no, venue,
  //       location, starts_at, ends_at, closes_at).
  // entry: { player_id, status: 'playing' | 'alternate', alternate_no }
  function buildEvent(week, entry) {
    const alt = entry.status === 'alternate';
    const name = weekName(week.week_no);
    const close = clockTime(week.closes_at, week.tz);
    const title = `Tennis${alt ? ' (alternate)' : ''}: Winter League ${name} (${week.venue})`;
    const body = `${week.season_name}, ${name}. Courts and partners are posted after sign-ups close at ${close} on the day. ` +
      `Can't make it? Withdraw on the site before ${close} so an alternate can play: ${SIGNUP_URL}`;
    const description = alt
      ? `You're Alternate #${entry.alternate_no} for this week. You'll only play if someone withdraws. Check the site after ${close}.\n\n${body}`
      : body;
    return {
      uid: `${UID_PREFIX}-w${week.week_no}-${entry.player_id}@${UID_DOMAIN}`,
      title,
      description,
      location: week.location || week.venue,
      start: new Date(week.starts_at),
      end: new Date(week.ends_at),
      url: SIGNUP_URL,
      tentative: alt
    };
  }

  const pad = (n) => String(n).padStart(2, '0');
  // 20270113T013000Z
  function basicUtc(d) {
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T` +
      `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  }
  // 2027-01-13T01:30:00Z
  function isoUtc(d) {
    return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  function googleUrl(ev) {
    const q = new URLSearchParams({
      action: 'TEMPLATE',
      text: ev.title,
      dates: `${basicUtc(ev.start)}/${basicUtc(ev.end)}`,
      location: ev.location,
      details: ev.description
    });
    return `https://calendar.google.com/calendar/render?${q.toString()}`;
  }

  // host: 'live' (Outlook.com) or 'office' (work/school Microsoft 365).
  function outlookUrl(ev, host) {
    const base = host === 'office' ? 'https://outlook.office.com' : 'https://outlook.live.com';
    const q = new URLSearchParams({
      rru: 'addevent',
      subject: ev.title,
      startdt: isoUtc(ev.start),
      enddt: isoUtc(ev.end),
      location: ev.location,
      body: ev.description
    });
    return `${base}/calendar/0/action/compose?${q.toString()}`;
  }

  // ── .ics (RFC 5545) ──────────────────────────────────────────────────────

  function icsText(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  }

  // Fold to 75 octets per line (continuation lines start with a space),
  // never splitting a UTF-8 character.
  function fold(line) {
    const enc = new TextEncoder();
    if (enc.encode(line).length <= 75) return line;
    const out = [];
    let cur = '', curLen = 0, limit = 75;
    for (const ch of line) {
      const n = enc.encode(ch).length;
      if (curLen + n > limit) { out.push(cur); cur = ''; curLen = 0; limit = 74; }
      cur += ch; curLen += n;
    }
    out.push(cur);
    return out.join('\r\n ');
  }

  // SEQUENCE must grow each time a newer copy of the same UID is issued, so
  // re-adding updates the event in Apple/Outlook: minutes since 2026-01-01.
  function sequence(now) {
    return Math.max(0, Math.floor((now.getTime() - Date.UTC(2026, 0, 1)) / 60000));
  }

  function toIcs(events, now) {
    now = now || new Date();
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Restoration Tennis Ladder//Winter League//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH'
    ];
    events.forEach((ev) => {
      lines.push(
        'BEGIN:VEVENT',
        `UID:${ev.uid}`,
        `DTSTAMP:${basicUtc(now)}`,
        `SEQUENCE:${sequence(now)}`,
        `DTSTART:${basicUtc(ev.start)}`,
        `DTEND:${basicUtc(ev.end)}`,
        `SUMMARY:${icsText(ev.title)}`,
        `LOCATION:${icsText(ev.location)}`,
        `DESCRIPTION:${icsText(ev.description)}`,
        `URL:${ev.url}`,
        `STATUS:${ev.tentative ? 'TENTATIVE' : 'CONFIRMED'}`,
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${icsText(ev.title)}`,
        'TRIGGER:-PT2H',
        'END:VALARM',
        'END:VEVENT'
      );
    });
    lines.push('END:VCALENDAR');
    return lines.map(fold).join('\r\n') + '\r\n';
  }

  const api = { SIGNUP_URL, weekName, clockTime, buildEvent, googleUrl, outlookUrl, toIcs, basicUtc, isoUtc };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.LeagueCalendar = api;
})(typeof window !== 'undefined' ? window : globalThis);
