import { APP_STORAGE } from "../src/deployment";
import { read } from "../src/trade/storage";

// Model an existing profile, including historical index rows and snapshots
// taken before receipt recovery. Live writes must pass the command checks.
export async function seedCommandRows<T extends {id:string}>(rows: readonly T[]) {
  if (!rows.length) return;
  await read("commands",rows[0].id);
  const db = await new Promise<IDBDatabase>((resolve,reject) => {
    const open = indexedDB.open(`${APP_STORAGE}.market-operations`);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    await new Promise<void>((resolve,reject) => {
      const tx = db.transaction("commands","readwrite");
      for (const row of rows) tx.objectStore("commands").put(row);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
