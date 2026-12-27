import { DEFAULTS } from './defaults.js';
import { normalizeState, mergeState, normalizeUrl, sameConfig } from './state.js';
import { isIconRef, iconRefMap } from './icon-refs.js';
import { STATE_UPDATED, stateTime } from './state-storage.js';

// Browser sync storage is small (100 KB, 8 KB per item), so the config is
// gzipped and split. The meta record is written in the same set() call as the
// chunks, but Chrome can deliver those keys separately to other devices.
export const SYNC_META = 'tabcatSync:meta';
export const SYNC_CHUNK = 'tabcatSync:';
export const SYNC_SETTINGS = 'tabcatSyncSettings';
export const SYNC_BASE = 'tabcatSyncBase';
export const SYNC_RETRY_ALARM = 'tabcat:sync-retry';
// Minutes between retries of a failed pass; after the last one sync waits for
// the next change or a manual sync instead of retrying forever.
export const SYNC_RETRY_DELAYS = [1, 5, 30];
const CHUNK_SIZE = 7800;
const MAX_CHUNKS = 12;
// Payloads of recent revisions, to find the version a remote write started from.
const HISTORY = 4;
// The uploaded wallpaper never leaves this device.
const LOCAL_ONLY = ['backgroundLocal', 'backgroundLocalName'];
const isData = value => typeof value === 'string' && value.startsWith('data:');

// Captured favicons are re-discoverable, so inline copies are left out. An
// uploaded icon travels as its content reference (see icon-refs.js); WebDAV,
// when set up, carries the picture itself. `refs` maps data URL -> reference.
export function syncPayload(state, refs = new Map()) {
  const payload = Object.fromEntries(Object.keys(DEFAULTS).filter(key => !LOCAL_ONLY.includes(key)).map(key => [key, structuredClone(state[key])]));
  if (payload.background === 'local') delete payload.background;
  payload.sites = payload.sites.map(site => {
    const next = { ...site };
    if (isData(next.favicon)) delete next.favicon;
    for (const key of ['iconCandidates', 'logoCandidates']) if (Array.isArray(next[key])) next[key] = next[key].filter(value => !isData(value));
    if (isData(next.icon)) {
      if (!refs.has(next.icon)) throw new Error('missing icon reference');
      next.icon = refs.get(next.icon);
    }
    return next;
  });
  return payload;
}

// Values the payload left out mean "unchanged", never "cleared". `known` maps
// icon reference -> data URL for the pictures this device already has; other
// references stay in the state until WebDAV delivers them.
export function mergeRemote(current, base, remote, known = new Map(), preferLocal = false) {
  const full = payload => ({ ...current, ...(base || {}), ...payload });
  const ancestor = full(base || syncPayload(normalizeState({})));
  // Compare the portable copies, so resolving an icon reference locally does
  // not count as an edit that overrides another device's new icon.
  const local = preferLocal ? full(syncPayload(current, new Map([...known].map(([ref, data]) => [data, ref])))) : current;
  const merged = preferLocal ? mergeState(full(remote), ancestor, local) : mergeState(local, ancestor, full(remote));
  // An older TabCat may still send folders; they open back up on this desktop.
  return restoreLocal({ ...merged, folders: remote.folders }, current, known);
}

// First sync on a device: apply what the other devices changed from a fresh
// install, keep this device's own additions, and drop same-URL duplicates.
export function mergeFirst(current, remote, known = new Map(), preferLocal = false) {
  const fresh = syncPayload(normalizeState({}));
  const preferred = preferLocal ? current : remote;
  const urls = new Set(preferred.sites.filter(site => !site.builtin).map(site => normalizeUrl(site.url)));
  const builtins = new Set(preferred.sites.map(site => site.builtin).filter(Boolean));
  const ids = new Set(preferred.sites.map(site => site.id));
  const unique = sites => sites.filter(site => ids.has(site.id) || !(site.builtin ? builtins.has(site.builtin) : urls.has(normalizeUrl(site.url))));
  const local = structuredClone(current);
  if (preferLocal) remote = { ...remote, sites: unique(remote.sites) };
  else local.sites = unique(local.sites);
  return mergeRemote(normalizeState(local), fresh, remote, known, preferLocal);
}

function restoreLocal(merged, current, known) {
  const result = structuredClone(merged);
  for (const key of LOCAL_ONLY) result[key] = current[key];
  // A device showing its own uploaded wallpaper keeps it.
  if (current.background === 'local' && current.backgroundLocal) result.background = 'local';
  result.sites = result.sites.map(site => {
    const own = current.sites.find(item => item.id === site.id);
    const next = { ...site };
    if (isIconRef(next.icon) && known.has(next.icon)) next.icon = known.get(next.icon);
    if (own && own.url === next.url) {
      if (!next.favicon && isData(own.favicon)) next.favicon = own.favicon;
      for (const key of ['iconCandidates', 'logoCandidates']) {
        const inline = (own[key] || []).filter(isData);
        if (inline.length) next[key] = [...new Set([...(next[key] || []), ...inline])];
      }
    }
    return next;
  });
  return normalizeState(result);
}

async function transform(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}
export async function encodePayload(payload) {
  const bytes = await transform(new TextEncoder().encode(JSON.stringify(payload)), new CompressionStream('gzip'));
  let binary = ''; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
export async function decodePayload(text) {
  const bytes = Uint8Array.from(atob(text), char => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(await transform(bytes, new DecompressionStream('gzip'))));
}

export function splitChunks(text) {
  const chunks = [];
  for (let i = 0; i < text.length; i += CHUNK_SIZE) chunks.push(text.slice(i, i + CHUNK_SIZE));
  return chunks.length <= MAX_CHUNKS ? chunks : null;
}

export async function packPayload(state) {
  const payload = syncPayload(state, await iconRefMap(state));
  const chunks = splitChunks(await encodePayload(payload));
  if (!chunks) throw new Error('配置太大，超出浏览器同步空间（约 100 KB）。可以精简备忘内容后再试');
  return { payload, chunks };
}

// Reference -> data URL for the uploaded icons in `state`.
export async function knownIcons(state) {
  return new Map([...await iconRefMap(state)].map(([data, ref]) => [ref, data]));
}

async function digest(text) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...hash.subarray(0, 12)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// Chrome keeps whichever write reached the server last, so a revision may have
// replaced one this device never merged. Each revision names the revision it
// was built on (`parent`), and merging against that version keeps both sides'
// edits. A first upload (parent null) started from a fresh install, so its
// untouched defaults must not reset what other devices changed; an unknown
// parent is treated the same way unless its timestamp identifies a stale
// backup. Revisions from before `parent` existed use the last synced payload.
export function mergeIncoming(current, base, remote, known = new Map(), preferLocal = false) {
  const parent = remote.meta.parent;
  // A previously merged revision can reappear after a delayed cloud delivery.
  // Applying it again would undo edits or resurrect deleted shortcuts.
  if (base?.history?.some(entry => entry.rev === remote.meta.rev)) return current;
  if (!base) return mergeFirst(current, remote.payload, known, preferLocal);
  const ancestor = [base, ...(base.history || [])].find(entry => entry.rev === parent);
  const updated = stateTime(remote.meta.updated);
  if (updated && updated < stateTime(base.updated) && (!ancestor || updated < stateTime(ancestor.updated))) return current;
  if (parent === null) return mergeFirst(current, remote.payload, known, preferLocal);
  if (parent === undefined) return mergeRemote(current, base.payload, remote.payload, known, preferLocal);
  return ancestor ? mergeRemote(current, ancestor.payload, remote.payload, known, preferLocal) : mergeFirst(current, remote.payload, known, preferLocal);
}

// Take every synced value from the remote; the wallpaper and inline icons
// that never leave this device stay.
export function replaceWithRemote(current, remote, known = new Map()) {
  return restoreLocal(normalizeState({ ...current, ...remote }), current, known);
}

// How the first sync on a device treats an existing remote copy.
export const ENABLE_MODES = ['merge', 'remote', 'local', 'repair'];

// IO wrapper. `enqueue` serializes with every other write to the local state.
export function createSync({ storage, alarms, enqueue, loadState, saveState, now = Date.now }) {
  let timer = null;
  const settings = async () => ({ enabled: false, ...(await storage.local.get(SYNC_SETTINGS))[SYNC_SETTINGS] });
  async function setStatus(patch) {
    const current = await settings();
    await storage.local.set({ [SYNC_SETTINGS]: { ...current, ...patch } });
  }
  async function readRemote() {
    // A second get could mix the metadata from one revision with newer chunks.
    const values = await storage.sync.get(null);
    const meta = values[SYNC_META];
    if (!meta && !Object.keys(values).some(key => key.startsWith(SYNC_CHUNK))) return null;
    if (!Number.isInteger(meta?.chunks) || meta.chunks < 1 || meta.chunks > MAX_CHUNKS) return { incomplete: 'missing' };
    const chunks = Array.from({ length: meta.chunks }, (_, i) => values[SYNC_CHUNK + i]);
    if (chunks.some(chunk => typeof chunk !== 'string')) return { meta, incomplete: 'missing' };
    const text = chunks.join('');
    if (await digest(text) !== meta.hash) return { meta, incomplete: 'mismatch' };
    return { meta, payload: await decodePayload(text) };
  }
  async function writeRemote(chunks, previous, parent, updated) {
    const items = Object.fromEntries(chunks.map((chunk, i) => [`${SYNC_CHUNK}${i}`, chunk]));
    const meta = { rev: crypto.randomUUID(), parent, chunks: chunks.length, hash: await digest(chunks.join('')), updated };
    await storage.sync.set({ ...items, [SYNC_META]: meta });
    const stale = Array.from({ length: Math.max(0, (previous || 0) - chunks.length) }, (_, i) => `${SYNC_CHUNK}${chunks.length + i}`);
    if (stale.length) await storage.sync.remove(stale);
    return meta;
  }
  // Pull newer remote changes into the local state, then push local changes.
  // `mode` is set only when sync is switched on (see ENABLE_MODES); `retry`
  // marks a pass started by the retry alarm.
  function reconcile({ mode, retry = false } = {}) {
    return enqueue(async () => {
      const config = await settings(); if (!config.enabled) return;
      if (config.retryAfter > now()) {
        if (mode) throw new Error(config.error);
        if (retry) await alarms.create(SYNC_RETRY_ALARM, { when: config.retryAfter });
        return;
      }
      await alarms.clear(SYNC_RETRY_ALARM);
      try {
        const stored = await storage.local.get([SYNC_BASE, STATE_UPDATED]);
        const base = mode ? null : stored[SYNC_BASE];
        const remote = await readRemote();
        if (mode === 'repair') {
          if (!remote?.incomplete) throw new Error('云端配置已变化，请重新检查后再选择同步方式');
          mode = 'local';
        } else if (remote?.incomplete) {
          if (mode) throw new Error('其他设备的配置还没下载完整，请稍后再试');
          await setStatus({ waiting: remote.incomplete, error: '' });
          return;
        }
        if (mode === 'remote' && !remote) throw new Error('浏览器同步里还没有 TabCat 的配置');
        let state = await loadState();
        const known = await knownIcons(state);
        const localPayload = syncPayload(state, new Map([...known].map(([ref, data]) => [data, ref])));
        const remoteUpdated = stateTime(remote?.meta?.updated);
        let updated = Math.max(stateTime(stored[STATE_UPDATED]), stateTime(base?.updated));
        // Migrate existing installations, including an edit saved by an older
        // worker without a timestamp. Unchanged copies keep their source time.
        if (!updated && remote && sameConfig(localPayload, remote.payload)) updated = remoteUpdated;
        else if ((!base || !sameConfig(localPayload, base.payload)) && (!updated || updated <= stateTime(base?.updated))) {
          updated = Math.max(stateTime(now()), updated + 1);
        }
        if (mode === 'local') updated = Math.max(stateTime(now()), updated, remoteUpdated) + 1;
        else if (mode === 'remote') updated = remoteUpdated;
        else updated = Math.max(updated, remoteUpdated);
        if (!updated) updated = Math.max(stateTime(now()), 1);
        let changed = false;
        if (remote && mode !== 'local' && (!base || remote.meta.rev !== base.rev)) {
          const preferLocal = mode !== 'remote' && updated > remoteUpdated;
          const merged = mode === 'remote' ? replaceWithRemote(state, remote.payload, known) : mergeIncoming(state, base, remote, known, preferLocal);
          if (!sameConfig(merged, state)) { state = merged; changed = true; }
        }
        // Save the source timestamp with the state before attempting an upload;
        // failed writes and worker restarts must retain the pending edit's age.
        if (changed) await saveState(state, updated);
        else if (updated !== stored[STATE_UPDATED]) await storage.local.set({ [STATE_UPDATED]: updated });
        const packed = await packPayload(state);
        let rev = remote?.meta?.rev;
        // A device with a local wallpaper must not keep clearing the other
        // device's wallpaper selection when the rest of the payload matches.
        const comparable = state.background === 'local' && remote?.payload
          ? { ...remote.payload, background: undefined } : remote?.payload;
        if (!sameConfig(packed.payload, comparable) || mode === 'local') {
          rev = (await writeRemote(packed.chunks, remote?.meta?.chunks, remote?.meta?.rev ?? null, updated)).rev;
        }
        const history = [remote?.payload && { rev: remote.meta.rev, payload: remote.payload, updated: remoteUpdated }, base, ...(base?.history || [])]
          .filter(entry => entry && entry.rev !== rev).map(({ rev, payload, updated }) => ({ rev, payload, updated }))
          .filter((entry, i, list) => list.findIndex(other => other.rev === entry.rev) === i).slice(0, HISTORY);
        await storage.local.set({ [SYNC_BASE]: { rev, payload: packed.payload, updated, history } });
        await setStatus({ lastSync: now(), lastModified: updated, error: '', waiting: '', retries: 0, retryAfter: 0 });
      } catch (error) {
        const attempt = retry ? config.retries || 0 : 0;
        const quota = /MAX_WRITE_OPERATIONS_PER_(MINUTE|HOUR)/.exec(error.message);
        const delay = quota ? (quota[1] === 'HOUR' ? 60 : 1) : SYNC_RETRY_DELAYS[attempt];
        const message = quota ? `浏览器限制了同步写入频率，已保留本机配置，请在 ${delay} 分钟后再试` : error.message || '同步失败';
        await setStatus({ error: message, waiting: '', retries: attempt + 1, retryAfter: quota ? now() + delay * 60000 : 0 });
        if (mode) throw new Error(message);
        // Quota bursts and transient failures heal on their own; an alarm
        // survives the service worker being suspended.
        if (attempt < SYNC_RETRY_DELAYS.length) await alarms.create(SYNC_RETRY_ALARM, { delayInMinutes: delay });
      }
    });
  }
  return {
    reconcile,
    // Typing in a note saves often; batch bursts under the hourly write quota.
    schedule() { clearTimeout(timer); timer = setTimeout(() => void reconcile(), 3000); },
    // What the browser has synced so far, for choosing how to switch sync on.
    async peek() {
      const remote = await readRemote();
      if (!remote) return { remote: 'empty' };
      if (remote.incomplete) return { remote: 'incomplete', reason: remote.incomplete };
      return { remote: 'ready', updated: remote.meta.updated, sites: remote.payload.sites.length, widgets: remote.payload.widgets.length };
    },
    async setEnabled(enabled, mode = 'merge') {
      if (!enabled) { await setStatus({ enabled, waiting: '' }); await storage.local.remove(SYNC_BASE); return; }
      if (!ENABLE_MODES.includes(mode)) throw new Error('未知的同步方式');
      await setStatus({ enabled, waiting: '' });
      try { await reconcile({ mode }); } catch (error) { await setStatus({ enabled: false }); throw error; }
    },
    settings,
  };
}
