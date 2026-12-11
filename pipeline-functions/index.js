'use strict';
/**
 * pipeline-functions — Maxela backend pipeline codebase.
 *
 * Separate Firebase Functions codebase from `tuya-functions/` (reserved for Tuya
 * smart-lock integration — see tuya-functions/README.md). Deployed via
 * firebase.json's second `functions[]` entry, codebase id "pipeline".
 *
 * See README.md for the pipe map, testing instructions, and deploy commands.
 *
 * Phase 1 (live): elevatorCodeGuard, elevatorCodeSync.
 * Phase 2 (this branch): adminAction callable → RoomAssignment (move/swap/release).
 * Phase 3: guestRegister callable, GuestUnlock via AdminAction, sandbox wiring.
 */

const { initializeApp, getApps } = require('firebase-admin/app');
if (!getApps().length) initializeApp();

const { registerCloudFunction: registerElevatorCodeGuard } = require('./controllers/elevatorCodeGuard');
const { registerCloudFunctions: registerElevatorCodeSync } = require('./controllers/elevatorCodeSync');
const { registerCloudFunction: registerAdminAction } = require('./controllers/adminAction');
const { registerCloudFunction: registerGuestRegister } = require('./controllers/guestRegister');
const { registerCloudFunctions: registerPushNotifications } = require('./controllers/pushNotifications');
const { registerCloudFunctions: registerGuestApi } = require('./controllers/guestApi');

exports.elevatorCodeGuard = registerElevatorCodeGuard();

const { elevatorCodeSync, elevatorCodeSyncManual } = registerElevatorCodeSync();
exports.elevatorCodeSync = elevatorCodeSync;
exports.elevatorCodeSyncManual = elevatorCodeSyncManual;

exports.adminAction = registerAdminAction();
exports.guestRegister = registerGuestRegister();

const { guestFind, guestStay } = registerGuestApi();
exports.guestFind = guestFind;
exports.guestStay = guestStay;
const { registerCloudFunction: registerGuestData } = require('./controllers/guestData');
exports.guestData = registerGuestData();   // the guest page's only way to the database
const { registerCloudFunction: registerStaffData } = require('./controllers/staffData');
exports.staffData = registerStaffData();   // the cleaner page's only way to the database
const { registerCloudFunctions: registerPassport } = require('./controllers/passport');
Object.assign(exports, registerPassport());   // passport*: encrypted photos, run as their own identity (controllers/passport.js)
const { registerCloudFunctions: registerSecurityWatch } = require('./controllers/securityWatch');
Object.assign(exports, registerSecurityWatch());   // securityWatch: every 15 minutes, alerts to the approved phones
const { registerCloudFunctions: registerSecurityDevices } = require('./controllers/securityDevices');
Object.assign(exports, registerSecurityDevices());   // securityDevices, securityDeviceSet, securityRegistrationAlert: who gets security alerts
const { registerCloudFunctions: registerSignIns } = require('./controllers/adminSignIns');
Object.assign(exports, registerSignIns());   // adminSignIn, adminSignIns, adminSignInAlert: new devices and refused attempts

const { pushOnFailedSearch, pushOnGuestCheckout, pushOnServiceRequest, pushOnHkDone, pushOnDamageReport, pushTestRequest, pushOnElevatorAlert } = registerPushNotifications();
exports.pushTestRequest = pushTestRequest;
exports.pushOnFailedSearch = pushOnFailedSearch;
exports.pushOnGuestCheckout = pushOnGuestCheckout;
exports.pushOnServiceRequest = pushOnServiceRequest;
exports.pushOnHkDone = pushOnHkDone;
exports.pushOnDamageReport = pushOnDamageReport;
exports.pushOnElevatorAlert = pushOnElevatorAlert;

const { registerCloudFunction: registerHotelCollectAlert } = require('./controllers/hotelCollectAlert');
const { registerCloudFunction: registerCancelledBooking } = require('./controllers/cancelledBooking');
exports.pushOnHotelCollect = registerHotelCollectAlert();
exports.blockOnCancelledBooking = registerCancelledBooking();
const { registerCloudFunction: registerStayLinks } = require('./controllers/stayLinks');
exports.stayLinkOnReservation = registerStayLinks();   // back-to-back stays: stay_links + push to the owner

const { registerCloudFunction: registerInboxEmailIngest } = require('./controllers/inboxEmailIngest');
exports.inboxEmailIngest = registerInboxEmailIngest();
const { registerCloudFunction: registerInboxSort } = require('./controllers/inboxSort');
exports.inboxSort = registerInboxSort();
const { registerCloudFunctions: registerInboxReply } = require('./controllers/inboxReply');
Object.assign(exports, registerInboxReply());   // inboxSendReply, inboxCheckinLink, inboxOutbox
const { registerCloudFunctions: registerInboxDraft } = require('./controllers/inboxDraft');
Object.assign(exports, registerInboxDraft());   // inboxAiOnMessage, inboxAiRun, inboxDraftDiscard
const { registerCloudFunctions: registerInboxStats } = require('./controllers/inboxStats');
Object.assign(exports, registerInboxStats());   // inboxStatsOnWrite
const { registerCloudFunctions: registerInboxPush } = require('./controllers/inboxPush');
Object.assign(exports, registerInboxPush());   // inboxPushOnMessage, inboxPushOnConversation, inboxAlerts
const { registerCloudFunctions: registerInboxScriptWatch } = require('./controllers/inboxScriptWatch');
Object.assign(exports, registerInboxScriptWatch());   // inboxScriptWatch
const { registerCloudFunctions: registerInboxCheckin } = require('./controllers/inboxCheckin');
Object.assign(exports, registerInboxCheckin());   // inboxCheckinTrigger
const { registerCloudFunctions: registerInboxReview } = require('./controllers/inboxReview');
Object.assign(exports, registerInboxReview());   // inboxReviewHandled
const { registerCloudFunctions: registerInboxAiAdmin } = require('./controllers/inboxAiAdmin');
Object.assign(exports, registerInboxAiAdmin());   // inboxAiAction, inboxAiKnowledge
const { registerCloudFunctions: registerInboxBooking } = require('./controllers/inboxBooking');
Object.assign(exports, registerInboxBooking());   // inboxBookingPanel, inboxRequestCreate

// Booking.com inbox bridge switched off (11 Dec 2026): the owner does not use the Booking.com inbox.
// These functions took emails in (inboxEmailIngest), handed queued replies out (inboxOutbox), talked to the
// Gmail script (inboxSendReply, inboxAiRun) or watched it (inboxScriptWatch); all of them held the shared inbox
// key. They are no longer exported, so deploying this codebase removes them. Existing inbox data is untouched.
// To bring the bridge back: delete this loop, create a new INBOX_INGEST_KEY (and INBOX_SCRIPT_URL), redeploy.
for (const name of ['inboxEmailIngest', 'inboxOutbox', 'inboxSendReply', 'inboxAiRun', 'inboxScriptWatch']) delete exports[name];
