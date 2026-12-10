/**
 * The same calls a page used to make to Firestore (doc, query, getDoc, setDoc, onSnapshot ...), answered by a
 * server function that decides what the visitor may see or change. Live listeners become a re-read every
 * `everyMs`, when the page comes back to the front, and right after the page's own writes.
 *
 * call(op) -> Promise<{ok, doc?, docs?, id?, errorCode?, message?}>
 */
export function createServerDb(call, { everyMs = 30000 } = {}) {
  const listeners = new Set();
  const SERVER_TIME = { __serverTimestamp: true };

  const doc = (_db, col, id) => ({ kind: "doc", col, id: String(id) });
  const collection = (_db, col) => ({ kind: "query", col, filters: [], max: 0 });
  const where = (field, op, value) => ({ filter: [field, op, value] });
  const limit = n => ({ max: n });
  const query = (ref, ...parts) => ({
    ...ref,
    filters: [...ref.filters, ...parts.filter(p => p.filter).map(p => p.filter)],
    max: (parts.find(p => p.max) || ref).max,
  });
  const serverTimestamp = () => SERVER_TIME;
  const arrayUnion = (...items) => ({ __arrayUnion: items });
  const increment = n => ({ __increment: n });

  const ask = async op => {
    const r = await call(op);
    if (!r || r.ok === false) {
      const e = new Error((r && r.message) || "Request failed");
      e.code = (r && r.errorCode) || "failed";
      throw e;
    }
    return r;
  };

  // {seconds, nanoseconds} from the server behaves like a Firestore time again
  const revive = v => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(revive);
    const out = {};
    for (const k of Object.keys(v)) out[k] = revive(v[k]);
    if (typeof out.seconds === "number" && typeof out.nanoseconds === "number" && Object.keys(out).length === 2) {
      Object.defineProperty(out, "toDate", { value: () => new Date(out.seconds * 1000) });
      Object.defineProperty(out, "toMillis", { value: () => out.seconds * 1000 });
    }
    return out;
  };
  const docSnap = (id, found) => ({ id, exists: () => !!found, data: () => (found ? revive(found.data) : undefined) });
  const querySnap = rows => {
    const docs = rows.map(r => docSnap(r.id, r));
    return { docs, size: docs.length, empty: !docs.length, forEach: f => docs.forEach(f) };
  };

  const read = async ref => (ref.kind === "doc"
    ? (await ask({ op: "get", col: ref.col, id: ref.id })).doc
    : (await ask({ op: "query", col: ref.col, where: ref.filters, limit: ref.max || undefined })).docs);
  const getDoc = async ref => docSnap(ref.id, await read(ref));
  const getDocs = async ref => querySnap(await read(ref));

  const refresh = () => listeners.forEach(l => l.run());
  const setDoc = async (ref, data, options) => {
    await ask({ op: "set", col: ref.col, id: ref.id, data, merge: !!(options && options.merge) });
    refresh();
  };
  const updateDoc = async (ref, data) => {
    await ask({ op: "update", col: ref.col, id: ref.id, data });
    refresh();
  };
  const addDoc = async (ref, data) => {
    const { id } = await ask({ op: "add", col: ref.col, data });
    refresh();
    return { id };
  };

  const onSnapshot = (ref, next, error) => {
    let last, stopped = false, busy = false, again = false;
    const run = async () => {
      if (stopped) return;
      if (busy) { again = true; return; }
      busy = true;
      try {
        const found = await read(ref);
        const now = JSON.stringify(found);
        if (!stopped && now !== last) {
          last = now;
          next(ref.kind === "doc" ? docSnap(ref.id, found) : querySnap(found));
        }
      } catch (e) {
        if (!stopped && error) error(e); else console.warn("[live]", ref.col, e.message);
      }
      busy = false;
      if (again) { again = false; run(); }
    };
    const listener = { run };
    listeners.add(listener);
    const timer = setInterval(() => { if (!document.hidden) run(); }, everyMs);
    run();
    return () => { stopped = true; clearInterval(timer); listeners.delete(listener); };
  };

  if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

  return { doc, collection, query, where, limit, getDoc, getDocs, setDoc, updateDoc, addDoc, onSnapshot, serverTimestamp, arrayUnion, increment };
}
