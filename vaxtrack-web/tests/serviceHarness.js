// Executes the REAL service modules against an in-memory Firestore stand-in.
//
// Every file in src/services is copied to a temp directory with its
// unresolvable import specifiers rewritten — `firebase/firestore` (the network
// SDK), `firebase/functions` (callables; each test installs the server's
// replies with installCallables) and `../firebase` (which would initialise a
// real app from Vite-only `import.meta.env` vars). The shared scheduling
// configuration resolves to the original JSON. Sibling imports like `./deliveryService` keep
// working because the whole directory is copied together, so the code under
// test is the shipped code, not a transcription of it.
//
// The store models optimistic concurrency the way Firestore does: every
// document carries a version, a transaction records the versions it read, and
// a commit whose read set changed is retried. That is what makes the assignment
// race genuinely testable rather than asserted.
//
// No network, no emulator, no dependency.

import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const servicesDir = join(here, "..", "src", "services");

/** Fresh in-memory store. Collections are plain maps of id -> {data, version}. */
export function createStore(seed = {}) {
  const store = { collections: {}, writes: [], transactionAttempts: 0 };
  for (const [name, docs] of Object.entries(seed)) {
    store.collections[name] = {};
    for (const [id, data] of Object.entries(docs)) {
      store.collections[name][id] = { data: { ...data }, version: 1 };
    }
  }
  return store;
}

export const SERVER_TIMESTAMP = "__SERVER_TIMESTAMP__";
export const DELETE_FIELD = "__DELETE_FIELD__";

function buildFirestoreStandIn() {
  return `
const S = () => globalThis.__vaxStore;
const A = () => globalThis.__vaxAuth;

const col = (name) => { const s = S(); if (!s.collections[name]) s.collections[name] = {}; return s.collections[name]; };
const snapOf = (name, id) => {
  const rec = col(name)[id];
  return {
    id,
    exists: () => !!rec,
    data: () => (rec ? { ...rec.data } : undefined),
    ref: { __col: name, __id: id },
  };
};

export const collection = (_db, name) => ({ __col: name, __isQuery: false });
export const doc = (_db, name, id) => ({ __col: name, __id: id });
export const query = (ref, ...clauses) => ({ ...ref, __isQuery: true, __clauses: clauses });
export const where = (field, op, value) => ({ __t: 'where', field, op, value });
export const orderBy = (...a) => ({ __t: 'orderBy', a });
export const limit = (n) => ({ __t: 'limit', n });
export const serverTimestamp = () => "${SERVER_TIMESTAMP}";
export const deleteField = () => "${DELETE_FIELD}";
export const GeoPoint = class { constructor(lat, lng) { this.latitude = lat; this.longitude = lng; } };
export const Timestamp = class {
  constructor(ms) { this.__ms = ms; }
  static fromMillis(ms) { return new Timestamp(ms); }
  toMillis() { return this.__ms; }
};

const matches = (data, clauses = []) => clauses
  .filter((c) => c && c.__t === 'where')
  .every((c) => {
    if (typeof c.field !== 'string') return true; // documentId() and the like: not modelled
    const v = data[c.field];
    if (c.op === '==') return v === c.value;
    if (c.op === 'in') return Array.isArray(c.value) && c.value.includes(v);
    if (c.op === '>=') return v !== undefined && v >= c.value;
    if (c.op === '<=') return v !== undefined && v <= c.value;
    return true; // other operators (array-contains, documentId…) are not modelled
  });

const docsFor = (ref) => Object.entries(col(ref.__col))
  .filter(([, rec]) => matches(rec.data, ref.__clauses))
  .map(([id, rec]) => ({ id, data: () => ({ ...rec.data }), exists: () => true }));

export const getDoc = async (ref) => snapOf(ref.__col, ref.__id);
export const getDocs = async (ref) => { const docs = docsFor(ref); return { docs, empty: docs.length === 0, size: docs.length }; };
export const getCountFromServer = async (ref) => { const count = docsFor(ref).length; return { data: () => ({ count }) }; };

export const onSnapshot = (ref, next, _err) => {
  const cb = typeof next === 'function' ? next : next.next;
  const docs = docsFor(ref);
  cb({ docs, empty: docs.length === 0, metadata: { isFromCache: false, hasPendingWrites: false } });
  return () => {};
};

export const updateDoc = async (ref, data) => {
  const c = col(ref.__col); const rec = c[ref.__id];
  if (!rec) throw new Error('No document to update: ' + ref.__col + '/' + ref.__id);
  rec.data = { ...rec.data, ...data };
  // deleteField() removes the key, as Firestore does.
  for (const [k, v] of Object.entries(data)) if (v === "${DELETE_FIELD}") delete rec.data[k];
  rec.version += 1;
  S().writes.push({ op: 'update', col: ref.__col, id: ref.__id, data });
};

export const addDoc = async (ref, data) => {
  const id = 'generated-' + (Object.keys(col(ref.__col)).length + 1);
  col(ref.__col)[id] = { data: { ...data }, version: 1 };
  S().writes.push({ op: 'add', col: ref.__col, id, data });
  return { id };
};

export const setDoc = async (ref, data) => {
  col(ref.__col)[ref.__id] = { data: { ...data }, version: 1 };
  S().writes.push({ op: 'set', col: ref.__col, id: ref.__id, data });
};

export const writeBatch = () => {
  const staged = [];
  return {
    update: (ref, data) => staged.push({ ref, data }),
    commit: async () => { for (const w of staged) await updateDoc(w.ref, w.data); },
  };
};

// Optimistic concurrency, as Firestore does it: the versions read during the
// attempt are recorded, and if any changed before commit the whole callback is
// re-run against fresh data.
export const runTransaction = async (_db, fn, opts = {}) => {
  const maxAttempts = opts.maxAttempts || 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    S().transactionAttempts += 1;
    const readVersions = [];
    const staged = [];
    const tx = {
      get: async (ref) => {
        const rec = col(ref.__col)[ref.__id];
        readVersions.push({ ref, version: rec ? rec.version : 0 });
        return snapOf(ref.__col, ref.__id);
      },
      update: (ref, data) => staged.push({ op: 'update', ref, data }),
      set: (ref, data) => staged.push({ op: 'set', ref, data }),
    };

    // A domain rejection must propagate immediately, never be retried.
    const result = await fn(tx);

    // Hook used by the race test to inject a competing committed write between
    // this attempt's reads and its commit.
    if (globalThis.__vaxBeforeCommit) {
      const hook = globalThis.__vaxBeforeCommit;
      globalThis.__vaxBeforeCommit = null;
      await hook();
    }

    const stale = readVersions.some(({ ref, version }) => {
      const rec = col(ref.__col)[ref.__id];
      return (rec ? rec.version : 0) !== version;
    });
    if (stale) continue; // retry with fresh reads

    for (const w of staged) {
      if (w.op === 'update') await updateDoc(w.ref, w.data);
      else await setDoc(w.ref, w.data);
    }
    return result;
  }
  throw new Error('Transaction failed after maximum attempts');
};
`;
}

/**
 * Copy src/services into a temp dir with the firebase specifiers redirected,
 * and return a loader for any service module by file name.
 */
export function createServiceLoader() {
  const tmp = mkdtempSync(join(tmpdir(), "vaxtrack-services-"));

  writeFileSync(join(tmp, "__firestore.mjs"), buildFirestoreStandIn());
  writeFileSync(
    join(tmp, "__firebase.mjs"),
    `export const db = { __mockDb: true };
export const auth = { get currentUser() { return globalThis.__vaxAuth ?? null; } };
export default { __mockApp: true };
`
  );
  // Callables: each call is recorded and answered by the handler the test
  // installed for that name — its return value is the callable's `data`, a
  // thrown error is what the SDK would throw. No handler: unavailable.
  writeFileSync(
    join(tmp, "__functions.mjs"),
    `export function getFunctions(app, region) { return { __mockFunctions: true, region }; }
export function httpsCallable(_fns, name) {
  return async (sent) => {
    // Like the server (auditLog.takeCorrelationId): the audit correlation id
    // is split off before the operation sees the payload; kept for assertions.
    let data = sent;
    let correlationId;
    if (sent && typeof sent === "object" && !Array.isArray(sent) && Object.prototype.hasOwnProperty.call(sent, "_correlationId")) {
      ({ _correlationId: correlationId, ...data } = sent);
    }
    // Non-enumerable, so deepEqual on { name, data } records is unaffected.
    const record = { name, data };
    if (correlationId !== undefined) Object.defineProperty(record, "correlationId", { value: correlationId });
    (globalThis.__vaxCalls ??= []).push(record);
    const handler = globalThis.__vaxCallables?.[name];
    if (!handler) {
      const error = new Error("internal");
      error.code = "functions/unavailable";
      throw error;
    }
    return { data: await handler(data) };
  };
}
`
  );

  const files = readdirSync(servicesDir).filter((f) => f.endsWith(".js"));
  let rewrittenCount = 0;
  for (const file of files) {
    const original = readFileSync(join(servicesDir, file), "utf8");
    const rewritten = original
      .replaceAll('"firebase/firestore"', '"./__firestore.mjs"')
      .replaceAll('"firebase/functions"', '"./__functions.mjs"')
      .replaceAll('"../firebase"', '"./__firebase.mjs"')
      // Sibling imports are written extensionless (`./orderLocation`), which
      // Vite resolves and bare Node does not. Adding the extension keeps the
      // real inter-service wiring intact inside the temp directory.
      .replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.js"');
    if (rewritten !== original) rewrittenCount += 1;
    writeFileSync(join(tmp, file), rewritten);
  }
  if (rewrittenCount === 0) {
    throw new Error("No service import was redirected — the harness is not testing the real modules.");
  }

  return {
    dir: tmp,
    /** Import a service by file name, e.g. "orderService.js". */
    load: (fileName) => import(pathToFileURL(join(tmp, fileName)).href),
  };
}

/** Install a store (and optional signed-in user) for the modules to see. */
export function installStore(store, authUser = null) {
  globalThis.__vaxStore = store;
  globalThis.__vaxAuth = authUser;
  globalThis.__vaxBeforeCommit = null;
  return store;
}

/**
 * Install the server's replies for callables, by name. A handler receives the
 * request data and returns the response data, or throws what the SDK would
 * (an Error with `code: "functions/…"` and `details: { code, info }`).
 * Returns the call log.
 */
export function installCallables(handlers = {}) {
  globalThis.__vaxCallables = handlers;
  globalThis.__vaxCalls = [];
  return globalThis.__vaxCalls;
}

/** What a callable refusal looks like to the client SDK. */
export function callableError(code, message, info) {
  const error = new Error(message);
  error.code = "functions/failed-precondition";
  error.details = { code, ...(info ? { info } : {}) };
  return error;
}

/** Schedule a competing committed write inside the next transaction attempt. */
export function injectCompetingWrite(fn) {
  globalThis.__vaxBeforeCommit = fn;
}
