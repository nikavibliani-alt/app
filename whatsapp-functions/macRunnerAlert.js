'use strict';
// The MacBook helper writes mac_runner/alert once when MiniHotel signs it out or shows the human check.
// Nothing else alerts: a Mac that is simply off only shows on the admin page.
const BODY = {
  'signed out': 'You are signed out. Open MiniHotel in Chrome on your Mac and sign in.',
  'human check': 'MiniHotel shows the human check. Open MiniHotel in Chrome on your Mac and sign in.',
};

const time = (a) => (a && a.at && a.at.toMillis ? a.at.toMillis() : null);

function signInAlert(before, after) {
  if (!after || !BODY[after.reason] || (before && time(before) === time(after))) return null;
  return { title: 'MiniHotel needs you to sign in', body: BODY[after.reason], url: '/checkin-admin?tab=minihotel', tag: 'mac-runner-signin' };
}

module.exports = { signInAlert };
