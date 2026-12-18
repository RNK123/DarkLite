// Background MV3 visual bug capture inbox store (lazy-loaded).
import { BUG_INBOX_KEY, hydrateBugInbox, appendBugCapture } from '../core/bug-capture-model.js';
import { api, storageGetKeys, storageSetObj } from './storage.js';

function getExtVersion() {
  try {
    return (api && api.runtime && typeof api.runtime.getManifest === 'function')
      ? String(api.runtime.getManifest().version || '')
      : '';
  } catch {
    return '';
  }
}

export async function getBugInbox() {
  try {
    const data = await storageGetKeys(BUG_INBOX_KEY, 'local');
    return hydrateBugInbox(data && data[BUG_INBOX_KEY]);
  } catch {
    return hydrateBugInbox(null);
  }
}

export async function saveBugCapture(rawEntry) {
  try {
    const inbox = await getBugInbox();
    const withVersion = rawEntry && typeof rawEntry === 'object'
      ? { version: getExtVersion(), ...rawEntry }
      : { version: getExtVersion() };
    const next = appendBugCapture(inbox, withVersion);
    const saved = next.items[next.items.length - 1];
    const id = (withVersion.id && next.items.some((x) => x.id === withVersion.id))
      ? withVersion.id
      : (saved ? saved.id : '');
    await storageSetObj({ [BUG_INBOX_KEY]: next }, 'local');
    return { ok: true, id, count: next.items.length };
  } catch {
    return { ok: false, id: '', count: 0 };
  }
}

export async function deleteBugCapture(id) {
  try {
    const inbox = await getBugInbox();
    const next = {
      version: 1,
      updatedAt: Date.now(),
      items: inbox.items.filter((item) => item.id !== id),
    };
    await storageSetObj({ [BUG_INBOX_KEY]: next }, 'local');
    return { ok: true, count: next.items.length };
  } catch {
    return { ok: false, count: 0 };
  }
}

export async function clearBugInbox() {
  try {
    const empty = { version: 1, updatedAt: Date.now(), items: [] };
    await storageSetObj({ [BUG_INBOX_KEY]: empty }, 'local');
    return { ok: true, count: 0 };
  } catch {
    return { ok: false, count: 0 };
  }
}
