// Save exported files into a folder the user picked once, replacing a file
// with the same name — instead of the browser's download, which can't
// overwrite and saves "PCS… (1).pdf" (TJ, 2026-12-16).
//
// Uses the File System Access API (Chrome / Edge on desktop). Where it isn't
// available (phones, Firefox, Safari) callers fall back to a normal download.
// The chosen folder handle is kept in IndexedDB, so it survives reloads; the
// browser may ask once per visit to allow editing files in it.

/* Minimal typings — TS 4.9's DOM lib doesn't have all of the API. */
export interface ExportFolderHandle {
  readonly kind: 'directory';
  readonly name: string;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{
    createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>;
  }>;
  queryPermission?(opts: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(opts: { mode: 'readwrite' }): Promise<PermissionState>;
}

type PickerWindow = Window & {
  showDirectoryPicker?: (opts?: { id?: string; mode?: 'readwrite'; startIn?: string }) => Promise<ExportFolderHandle>;
};

const DB_NAME = 'pmv2-export-folder';
const STORE = 'handles';

export function exportFolderSupported(): boolean {
  return typeof window !== 'undefined'
    && window.isSecureContext === true
    && typeof (window as PickerWindow).showDirectoryPicker === 'function'
    && typeof indexedDB !== 'undefined';
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idb<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = run(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/** The folder picked earlier for this kind of export, if any. */
export async function getExportFolder(key = 'quotation-pdf'): Promise<ExportFolderHandle | null> {
  if (!exportFolderSupported()) return null;
  try {
    return (await idb<ExportFolderHandle | undefined>('readonly', (s) => s.get(key))) ?? null;
  } catch {
    return null;
  }
}

/** Opens the folder picker (needs a click) and remembers the choice.
 * Null when the user cancels. */
export async function chooseExportFolder(key = 'quotation-pdf'): Promise<ExportFolderHandle | null> {
  const picker = (window as PickerWindow).showDirectoryPicker;
  if (!picker) return null;
  try {
    const handle = await picker({ id: key, mode: 'readwrite', startIn: 'documents' });
    await idb('readwrite', (s) => s.put(handle, key));
    return handle;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return null;
    throw err;
  }
}

export async function forgetExportFolder(key = 'quotation-pdf'): Promise<void> {
  try { await idb('readwrite', (s) => s.delete(key)); } catch { /* nothing stored */ }
}

/** True when we may write into the folder; asks the browser if needed —
 * call it from a click so the browser can show its prompt. */
export async function ensureFolderPermission(handle: ExportFolderHandle): Promise<boolean> {
  if (!handle.queryPermission || !handle.requestPermission) return true;
  if ((await handle.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
  return (await handle.requestPermission({ mode: 'readwrite' })) === 'granted';
}

/** Writes the file into the folder, replacing one with the same name.
 * Returns whether an older copy was replaced. */
export async function saveIntoFolder(handle: ExportFolderHandle, filename: string, blob: Blob): Promise<{ replaced: boolean }> {
  let replaced = true;
  try {
    await handle.getFileHandle(filename);
  } catch {
    replaced = false;
  }
  const file = await handle.getFileHandle(filename, { create: true });
  const out = await file.createWritable();
  await out.write(blob);
  await out.close();
  return { replaced };
}
