// Stand-ins for the Firebase web SDK: the owner is signed in, the database lives in window.__FS.
exports['firebase-app'] = `export const initializeApp = () => ({});`;
exports['firebase-auth'] = `
export const getAuth = () => ({ currentUser: { email: 'nikavibliani@gmail.com', emailVerified: true, getIdToken: async () => 'test' } });
export class GoogleAuthProvider { setCustomParameters() {} }
export const signInWithPopup = async () => {}; export const signInWithRedirect = async () => {}; export const getRedirectResult = async () => null;
export const onAuthStateChanged = (auth, cb) => { setTimeout(() => cb(auth.currentUser), 0); return () => {}; };
export const signOut = async () => {};`;
exports['firebase-functions'] = `
export const getFunctions = () => ({});
export const httpsCallable = () => async () => ({ data: { ok: false, message: 'off in this test' } });
export const connectFunctionsEmulator = () => {};`;
exports['firebase-storage'] = `
export const getStorage = () => ({}); export const ref = () => ({}); export const uploadBytesResumable = () => ({ on: () => {} });
export const getDownloadURL = async () => ''; export const getMetadata = async () => ({});`;
exports['firebase-firestore'] = `
const S = window.__FS;
export const getFirestore = () => ({});
export const doc = (a, ...s) => ({ path: a && a.__col ? [a.__col, ...s].join('/') : s.join('/') });
export const collection = (db, ...s) => ({ __col: s.join('/') });
export const query = (c) => ({ __col: c.__col });
export const where = () => ({}); export const orderBy = () => ({}); export const limit = () => ({});
const snap = (p) => ({ id: p.split('/').pop(), exists: () => S.docs[p] !== undefined, data: () => S.docs[p], ref: { path: p }, metadata: {} });
const list = (col) => {
  const docs = Object.keys(S.docs).filter((k) => k.startsWith(col + '/') && !k.slice(col.length + 1).includes('/')).map(snap);
  return { docs, empty: !docs.length, size: docs.length, forEach: (f) => docs.forEach(f), docChanges: () => docs.map((d) => ({ type: 'added', doc: d })), metadata: {} };
};
const read = (r) => (r.__col ? list(r.__col) : snap(r.path));
export const onSnapshot = (r, cb) => { const l = { r, cb }; S.listeners.push(l); setTimeout(() => cb(read(r)), 0); return () => { S.listeners = S.listeners.filter((x) => x !== l); }; };
S.emit = (p) => { for (const l of S.listeners) if (l.r.path === p || (l.r.__col && p.startsWith(l.r.__col + '/'))) l.cb(read(l.r)); };
export const getDoc = async (r) => snap(r.path);
export const getDocs = async (q) => list(q.__col);
export const serverTimestamp = () => ({ __server: true });
export const setDoc = async (r, d, o) => {
  if (S.failWrites) throw new Error('no connection (test)');
  S.writes.push({ path: r.path, data: d, merge: !!(o && o.merge) });
  const v = {};
  for (const [k, x] of Object.entries(d)) v[k] = x && x.__server ? new Date() : x;
  S.docs[r.path] = o && o.merge ? { ...S.docs[r.path], ...v } : v;
  S.emit(r.path);
};
export const updateDoc = async (r, d) => setDoc(r, d, { merge: true });
export const deleteDoc = async () => {}; export const deleteField = () => null; export const arrayUnion = (...a) => a; export const increment = (n) => n;
export const runTransaction = async (db, f) => f({ get: getDoc, update: updateDoc, set: setDoc });`;
