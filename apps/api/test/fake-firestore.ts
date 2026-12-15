/**
 * Tiny in-memory stand-in for the parts of the Firestore Admin API that the
 * Firebase nodes use. Only for tests.
 */
type Data = Record<string, any>;

export function createFakeFirestore() {
  const docs = new Map<string, Data>();
  let auto = 0;
  let lock: Promise<void> = Promise.resolve();

  const snap = (path: string) => {
    const data = docs.get(path);
    return { id: path.split('/').pop()!, exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined), get: (f: string) => data?.[f], ref: { path } };
  };
  const docRef = (path: string) => ({
    id: path.split('/').pop()!,
    path,
    async get() {
      return snap(path);
    },
    async create(d: Data) {
      if (docs.has(path)) throw Object.assign(new Error('ALREADY_EXISTS: document exists'), { code: 6 });
      docs.set(path, structuredClone(d));
    },
    async set(d: Data, o?: { merge?: boolean }) {
      docs.set(path, o?.merge ? { ...(docs.get(path) ?? {}), ...structuredClone(d) } : structuredClone(d));
    },
    async update(d: Data) {
      if (!docs.has(path)) throw Object.assign(new Error('NOT_FOUND: no document to update'), { code: 5 });
      docs.set(path, { ...docs.get(path), ...structuredClone(d) });
    },
    async delete() {
      docs.delete(path);
    },
  });
  const ops: Record<string, (a: any, b: any) => boolean> = {
    '==': (a, b) => a === b, '!=': (a, b) => a !== b, '<': (a, b) => a < b, '<=': (a, b) => a <= b,
    '>': (a, b) => a > b, '>=': (a, b) => a >= b, 'array-contains': (a, b) => Array.isArray(a) && a.includes(b), in: (a, b) => b.includes(a),
  };
  const query = (col: string, filters: [string, string, any][] = [], order?: [string, string], lim = 1000): any => ({
    where: (f: string, op: string, v: any) => query(col, [...filters, [f, op, v]], order, lim),
    orderBy: (f: string, d: string) => query(col, filters, [f, d], lim),
    limit: (n: number) => query(col, filters, order, n),
    doc: (id?: string) => docRef(`${col}/${id ?? `auto${++auto}`}`),
    async get() {
      // A collection named this way simulates Firestore's "missing index" error — an empty .details alongside the
      // real explanation in .message, the shape that exposed a bug where .details (empty) masked .message.
      if (col === '__missing_index__') {
        throw Object.assign(new Error('9 FAILED_PRECONDITION: The query requires an index. You can create it here: https://console.firebase.google.com/project/x/firestore/indexes?create_composite=abc'), {
          code: 9,
          details: '',
        });
      }
      let list = [...docs.keys()].filter((p) => p.startsWith(`${col}/`) && p.split('/').length === col.split('/').length + 1);
      list = list.filter((p) => filters.every(([f, op, v]) => ops[op](docs.get(p)![f], v)));
      if (order) list.sort((a, b) => (docs.get(a)![order[0]] > docs.get(b)![order[0]] ? 1 : -1) * (order[1] === 'desc' ? -1 : 1));
      return { docs: list.slice(0, lim).map(snap) };
    },
  });
  const db = {
    collection: (p: string) => query(p),
    doc: (p: string) => docRef(p),
    async listCollections() {
      return [];
    },
    settings() {},
    /** Runs one at a time, like a real transaction would appear to. */
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const run = lock.then(() => fn({
        get: (ref: { path: string }) => Promise.resolve(snap(ref.path)),
        set: (ref: { path: string }, d: Data, o?: { merge?: boolean }) => void docs.set(ref.path, o?.merge ? { ...(docs.get(ref.path) ?? {}), ...structuredClone(d) } : structuredClone(d)),
      }));
      lock = run.then(() => undefined, () => undefined);
      return run;
    },
  };
  return { db: db as any, docs };
}
