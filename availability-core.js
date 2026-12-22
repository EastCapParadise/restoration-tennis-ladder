/* Find a Match — pure date/time logic (no DOM, no network).
   Dates are "YYYY-MM-DD" strings, times are minutes after midnight,
   days of the week are 1 (Monday) to 7 (Sunday), matching the database. */
(function (root) {
  const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const DAYS_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const FIRST_MIN = 6 * 60;
  const LAST_MIN = 23 * 60;

  // The board's rows. A player shows in every block their time touches.
  const BLOCKS = [
    { name: "Early", label: "6–9 am", start: 6 * 60, end: 9 * 60 },
    { name: "Morning", label: "9 am–12", start: 9 * 60, end: 12 * 60 },
    { name: "Midday", label: "12–3 pm", start: 12 * 60, end: 15 * 60 },
    { name: "Afternoon", label: "3–6 pm", start: 15 * 60, end: 18 * 60 },
    { name: "Evening", label: "6–11 pm", start: 18 * 60, end: LAST_MIN }
  ];

  function toMinutes(time) {
    const [h, m] = String(time).split(":").map(Number);
    return h * 60 + m;
  }

  function formatTime(min, withSuffix = true) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    const clock = `${h % 12 || 12}${m ? ":" + String(m).padStart(2, "0") : ""}`;
    return withSuffix ? `${clock} ${h < 12 ? "am" : "pm"}` : clock;
  }

  function formatRange(start, end) {
    const sameHalf = (start < 720) === (end < 720);
    return `${formatTime(start, !sameHalf)}–${formatTime(end)}`;
  }

  function addDays(date, n) {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  function dayOfWeek(date) {
    return new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
  }

  function mondayOf(date) {
    return addDays(date, 1 - dayOfWeek(date));
  }

  // Today on the ladder's clock, whatever timezone the device is in.
  function todayEastern(now = new Date()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(now).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  }

  function merge(ranges) {
    const out = [];
    [...ranges].sort((a, b) => a.start - b.start).forEach((r) => {
      const last = out[out.length - 1];
      if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
      else out.push({ ...r });
    });
    return out;
  }

  function subtract(ranges, cut) {
    return ranges.flatMap((r) => [
      { start: r.start, end: Math.min(r.end, cut.start) },
      { start: Math.max(r.start, cut.end), end: r.end }
    ]).filter((r) => r.end > r.start);
  }

  // One player's free time on one date: usual weekly time, minus "off"
  // changes, plus "extra" time. Extra time always counts, so someone can take
  // the day off and still offer one different slot.
  function freeTime(weekly, exceptions, date) {
    const dow = dayOfWeek(date);
    const range = (r) => ({ start: toMinutes(r.start_time), end: toMinutes(r.end_time) });
    let free = weekly.filter((w) => w.day_of_week === dow).map(range);
    const today = exceptions.filter((e) => e.on_date === date);
    today.filter((e) => e.kind === "off").forEach((e) => {
      free = subtract(free, e.start_time ? range(e) : { start: 0, end: 1440 });
    });
    return merge(free.concat(today.filter((e) => e.kind === "extra").map(range)));
  }

  // { "YYYY-MM-DD": [[{ player, times }], …one list per block] } for 7 days.
  function buildWeek(players, weekly, exceptions, monday) {
    const group = (rows) => rows.reduce((map, r) => {
      const key = String(r.player_id);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(r);
      return map;
    }, new Map());
    const weeklyBy = group(weekly);
    const exceptionsBy = group(exceptions);
    const sorted = [...players].sort((a, b) => a.name.localeCompare(b.name));

    const week = {};
    for (let i = 0; i < 7; i++) {
      const date = addDays(monday, i);
      week[date] = BLOCKS.map(() => []);
      sorted.forEach((player) => {
        const key = String(player.id);
        const free = freeTime(weeklyBy.get(key) || [], exceptionsBy.get(key) || [], date);
        BLOCKS.forEach((block, b) => {
          const times = free.filter((r) => r.start < block.end && r.end > block.start);
          if (times.length) week[date][b].push({ player, times });
        });
      });
    }
    return week;
  }

  const api = {
    DAYS, DAYS_LONG, BLOCKS, FIRST_MIN, LAST_MIN, toMinutes, formatTime, formatRange,
    addDays, dayOfWeek, mondayOf, todayEastern, freeTime, buildWeek
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AvailabilityCore = api;
}(typeof window !== "undefined" ? window : globalThis));
