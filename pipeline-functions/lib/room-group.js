'use strict';
/** Which building group a room belongs to. Server copy of roomGroup() in shared/apt-arrival.js (a unit test compares). */
const KNOWN_ROOM_GROUP = {
  '0-1': 'ROOMS', '0-2': 'ROOMS', '0-3': 'ROOMS', '0-4': 'ROOMS', '0-5': 'ROOMS',
  '6-1': 'MAXELA', '6-2': 'MAXELA', '6-4': 'MAXELA',
  '6-3': 'BIG_APT',
  '7-1': 'MAXELA', '7-2': 'MAXELA', '7-3': 'MAXELA', '7-4': 'MAXELA',
  'tab-1': 'FREEDOM', 'tab-2': 'FREEDOM', 'tab-3': 'FREEDOM',
};

function roomGroup(code, site) {
  const c = String(code || '');
  if (/^orb-/i.test(c)) return 'ORBELIANI';
  if (KNOWN_ROOM_GROUP[c]) return KNOWN_ROOM_GROUP[c];
  if (/^xcv-/i.test(c) || site === 'xcv') return 'XCV';
  if (/^vgl-/i.test(c) || site === 'vgl') return 'VGL';
  return 'ROOMS';
}

module.exports = { roomGroup };
