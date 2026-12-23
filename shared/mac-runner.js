/**
 * What the admin's MiniHotel card says. The MacBook helper writes mac_runner/status; the page writes
 * mac_runner/control (the run button and the auto switch). Only the owner's account can read or write either.
 */
const OFFLINE_AFTER_MS = 2 * 60000;       // the helper reports every 30 seconds
const PRESS_KEPT_MS = 30 * 60000;         // the helper drops an older press
const WORDS = { 'same guest': 'same guest staying on', 'cleaning list': 'on the cleaning list', urgency: 'how urgent it is' };

const ms = (t) => (!t ? 0 : typeof t.toMillis === 'function' ? t.toMillis() : new Date(t).getTime() || 0);
const at = (t, opts) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tbilisi', ...opts }).format(t);
const day = (t) => at(t, { day: 'numeric', month: 'short' });
const when = (t, now) => {
  const time = at(t, { hour: '2-digit', minute: '2-digit' });
  return day(t) === day(now) ? time : `${day(t)}, ${time}`;
};
const difference = (text) => {
  const m = /^(\d{4}-\d{2}-\d{2}) (\S+) (.+)$/.exec(text);
  return m ? `${day(new Date(`${m[1]}T12:00:00+04:00`))}, room ${m[2]}: ${WORDS[m[3]] || m[3]}` : text;
};

function signInLine(s, online) {
  if (!online) return { text: 'Sign-in unknown while the Mac is offline', tone: '', help: '' };
  const signed = s.addonSeen === false ? 'nochrome' : s.signedIn;
  if (signed === 'yes') return { text: 'Signed in to MiniHotel', tone: 'green', help: '' };
  if (signed === 'needs') {
    return { text: s.needsReason === 'human check' ? 'Needs sign-in: MiniHotel shows the human check' : 'Needs sign-in', tone: 'red',
      help: 'Open MiniHotel in Chrome on your Mac and sign in. It carries on by itself.' };
  }
  if (signed === 'notab') return { text: 'MiniHotel is not open in Chrome', tone: 'amber', help: 'Open MiniHotel in Chrome on your Mac and sign in.' };
  if (signed === 'nochrome') return { text: 'Chrome is not answering', tone: 'amber', help: 'Open Chrome on your Mac. The MiniHotel add-on must be on.' };
  if (signed === 'unreachable') return { text: 'MiniHotel could not be reached', tone: 'amber', help: 'It tries again by itself.' };
  return { text: 'Checking the sign-in', tone: '', help: '' };
}

function noteLine(s, control, online, now) {
  const pressed = ms(control.runRequestedAt);
  const waiting = pressed > ms(s.handledRequestAt);
  if (online && s.running) return waiting ? 'Running now. Your next run waits for this one to finish.' : 'Running now.';
  if (!waiting) return '';
  if (online) return 'Starting.';
  return now.getTime() - pressed <= PRESS_KEPT_MS
    ? `Waiting for the Mac. It runs only if the Mac is back by ${when(new Date(pressed + PRESS_KEPT_MS), now)}.`
    : `Your press at ${when(new Date(pressed), now)} was not run: the Mac was offline.`;
}

export function macView(status, control, now = new Date()) {
  const s = status || {};
  const c = control || {};
  const beat = ms(s.heartbeatAt);
  const online = beat > 0 && now.getTime() - beat <= OFFLINE_AFTER_MS;
  const since = beat ? ` since ${when(new Date(beat), now)}` : '';
  const runs = [['lastRun', 'Last run from your button'], ['lastAuto', 'Last automatic check'], ['lastPrices', 'Last price run']]
    .filter(([key]) => s[key] && ms(s[key].at))
    .sort(([a], [b]) => ms(s[b].at) - ms(s[a].at))
    .map(([key, title]) => ({ title, when: when(new Date(ms(s[key].at)), now), tone: s[key].ok ? 'green' : 'amber',
      text: String(s[key].summary || ''), differences: (s[key].differences || []).map(difference) }));
  return {
    mac: online ? { online, text: 'Mac online', tone: 'green' }
      : { online, text: `Mac offline${since} - bookings not syncing`, tone: 'red' },
    signIn: signInLine(s, online),
    note: noteLine(s, c, online, now),
    auto: c.auto === true,
    runs,
  };
}
