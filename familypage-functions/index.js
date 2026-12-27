'use strict';
// The family elevator page's only server function. It runs as its own account, which may use one small database
// ("familypage": the family link and when it was last opened) and nothing else in the project. The elevator code comes
// from the elevator database that is open to anyone, so reading it needs no permission at all.
const { onRequest } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { createHandler } = require('./handler');

const DATABASE = 'familypage';
const ELEVATOR = 'https://sleepy-5c962-default-rtdb.europe-west1.firebasedatabase.app/elevator_code.json';

let db;
const family = (name) => {
  if (!db) db = getFirestore(initializeApp(), DATABASE);
  return db.collection('family').doc(name);
};

exports.familypage = onRequest(
  {
    region: 'europe-west1',
    serviceAccount: 'familypage@sleepy-5c962.iam.gserviceaccount.com',
    invoker: 'public',
    maxInstances: 1,
    memory: '256MiB',
    timeoutSeconds: 15,
  },
  createHandler({
    readKey: async () => (await family('link').get()).get('key'),
    readElevator: async () => {
      const res = await fetch(ELEVATOR, { signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (!res.ok) throw new Error(`the elevator database answered ${res.status}`);
      return res.json();
    },
    noteOpened: () => family('log').set({ lastOpenedAt: FieldValue.serverTimestamp() }),
  }),
);
