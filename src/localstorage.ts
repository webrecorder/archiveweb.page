import { openDB, type IDBPDatabase } from "idb";
import { ArchivePrefs } from "./types";

// ===========================================================================
export class KVStore<T = string> {
  dbinit: Promise<IDBPDatabase>;
  storename: string;

  constructor(dbname: string, storename = "kv") {
    this.storename = storename;
    this.dbinit = openDB(dbname, 1, {
      upgrade(db) {
        db.createObjectStore(storename);
      },
    });
  }

  async get(key: string): Promise<T | undefined> {
    return (await this.dbinit).get(this.storename, key);
  }

  async set(key: string, value: T): Promise<void> {
    (await this.dbinit).put(this.storename, value, key);
  }

  async del(key: string): Promise<void> {
    return (await this.dbinit).delete(this.storename, key);
  }

  async clear(): Promise<void> {
    return (await this.dbinit).clear(this.storename);
  }

  async close(): Promise<void> {
    return (await this.dbinit).close();
  }
}

const localStore = new KVStore("localStore");

// ===========================================================================
export async function setLocalOption(name: string, value: string) {
  await localStore.set(name, value);
}

// ===========================================================================
export async function getLocalOption(name: string): Promise<string | null> {
  // lookup in new store first
  const res = await localStore.get(name);
  if (res !== undefined) {
    return res;
  }

  // @ts-expect-error - TS2339 - Property 'chrome' does not exist on type 'Window & typeof globalThis'. | TS2339 - Property 'chrome' does not exist on type 'Window & typeof globalThis'.
  if (globalThis.chrome?.storage) {
    return new Promise<string>((resolve) => {
      // @ts-expect-error - TS2339 - Property 'chrome' does not exist on type 'Window & typeof globalThis'.
      globalThis.chrome.storage.local.get(name, (res) => {
        resolve(res[name]);
      });
    });
  }

  if (globalThis.localStorage) {
    return Promise.resolve(localStorage.getItem(name));
  }

  return null;
}

// ===========================================================================
export async function removeLocalOption(name: string) {
  await localStore.del(name);

  // @ts-expect-error - TS2339 - Property 'chrome' does not exist on type 'Window & typeof globalThis'. | TS2339 - Property 'chrome' does not exist on type 'Window & typeof globalThis'.
  if (globalThis.chrome?.storage) {
    return new Promise((resolve) => {
      // @ts-expect-error - TS2339 - Property 'chrome' does not exist on type 'Window & typeof globalThis'.
      globalThis.chrome.storage.local.remove(name, () => {
        // @ts-expect-error - TS2794 - Expected 1 arguments, but got 0. Did you forget to include 'void' in your type argument to 'Promise'?
        resolve();
      });
    });
  }

  if (globalThis.localStorage) {
    return Promise.resolve(localStorage.removeItem(name));
  }
}

// ===========================================================================
export async function loadArchivePrefs() {
  const prefs = new ArchivePrefs();
  prefs.archiveCookies = (await getLocalOption("archiveCookies")) === "1";
  prefs.archiveStorage = (await getLocalOption("archiveStorage")) === "1";
  prefs.archiveFlash = (await getLocalOption("archiveFlash")) === "1";
  prefs.archiveScreenshots =
    (await getLocalOption("archiveScreenshots")) === "1";
  prefs.archivePDF = (await getLocalOption("archivePDF")) === "1";
  prefs.disableMSE = (await getLocalOption("disableMSE")) === "1";
  prefs.disablePerf = (await getLocalOption("disablePerf")) === "1";
  return prefs;
}
