// IndexedDB da extensão onde ficam os pedaços capturados do YouTube até virarem um arquivo.

export interface StoredChunk {
  cap: string; // id da captura
  ms: number; // MediaSource
  sb: number; // SourceBuffer
  mime: string;
  data?: Uint8Array; // ausente quando é um "abort"
  abort?: boolean;
}

const DB = "vg-capture";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      const s = r.result.createObjectStore("chunks", { autoIncrement: true });
      s.createIndex("cap", "cap");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

let dbp: Promise<IDBDatabase> | null = null;
const db = () => (dbp ??= open());

function done(t: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

// As transações readwrite no mesmo store rodam na ordem em que foram criadas,
// então a chave autoincrementada preserva a ordem de chegada dos pedaços.
export async function addChunk(c: StoredChunk) {
  const t = (await db()).transaction("chunks", "readwrite");
  t.objectStore("chunks").add(c);
  return done(t);
}

export async function loadChunks(cap: string): Promise<StoredChunk[]> {
  const t = (await db()).transaction("chunks", "readonly");
  const req = t.objectStore("chunks").index("cap").getAll(IDBKeyRange.only(cap));
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as StoredChunk[]);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteCapture(cap: string) {
  const t = (await db()).transaction("chunks", "readwrite");
  const idx = t.objectStore("chunks").index("cap");
  const req = idx.openKeyCursor(IDBKeyRange.only(cap));
  req.onsuccess = () => {
    const c = req.result;
    if (!c) return;
    t.objectStore("chunks").delete(c.primaryKey);
    c.continue();
  };
  return done(t);
}

// remove capturas abandonadas (ex.: aba fechada no meio)
export async function deleteAllExcept(keep: string | null) {
  const t = (await db()).transaction("chunks", "readwrite");
  const req = t.objectStore("chunks").openCursor();
  req.onsuccess = () => {
    const c = req.result;
    if (!c) return;
    if ((c.value as StoredChunk).cap !== keep) c.delete();
    c.continue();
  };
  return done(t);
}
