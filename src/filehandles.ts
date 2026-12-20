/**
 * Persistent file handles (File System Access API, Chromium only).
 *
 * When media is added through the file picker we stash each file's handle in
 * IndexedDB keyed by filename. Loading a project later can then reopen the
 * actual files from disk — silently if the browser still remembers the
 * permission, otherwise after one "Reconnect" click.
 */

const DB_NAME = 'tile-flips-files';

/** Chromium-only permission methods, not part of the standard DOM typings. */
interface PermissionedFileHandle extends FileSystemFileHandle {
  queryPermission(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
}
const STORE = 'handles';

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function pickerSupported(): boolean {
  return 'showOpenFilePicker' in window;
}

/** Opens the OS file picker for images/videos and returns the handles. */
export async function pickMediaFiles(): Promise<FileSystemFileHandle[]> {
  const picker = (window as unknown as {
    showOpenFilePicker(opts: object): Promise<FileSystemFileHandle[]>;
  }).showOpenFilePicker;
  try {
    return await picker({
      multiple: true,
      types: [{
        description: 'Images & videos',
        accept: {
          'image/*': ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif'],
          'video/*': ['.mp4', '.webm', '.mov', '.m4v', '.mkv'],
        },
      }],
      excludeAcceptAllOption: false,
    });
  } catch {
    return []; // user cancelled
  }
}

export async function saveFileHandle(name: string, handle: FileSystemFileHandle): Promise<void> {
  try {
    const db = await openDB();
    await idbRequest(db.transaction(STORE, 'readwrite').objectStore(STORE).put(handle, name));
    db.close();
  } catch { /* handle not storable — reconnect just won't work for this file */ }
}

export async function getFileHandle(name: string): Promise<FileSystemFileHandle | null> {
  try {
    const db = await openDB();
    const handle = await idbRequest(
      db.transaction(STORE, 'readonly').objectStore(STORE).get(name) as IDBRequest<FileSystemFileHandle | undefined>,
    );
    db.close();
    return handle ?? null;
  } catch {
    return null;
  }
}

/**
 * Tries to read the file behind a stored handle.
 * Returns the File when permitted, 'needs-permission' when a user-gesture
 * requestPermission would be required (only attempted when `interactive`),
 * or null when the handle is gone/denied.
 */
export async function readHandle(
  handle: FileSystemFileHandle,
  interactive: boolean,
): Promise<File | 'needs-permission' | null> {
  try {
    const h = handle as PermissionedFileHandle;
    let perm = await h.queryPermission({ mode: 'read' });
    if (perm === 'prompt') {
      if (!interactive) return 'needs-permission';
      perm = await h.requestPermission({ mode: 'read' });
    }
    if (perm !== 'granted') return null;
    return await handle.getFile();
  } catch {
    return null; // file moved/deleted
  }
}
