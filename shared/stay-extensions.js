'use strict';
/**
 * The admin's "Stay extensions" page: what one automatic one-night extension shows and which buttons it has.
 * The states come from whatsapp-functions/stayExtensionRunner.js (collection stay_extensions); reasons from stayExtension.js there.
 */

const REASONS = {
  no_form: 'The booking is not matched to a check-in form.', not_minihotel: 'The booking is not from MiniHotel.', airbnb: 'It is an Airbnb booking.',
  pinned_room: 'The room was pinned by hand.', several_rooms: 'The booking has more than one room.', checked_out: 'The guest pressed "Checked out".',
  owner_wrote: 'You wrote in the chat in the last 2 hours, or about the extension, price or dates.', booking_changed: 'The booking changed after the offer.', own_room_taken: 'The guest\'s own room has another booking or a block that night.',
  own_room_unknown: 'The guest\'s own room could not be checked.', too_late: 'It was already checkout time.', unassigned_booking: 'A booking of the same category has no room yet.',
  booking_not_found: 'The booking was not found in MiniHotel.', invoice_issued: 'An invoice was already issued.', agent_booking: 'The booking has a travel agent.',
  guest_details: 'The booking has extra guest details in MiniHotel.', room_not_available: 'MiniHotel says the room is not available.', guest_wrote: 'The guest wrote again.',
  switched_off: 'Automatic extension was switched off.', not_approved: 'It was not approved in time.', minihotel_down: 'MiniHotel could not be reached.',
  save_failed: 'MiniHotel did not accept the change.', not_sent: 'The bot\'s reply did not reach the guest.',
};
const tbilisiTime = ms => new Date(ms + 4 * 3600000).toISOString().slice(11, 16);
const ON_ITS_WAY = 'Received. This takes up to 2 minutes.';

/** { label, tone ('' | 'green' | 'amber' | 'red'), text, actions (of approve, decline, undo) } */
export function extensionView(x, now = Date.now()) {
  const view = (label, tone, text, actions = []) => ({ label, tone, text: x.ownerAction && actions.length ? ON_ITS_WAY : text, actions: x.ownerAction ? [] : actions });
  switch (x.status) {
    case 'offered': return view('Offered', '', 'Waiting for the guest\'s answer.');
    case 'agreed': return view('Guest agreed', 'amber', `The guest agreed. Next step at ${tbilisiTime(Math.max(x.dueMs || now, 0))}, unless you write in the chat.`);
    case 'waiting_approval': return view('Your tap needed', 'amber', 'The room is free in MiniHotel. Nothing is changed until you approve.', ['approve', 'decline']);
    case 'moving': return view('Changing', 'amber', 'The checkout is being changed in MiniHotel.');
    case 'moved': case 'verified': case 'confirming': return view('Checking', 'amber', 'The checkout was moved. The guest is told after the last checks.', x.status === 'confirming' ? [] : ['undo']);
    case 'confirmed': return view('Extended', 'green', `The guest was told. ${x.price} GEL cash to collect.`, ['undo']);
    case 'done': return view('Finished', '', `The stay ended. ${x.price} GEL cash.`);
    case 'undoing': return view('Undoing', 'amber', 'The old checkout is being put back.');
    case 'undone': return view('Undone', '', 'The old checkout is back.');
    case 'stopped': return view('Not extended', '', 'You chose not to extend it.');
    case 'owner': return view('Left to you', 'amber', `${REASONS[x.reason] || 'The bot did not extend it.'} Nothing was changed.`);
    case 'attention': return view('Needs you', 'red', String(x.reason || 'Check the booking in MiniHotel.'), x.movedAtMs ? ['undo'] : []);
    default: return view(String(x.status || 'Unknown'), '', '');
  }
}

/** One open cash record: { label, tone, text }. Statuses: whatsapp-functions/cashRecords.js. */
export function cashView(r, today) {
  const when = r.statusAtMs ? `, ${tbilisiTime(r.statusAtMs)}` : '';
  if (r.status === 'found') return { label: 'Found by cleaner', tone: 'green', text: `${r.statusBy || 'The cleaner'} found it${when}.` };
  if (r.status === 'not_found') return { label: 'Not found', tone: 'red', text: `${r.statusBy || 'The cleaner'} did not find it${when}.` };
  return r.checkout > today ? { label: 'Not due yet', tone: '', text: 'The guest leaves it on the checkout day.' } : { label: 'Open', tone: 'amber', text: 'It should be in the apartment.' };
}

/** An offer nobody answered is not worth showing after a day. */
export const isShown = (x, now = Date.now()) => x.status !== 'offered' || now - (x.offeredAtMs || 0) < 24 * 3600000;
