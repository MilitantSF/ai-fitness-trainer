import {
  DB_NAME,
  DB_VERSION,
  STORE_SPECS,
  validateRecordForWrite,
  type StoreName,
  type StoreRecordMap
} from "./schema.ts";

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export class FitnessDb {
  readonly raw: IDBDatabase;

  constructor(db: IDBDatabase) {
    this.raw = db;
  }

  static open(dbName: string = DB_NAME, idbFactory: IDBFactory = indexedDB): Promise<FitnessDb> {
    return new Promise((resolve, reject) => {
      const req = idbFactory.open(dbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const spec of STORE_SPECS) {
          let store: IDBObjectStore;
          if (!db.objectStoreNames.contains(spec.name)) {
            store = db.createObjectStore(spec.name, {
              keyPath: spec.keyPath,
              autoIncrement: spec.autoIncrement
            });
          } else {
            store = req.transaction!.objectStore(spec.name);
          }
          if (spec.indexes) {
            for (const idx of spec.indexes) {
              if (!store.indexNames.contains(idx.name)) {
                store.createIndex(idx.name, idx.keyPath, { unique: idx.unique ?? false });
              }
            }
          }
        }
      };
      req.onsuccess = () => resolve(new FitnessDb(req.result));
      req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
    });
  }

  close(): void {
    this.raw.close();
  }

  async get<S extends StoreName>(
    storeName: S,
    key: IDBValidKey
  ): Promise<StoreRecordMap[S] | undefined> {
    const tx = this.raw.transaction(storeName, "readonly");
    const store = tx.objectStore(storeName);
    const result = await requestToPromise(store.get(key));
    await transactionDone(tx);
    return result as StoreRecordMap[S] | undefined;
  }

  async getAll<S extends StoreName>(storeName: S): Promise<StoreRecordMap[S][]> {
    const tx = this.raw.transaction(storeName, "readonly");
    const store = tx.objectStore(storeName);
    const result = await requestToPromise(store.getAll());
    await transactionDone(tx);
    return result as StoreRecordMap[S][];
  }

  async getByIndex<S extends StoreName>(
    storeName: S,
    indexName: string,
    query: IDBValidKey | IDBKeyRange
  ): Promise<StoreRecordMap[S][]> {
    const tx = this.raw.transaction(storeName, "readonly");
    const index = tx.objectStore(storeName).index(indexName);
    const result = await requestToPromise(index.getAll(query));
    await transactionDone(tx);
    return result as StoreRecordMap[S][];
  }

  async count<S extends StoreName>(storeName: S): Promise<number> {
    const tx = this.raw.transaction(storeName, "readonly");
    const result = await requestToPromise(tx.objectStore(storeName).count());
    await transactionDone(tx);
    return result;
  }

  async put<S extends StoreName>(storeName: S, record: StoreRecordMap[S]): Promise<IDBValidKey> {
    validateRecordForWrite(storeName, record);
    const tx = this.raw.transaction(storeName, "readwrite");
    const key = await requestToPromise(tx.objectStore(storeName).put(record));
    await transactionDone(tx);
    return key;
  }

  async add<S extends StoreName>(storeName: S, record: StoreRecordMap[S]): Promise<IDBValidKey> {
    validateRecordForWrite(storeName, record);
    const tx = this.raw.transaction(storeName, "readwrite");
    const key = await requestToPromise(tx.objectStore(storeName).add(record));
    await transactionDone(tx);
    return key;
  }

  async delete<S extends StoreName>(storeName: S, key: IDBValidKey): Promise<void> {
    const tx = this.raw.transaction(storeName, "readwrite");
    await requestToPromise(tx.objectStore(storeName).delete(key));
    await transactionDone(tx);
  }

  async clear<S extends StoreName>(storeName: S): Promise<void> {
    const tx = this.raw.transaction(storeName, "readwrite");
    await requestToPromise(tx.objectStore(storeName).clear());
    await transactionDone(tx);
  }

  async runTransaction<T>(
    storeNames: readonly StoreName[],
    mode: IDBTransactionMode,
    fn: (tx: IDBTransaction) => Promise<T>
  ): Promise<T> {
    const tx = this.raw.transaction([...storeNames], mode);
    const done = transactionDone(tx);
    const result = await fn(tx);
    await done;
    return result;
  }
}

export function reqPromise<T>(req: IDBRequest<T>): Promise<T> {
  return requestToPromise(req);
}
