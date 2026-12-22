// ================= DATA VERSION (bump this to force localStorage reset) =================
const DATA_VERSION = '2026-09-27-v5';

(function checkDataVersion() {
    const storedVersion = localStorage.getItem('ca_data_version');
    if (storedVersion !== DATA_VERSION) {
        // Clear all app-specific localStorage keys so fresh INITIAL_* data is used
        ['ca_users', 'ca_products', 'ca_services', 'ca_orders', 'ca_tasks',
            'ca_current_user', 'ca_revenue_reset_baseline'].forEach(key => localStorage.removeItem(key));
        localStorage.setItem('ca_data_version', DATA_VERSION);
        try { sessionStorage.removeItem('ca_current_user'); } catch (e) { /* ignore */ }
        console.log(`[CoolingArt] Data version updated: ${storedVersion || 'none'} → ${DATA_VERSION}. LocalStorage reset.`);
    }
})();

// A cached profile alone cannot establish a session.
async function restoreSession() {
    try {
        localStorage.removeItem('ca_current_user');
        const cached = JSON.parse(sessionStorage.getItem('ca_current_user'));
        if (cached && supabaseClient) {
            const { data, error } = await supabaseClient.auth.getUser();
            const profile = state.users.find(u => u.id === cached.id);
            if (!error && profile && data.user?.email === getSupabaseEmail(profile.username)) {
                state.currentUser = profile;
                sessionStorage.setItem('ca_current_user', JSON.stringify({ id: profile.id }));
                return;
            }
        }
    } catch { /* Stay signed out when verification fails. */ }
    sessionStorage.removeItem('ca_current_user');
}

// ================= INITIAL DATABASE SEEDS =================
// ================= SUPABASE CLIENT CONFIGURATION =================
const SUPABASE_URL = 'https://qbmejpfxtsxxyseejmkr.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFibWVqcGZ4dHN4eHlzZWVqbWtyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTA1MTI1NTksImV4cCI6MjEwNjA4ODU1OX0.RsOzI0-N-W7EZVcbYrW_802R0JN1n7Om0OErKOEXCOc';

let supabaseClient = null;
if (typeof supabase !== 'undefined' && supabase.createClient) {
    supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { storage: sessionStorage, storageKey: 'ca_tab_auth', detectSessionInUrl: false }
    });
}

// ================= CLOUD SYNC (Supabase table "app_state") =================
// Everything the admins add (products, services, areas, videos, policies, contact info,
// tasks, orders, users...) is saved in Supabase so every visitor/device sees the same data.
// localStorage stays only as a fast local cache. Run cooling_art_supabase_setup.sql once.
const CLOUD_TABLE = 'app_state';
const CLOUD_BUCKET = 'site-media';
const CLOUD_SYNC_KEYS = [
    'ca_users', 'ca_products', 'ca_services', 'ca_orders', 'ca_tasks', 'ca_areas',
    'ca_about_videos', 'ca_revenue_reset_baseline', 'ca_contact', 'ca_policies',
    'ca_cs_chats', 'ca_cs_counter', 'ca_custom_jobs', 'ca_live_locations', 'ca_customer_folders',
    'ca_import_ledger'
];
const CLOUD_POLL_MS = 5000;
const CLOUD_MEDIA_LIMIT = 150 * 1024; // data: URLs bigger than this go to Supabase Storage

const cloud = {
    ready: false,
    applying: false,
    versions: {},           // key -> last version seen from the cloud
    timers: {},             // key -> debounce timer
    deleted: {},            // key -> Set of ids deleted locally, waiting to be pushed
    pushing: {},            // key -> true while a push is running
    dirty: {},              // key -> true if changed before the first pull finished
    renderPending: false
};

try { cloud.versions = JSON.parse(localStorage.getItem('ca_cloud_versions')) || {}; } catch (e) { cloud.versions = {}; }
function cloudSaveVersions() {
    try { window.__rawSetItem('ca_cloud_versions', JSON.stringify(cloud.versions)); } catch (e) { /* ignore */ }
}

// Watch every write to a shared key and push it to Supabase.
(function hookLocalStorage() {
    const origSet = Storage.prototype.setItem;
    window.__rawSetItem = (k, v) => origSet.call(localStorage, k, v);
    Storage.prototype.setItem = function (key, value) {
        if (this !== localStorage || !CLOUD_SYNC_KEYS.includes(key)) return origSet.apply(this, arguments);
        const prev = localStorage.getItem(key);
        origSet.apply(this, arguments);
        if (cloud.applying) return;
        if (prev === String(value) && cloud.versions[key]) return; // nothing changed
        cloudTrackDeletes(key, prev, value);
        cloudQueuePush(key);
    };
})();

function cloudParse(raw) { try { return JSON.parse(raw); } catch (e) { return null; } }
function cloudIsIdArray(v) { return Array.isArray(v) && v.every(i => i && typeof i === 'object' && i.id); }

function cloudTrackDeletes(key, prevRaw, newRaw) {
    const prev = cloudParse(prevRaw), next = cloudParse(newRaw);
    if (!cloudIsIdArray(prev) || !cloudIsIdArray(next)) return;
    const nextIds = new Set(next.map(i => i.id));
    prev.forEach(i => {
        if (!nextIds.has(i.id)) (cloud.deleted[key] = cloud.deleted[key] || new Set()).add(i.id);
    });
}

function cloudQueuePush(key) {
    if (!supabaseClient) return;
    if (!cloud.ready) { cloud.dirty[key] = true; return; }
    clearTimeout(cloud.timers[key]);
    cloud.timers[key] = setTimeout(() => { delete cloud.timers[key]; cloudPush(key); }, 600);
}

function mergeCsChat(a, b) {
    const out = { ...b, ...a };
    const seen = new Set();
    out.messages = (a.messages || []).concat(b.messages || [])
        .filter(m => { const k = m.at + '|' + m.from + '|' + m.text; if (seen.has(k)) return false; seen.add(k); return true; })
        .sort((x, y) => String(x.at).localeCompare(String(y.at)));
    out.answeredBy = Array.from(new Set([].concat(a.answeredBy || [], b.answeredBy || [])));
    if (a.status === 'closed' || b.status === 'closed') {
        out.status = 'closed';
        out.closedAt = a.closedAt || b.closedAt;
        out.closedBy = a.closedBy || b.closedBy;
    }
    out.customerRating = a.customerRating || b.customerRating;
    out.lastActivity = String(a.lastActivity || '') >= String(b.lastActivity || '') ? a.lastActivity : b.lastActivity;
    out.seen = { ...(b.seen || {}), ...(a.seen || {}) };
    return out;
}

// Insurance: two devices may record different months for the same customer. Keep every month,
// and when both touched the same month the newest change wins.
function mergeInsurance(a, b) {
    if (!a) return b;
    if (!b) return a;
    const newer = String(a.updatedAt || '') >= String(b.updatedAt || '') ? a : b;
    const pa = a.payments || {}, pb = b.payments || {};
    const payments = {};
    new Set(Object.keys(pa).concat(Object.keys(pb))).forEach(k => {
        const x = pa[k], y = pb[k];
        payments[k] = !x ? y : !y ? x : (String(x.updatedAt || '') >= String(y.updatedAt || '') ? x : y);
    });
    return Object.assign({}, newer, { payments });
}

// Items from both lists, matched by id (this device's version wins), minus anything deleted here.
function cloudMergeById(remote, local, deletedSet, key) {
    // Live positions: every device holds a copy of everybody's last position, so the
    // newest reading of each person wins (not "this device wins").
    if (key === 'ca_live_locations') {
        const byId = new Map();
        remote.forEach(i => { if (!(deletedSet && deletedSet.has(i.id))) byId.set(i.id, i); });
        local.forEach(i => {
            const other = byId.get(i.id);
            if (!other || String(i.at) >= String(other.at)) byId.set(i.id, i);
        });
        return Array.from(byId.values());
    }
    // Chats: two agents can write the same chat from two devices, so keep every message from both sides.
    if (key === 'ca_cs_chats') {
        const remoteById = new Map(remote.map(i => [i.id, i]));
        const mergedChats = local.map(l => (remoteById.has(l.id) ? mergeCsChat(l, remoteById.get(l.id)) : l));
        const haveIds = new Set(local.map(i => i.id));
        const onlyRemote = remote.filter(i => !haveIds.has(i.id) && !(deletedSet && deletedSet.has(i.id)));
        return mergedChats.concat(onlyRemote);
    }
    const localIds = new Set(local.map(i => i.id));
    const extra = remote.filter(i => !localIds.has(i.id) && !(deletedSet && deletedSet.has(i.id)));
    if (key === 'ca_customer_folders') {
        const remoteById = new Map(remote.map(i => [i.id, i]));
        local.forEach(l => {
            const r = remoteById.get(l.id);
            if (r && (l.insurance || r.insurance)) l.insurance = mergeInsurance(l.insurance, r.insurance);
        });
    }
    // Tasks: a stale copy (flag `true` or no photo) must never wipe a repair photo link that is already in the cloud.
    if (key === 'ca_tasks') {
        const remoteById = new Map(remote.map(i => [i.id, i]));
        local.forEach(l => {
            const r = remoteById.get(l.id);
            if (!r || !r.repairPhotos) return;
            const merged = Object.assign({}, l.repairPhotos);
            Object.keys(r.repairPhotos).forEach(slot => {
                const rv = r.repairPhotos[slot], lv = merged[slot];
                // Pair the readings and photo when a newer capture replaces an older cloud URL.
                if (plateSlots.has(slot)) {
                    const a = l.repairSerials?.[slot], b = r.repairSerials?.[slot];
                    const localTime = a?.captured || 0, remoteTime = b?.captured || 0;
                    if (localTime > remoteTime && lv) return;
                    if (b) {
                        l.repairSerials ||= {};
                        l.repairSerials[slot] = mergePhotoReadings(a, b);
                    }
                    if (remoteTime > localTime) { merged[slot] = rv; return; }
                }
                // Different devices may still have `true` placeholders or old inline previews.
                // Preserve the real cloud photo over those stale copies, and prefer a newer
                // uploaded replacement when both devices have a photo URL.
                const rCloud = typeof rv === 'string' && /^https:\/\//i.test(rv);
                const lCloud = typeof lv === 'string' && /^https:\/\//i.test(lv);
                if (rCloud && lCloud) {
                    const timestamp = v => Number((v.match(/-(\d{13})(?:\.|-|$)/) || [])[1] || 0);
                    if (timestamp(rv) > timestamp(lv)) merged[slot] = rv;
                } else if (rCloud && !lCloud) merged[slot] = rv;
                else if (!lCloud && typeof rv === 'string' && rv.startsWith('data:image/') &&
                         (lv === true || !lv)) merged[slot] = rv;
                else if (rv && !lv) merged[slot] = rv;
            });
            l.repairPhotos = merged;
        });
        local.forEach(l => {
            const r = remoteById.get(l.id);
            if (!r || !r.techNotes) return;
            if (!l.techNotes || String(r.techNotes.at || '') > String(l.techNotes.at || '')) l.techNotes = r.techNotes;
            const liveKeys = new Set(getTechNote(l).photoKeys);
            for (const slot of Object.keys(l.repairSerials || {})) {
                if (slot.startsWith('note-') && !liveKeys.has(slot)) delete l.repairSerials[slot];
            }
            for (const slot of liveKeys) {
                if (!r.repairSerials?.[slot]) continue;
                l.repairSerials ||= {};
                l.repairSerials[slot] = mergePhotoReadings(l.repairSerials[slot], r.repairSerials[slot]);
            }
        });
    }
    const merged = local.concat(extra);
    return withoutClearedArabi(key, merged);
}

// Passwords never leave the device (login is handled by Supabase Auth).
function cloudStripSecrets(key, value) {
    if (key === 'ca_users' && Array.isArray(value)) {
        return value.map(u => { const { password, ...rest } = u; return rest; });
    }
    return value;
}

// Moves big base64 images/videos into Supabase Storage and swaps them for a public URL.
async function cloudExternalizeMedia(value, minLength = CLOUD_MEDIA_LIMIT) {
    let changed = false;
    async function walk(node) {
        if (typeof node === 'string') {
            if (node.startsWith('data:') && node.length > minLength) {
                try {
                    const blob = await (await fetch(node)).blob();
                    const ext = (blob.type.split('/')[1] || 'bin').split(';')[0].replace('quicktime', 'mov');
                    const path = `uploads/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
                    const { error } = await supabaseClient.storage.from(CLOUD_BUCKET).upload(path, blob, { contentType: blob.type, upsert: true });
                    if (error) { console.warn('[Cloud] media upload failed:', error.message); return node; }
                    const { data } = supabaseClient.storage.from(CLOUD_BUCKET).getPublicUrl(path);
                    changed = true;
                    return data.publicUrl;
                } catch (e) { console.warn('[Cloud] media upload error:', e); return node; }
            }
            return node;
        }
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) node[i] = await walk(node[i]);
            return node;
        }
        if (node && typeof node === 'object') {
            for (const k of Object.keys(node)) node[k] = await walk(node[k]);
            return node;
        }
        return node;
    }
    const out = await walk(value);
    return { value: out, changed };
}

// The browser keeps only ~5 MB per site. Photos saved as base64 text (products, profiles, gallery...)
// eat that quickly, and then ANY save fails -- even a tiny one like adding a video.
function describeStorageUsage() {
    const rows = [];
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        rows.push([k, (localStorage.getItem(k) || '').length * 2]);
    }
    rows.sort((a, b) => b[1] - a[1]);
    const total = rows.reduce((n, r) => n + r[1], 0);
    return { total, top: rows.slice(0, 3).map(r => `${r[0]} ${(r[1] / 1048576).toFixed(1)} MB`).join(', ') };
}

// Moves every embedded image/video (anything over ~20 KB) into cloud storage and keeps only its link.
async function freeBrowserStorage() {
    if (typeof supabaseClient === 'undefined' || !supabaseClient) return false;
    let freed = false;
    for (const key of CLOUD_SYNC_KEYS) {
        const raw = localStorage.getItem(key);
        if (!raw || raw.length < 40000) continue;
        const local = cloudParse(raw);
        if (local === null) continue;
        const media = await cloudExternalizeMedia(local, 20 * 1024);
        if (media.changed) {
            cloudWriteLocal(key, media.value);
            freed = true;
        }
    }
    if (freed) { cloudApplyToState(); cloudRerender(); }
    return freed;
}

async function cloudPush(key) {
    if (!supabaseClient || !cloud.ready) return;
    if (cloud.pushing[key]) { cloudQueuePush(key); return; }
    cloud.pushing[key] = true;
    try {
        for (let attempt = 0; attempt < 4; attempt++) {
            const { data: row, error: readErr } = await supabaseClient
                .from(CLOUD_TABLE).select('value,version').eq('key', key).maybeSingle();
            if (readErr) { cloudWarn(readErr); return; }

            const rawBeforePush = localStorage.getItem(key);
            let local = cloudParse(rawBeforePush);
            if (local === null) return;

            const media = await cloudExternalizeMedia(local);
            local = media.value;

            let toWrite = local;
            if (row && cloudIsIdArray(local) && cloudIsIdArray(row.value)) {
                toWrite = cloudMergeById(row.value, local, cloud.deleted[key], key);
            }
            const payload = cloudStripSecrets(key, toWrite);

            let newVersion = null;
            if (!row) {
                const { error } = await supabaseClient.from(CLOUD_TABLE).insert({ key, value: payload, version: 1 });
                if (!error) newVersion = 1;
                else if (error.code !== '23505') { cloudWarn(error); return; }
            } else {
                const { data: upd, error } = await supabaseClient.from(CLOUD_TABLE)
                    .update({ value: payload, version: row.version + 1, updated_at: new Date().toISOString() })
                    .eq('key', key).eq('version', row.version).select('version');
                if (error) { cloudWarn(error); return; }
                if (upd && upd.length) newVersion = upd[0].version;
            }
            if (newVersion === null) continue; // someone else wrote first — retry with fresh data

            cloud.versions[key] = newVersion;
            cloudSaveVersions();
            // A clear or reimport during an upload must win over the in-flight snapshot.
            if (['ca_tasks', 'ca_customer_folders', 'ca_import_ledger'].includes(key) &&
                localStorage.getItem(key) !== rawBeforePush) {
                cloudQueuePush(key);
                return;
            }
            delete cloud.deleted[key];
            // Keep this device identical to what is now in the cloud (merged items, uploaded media URLs).
            if (media.changed || toWrite !== local) {
                cloudWriteLocal(key, key === 'ca_users' ? cloudStripSecrets(key, toWrite) : toWrite);
                if (key === 'ca_live_locations') {
                    // Positions change every few seconds: only the Map is refreshed, not the whole page.
                    if (typeof refreshLiveMap === 'function') refreshLiveMap();
                } else {
                    cloudApplyToState();
                    cloudRerender();
                }
            }
            return;
        }
    } finally {
        cloud.pushing[key] = false;
    }
}

function cloudWarn(error) {
    console.warn('[Cloud Sync]', error && error.message, error);
    if (typeof showToast === 'function') {
        const reason = (error && (error.message || error.details || error.code)) || 'unknown error';
        showToast('Cloud save failed: ' + reason, 'error', 8000);
    }
}

function cloudWriteLocal(key, value) {
    cloud.applying = true;
    try { window.__rawSetItem(key, JSON.stringify(value)); } finally { cloud.applying = false; }
}

// Copy what is now in localStorage into the live `state` object.
function cloudApplyToState() {
    if (typeof state === 'undefined') return;
    const get = (k, fallback) => { const v = cloudParse(localStorage.getItem(k)); return v === null ? fallback : v; };
    state.users = get('ca_users', state.users);
    state.products = get('ca_products', state.products);
    state.services = get('ca_services', state.services);
    state.allOrders = get('ca_orders', state.allOrders);
    for (const key of ['ca_tasks', 'ca_customer_folders']) {
        const cached = get(key, null);
        if (!cached) continue;
        const clean = withoutClearedArabi(key, cached);
        if (clean !== cached) localStorage.setItem(key, JSON.stringify(clean));
    }
    state.allTasks = get('ca_tasks', state.allTasks);
    if (typeof loadAreas === 'function') state.areas = loadAreas();
    if (typeof loadAboutVideos === 'function') state.aboutVideos = loadAboutVideos();
    if (typeof loadCustomJobs === 'function') state.customJobs = loadCustomJobs();
    if (typeof loadCustomerFolders === 'function') state.customerFolders = loadCustomerFolders();
    state.revenueResetBaseline = Number(localStorage.getItem('ca_revenue_reset_baseline') || 0);
    if (state.currentUser && Array.isArray(state.users)) {
        const fresh = state.users.find(u => u.id === state.currentUser.id);
        state.currentUser = fresh || null;
    }
}

function cloudRerender() {
    const el = document.activeElement;
    if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) { cloud.renderPending = true; return; } // don't interrupt typing
    cloud.renderPending = false;
    try {
        if (typeof renderApp === 'function') renderApp();
        if (typeof navigateTo === 'function' && typeof getCurrentViewId === 'function') navigateTo(typeof getCurrentRoute === 'function' ? getCurrentRoute() : getCurrentViewId(), true);
    } catch (e) { console.warn('[Cloud Sync] re-render failed:', e); }
}

// Download keys that changed in the cloud. `first` = first run on this device.
async function cloudPull(first) {
    if (!supabaseClient) return false;
    const { data: heads, error } = await supabaseClient.from(CLOUD_TABLE).select('key,version');
    if (error) { console.warn('[Cloud Sync] pull failed:', error.message); return false; }

    const remoteKeys = new Set((heads || []).map(h => h.key));
    const stale = (heads || []).filter(h =>
        CLOUD_SYNC_KEYS.includes(h.key) && !cloud.timers[h.key] && !cloud.pushing[h.key] &&
        (cloud.versions[h.key] !== h.version || localStorage.getItem(h.key) === null));

    let changed = false;
    let locChanged = false;
    if (stale.length) {
        const { data: rows, error: rowsErr } = await supabaseClient
            .from(CLOUD_TABLE).select('key,value,version').in('key', stale.map(s => s.key));
        if (rowsErr) { console.warn('[Cloud Sync] pull failed:', rowsErr.message); return false; }
        for (const row of rows || []) {
            if (cloud.timers[row.key] || cloud.pushing[row.key]) continue;
            const localRaw = localStorage.getItem(row.key);
            const local = cloudParse(localRaw);
            const neverSynced = !cloud.versions[row.key];
            let next = row.value;
            let needsPush = false;

            if (row.key === 'ca_users') next = cloudStripSecrets(row.key, next);

            // First time this device meets the cloud: keep items it already had locally (e.g. the admin's old data).
            if (neverSynced && local !== null && cloudIsIdArray(local) && cloudIsIdArray(row.value)) {
                const localOnly = local.filter(i => !row.value.some(r => r.id === i.id));
                const merged = localOnly.concat(row.value);
                needsPush = localOnly.length > 0;
                next = row.key === 'ca_users' ? cloudStripSecrets(row.key, merged) : merged;
            }
            if (row.key === 'ca_import_ledger' && Array.isArray(local) && Array.isArray(next)) {
                const known = new Set(next.map(i => i.id));
                const pending = local.filter(i => (i.id.startsWith('removed-arabi:') || i.id.startsWith('arabi:')) && !known.has(i.id));
                if (pending.length) { next = next.concat(pending); needsPush = true; }
            }
            cloud.versions[row.key] = row.version;
            if (JSON.stringify(next) !== JSON.stringify(local)) {
                cloudWriteLocal(row.key, next);
                if (row.key === 'ca_live_locations') locChanged = true; else changed = true;
            }
            if (needsPush) cloudQueuePush(row.key);
        }
        cloudSaveVersions();
    }

    // Keys that exist on this device but not in the cloud yet -> upload them (first-run seeding).
    if (first) {
        CLOUD_SYNC_KEYS.forEach(k => {
            if (!remoteKeys.has(k) && localStorage.getItem(k) !== null) cloudQueuePush(k);
        });
    }
    if (locChanged && typeof refreshLiveMap === 'function') refreshLiveMap();
    return changed;
}

async function cloudInit() {
    if (!supabaseClient || cloud.initDone) return;
    cloud.initDone = true;
    let changed = false;
    try { changed = await cloudPull(true); } catch (e) { console.warn('[Cloud Sync] init failed:', e); }
    cloud.ready = true;
    Object.keys(cloud.dirty).forEach(k => cloudQueuePush(k));
    cloud.dirty = {};
    if (changed) { cloudApplyToState(); cloudRerender(); }

    setInterval(async () => {
        if (document.hidden) return;
        try {
            const didChange = await cloudPull(false);
            if (didChange) { cloudApplyToState(); cloudRerender(); }
            else if (cloud.renderPending) cloudRerender();
        } catch (e) { /* try again next tick */ }
    }, CLOUD_POLL_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) cloudPull(false).then(c => { if (c) { cloudApplyToState(); cloudRerender(); } }); });
}

function startCloud() {
    if (supabaseClient) cloudInit();
}
if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', () => setTimeout(startCloud, 0));
} else {
    setTimeout(startCloud, 0);
}

// ================= END CLOUD SYNC =================

// Supabase only accepts plain-ASCII emails. Arabic (or other non-ASCII) usernames are turned into a
// safe ASCII address (u + hex of the name), so those accounts can really exist on the server.
function getSupabaseEmail(username) {
    const u = String(username).trim().toLowerCase();
    if (/^[ -~]+$/.test(u)) return `${u}@acsite.local`;
    const hex = Array.from(new TextEncoder().encode(u)).map(b => b.toString(16).padStart(2, '0')).join('');
    return `u${hex}@acsite.local`;
}


const INITIAL_PRODUCTS = [
    { id: 'p1', name: 'Carrier Inverter 2.25 HP Split AC', category: 'Split AC', price: 28500, specs: 'Fast Cooling, Energy Saving, R410A Eco Gas', image: 'https://images.unsplash.com/photo-1626806819282-2c1dc01a5e0c?auto=format&fit=crop&w=600&q=80' },
    { id: 'p2', name: 'Sharp 1.5 HP Cooling & Heating Inverter', category: 'Split AC', price: 21000, specs: 'Plasma Cluster Technology, Digital Display', image: 'https://images.unsplash.com/photo-1581092160607-ee22621dd758?auto=format&fit=crop&w=600&q=80' },
    { id: 'p3', name: 'LG Dual Inverter Central VRF Unit 5 HP', category: 'Central AC', price: 68000, specs: 'Multi-room air distribution, Heavy Duty', image: 'https://images.unsplash.com/photo-1504384308090-c894fdcc538d?auto=format&fit=crop&w=600&q=80' },
    { id: 'p4', name: 'Fresh Smart Portable AC Unit 1.75 HP', category: 'Portable AC', price: 14500, specs: 'Wheeled mobility, Remote Control', image: 'https://images.unsplash.com/photo-1517646287270-a5a9ca602e5c?auto=format&fit=crop&w=600&q=80' }
];

const INITIAL_TECH_SERVICES = [
    { id: 's1', name: 'Emergency Breakdown Technical Fix', price: 400, desc: 'Diagnostic visit and electrical fault repair for frozen/non-cooling units.' },
    { id: 's2', name: 'Full Freon Gas Refill (R410A / R22)', price: 850, desc: 'Complete pressure check, leak detection, and full gas pressure recharge.' },
    { id: 's3', name: 'Deep Chemical Duct & Coil Wash', price: 500, desc: 'Pressure jet wash, antibacterial filter treatment, and drainage unblocking.' },
    { id: 's4', name: 'Complete AC Dismantle & Re-Installation', price: 1200, desc: 'Professional relocation including copper pipe insulation and testing.' },
    { id: 's5', name: 'Cooling Art Protection Insurance', price: 100, desc: 'Monthly protection plan covering breakdowns, electrical failures and Freon gas leaks — 100 EGP per month for up to two years. Pay via InstaPay or Vodafone Cash.' }
];

// Special option shown ONLY on product orders. When picked, the customer types
// their own place in a text box (repair bookings never show it).
const OTHER_AREA = 'Other Area';

// Default service areas. The head admin / admin can add or remove areas at any
// time from the admin dashboard ("Service Areas" card) — the saved list lives in
// localStorage under 'ca_areas' and replaces these defaults.
const INITIAL_AREAS = [
    { name: 'Faisal', nameAr: 'فيصل' },
    { name: 'Haram', nameAr: 'الهرم' },
    { name: '6th of October', nameAr: '6 أكتوبر' },
    { name: 'Sheikh Zayed', nameAr: 'الشيخ زايد' },
    { name: 'Dokki', nameAr: 'الدقي' },
    { name: 'Mohandessin', nameAr: 'المهندسين' },
    { name: 'Maadi', nameAr: 'المعادي' },
    { name: 'Nasr City', nameAr: 'مدينة نصر' },
    { name: 'Heliopolis', nameAr: 'مصر الجديدة' },
    { name: 'New Cairo', nameAr: 'القاهرة الجديدة' },
    { name: 'Downtown Cairo', nameAr: 'وسط البلد' },
    { name: 'Mokattam', nameAr: 'المقطم' }
];

// true  = customers MUST share their GPS location OR type their address before an order/repair can be placed
// false = location/address is optional
const REQUIRE_LOCATION_SHARE = true;

function loadAreas() {
    try {
        const stored = JSON.parse(localStorage.getItem('ca_areas'));
        if (Array.isArray(stored)) return stored.filter(a => a && a.name);
    } catch (e) { /* fall through to defaults */ }
    return INITIAL_AREAS.map(a => ({ ...a }));
}

// Jobs / departments added by the admin with "Add Job" (on top of the built-in STAFF_CATEGORIES).
function loadCustomJobs() {
    try {
        const stored = JSON.parse(localStorage.getItem('ca_custom_jobs'));
        if (Array.isArray(stored)) return stored.filter(j => j && j.id && j.category && j.en);
    } catch (e) { /* fall through */ }
    return [];
}

function loadAboutVideos() {
    try {
        const stored = JSON.parse(localStorage.getItem('ca_about_videos'));
        if (Array.isArray(stored)) return stored.filter(v => v && v.url);
    } catch (e) { /* no saved videos yet */ }
    return [];
}

const INITIAL_TASKS = [];

const ADMIN_EMAIL = 'moayadahmed922@gmail.com';

// Every ID / serial in the system (customers, orders, repair requests, tasks, chats...) starts with "AC".
// The `prefix` argument is kept so older calls still work, but it no longer shows up in the ID.
function createDateBasedId(prefix) {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    let id;
    let tries = 0;
    do {
        const randomDigits = Array.from({ length: 6 }, () => Math.floor(Math.random() * 10)).join('');
        id = `AC-${year}${month}${day}-${randomDigits}`;
    } while (idAlreadyUsed(id) && ++tries < 50);
    return id;
}

function idAlreadyUsed(id) {
    try {
        return [state.users, state.allOrders, state.allTasks, state.customerFolders, state.customJobs, state.aboutVideos]
            .some(list => Array.isArray(list) && list.some(item => item && item.id === id));
    } catch (e) { return false; }   // state is not ready yet
}

// Older records keep the ID they were saved with (changing it would break their links), but they are
// SHOWN with the AC prefix too, so the whole system reads the same.
function acId(id) {
    return String(id === undefined || id === null ? '' : id).replace(/^(REP|ORD|TSK|USR|CF|CHAT|INS|JOB|IMG|VID|TEST|H)-(?=\d)/, 'AC-');
}

// ---------- Small shared helpers ----------
// Inline English/Arabic picker for messages built in code.
function L(en, ar) {
    return state.currentLang === 'ar' ? ar : en;
}

function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Today's date (YYYY-MM-DD) in the device's LOCAL time zone.
// (toISOString() returns the UTC date, which is wrong for Cairo late at night.)
function getLocalDateString(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

// Formats a stored timestamp (ISO string) as local date + time, e.g. "19 Sep 2026, 6:24 pm".
// Older records that only have a date (YYYY-MM-DD) are shown as a date only.
function formatDateTime(value) {
    if (!value) return 'N/A';
    const locale = state.currentLang === 'ar' ? 'ar-EG' : 'en-GB';
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const [y, m, d] = value.split('-').map(Number);
        return new Date(y, m - 1, d).toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric' });
    }
    const date = new Date(value);
    if (isNaN(date.getTime())) return String(value);
    return date.toLocaleString(locale, { day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
}

// Real Date object for when a task was finished (works for old and new records).
function getTaskCompletionDate(task) {
    if (task.completedAt) return new Date(task.completedAt);
    if (task.completedDate) {
        const [y, m, d] = String(task.completedDate).split('-').map(Number);
        return new Date(y, m - 1, d);
    }
    return null;
}

function buildMapsUrl(coords) {
    if (!coords || typeof coords.lat !== 'number' || typeof coords.lng !== 'number') return '';
    return `https://www.google.com/maps/search/?api=1&query=${coords.lat},${coords.lng}`;
}

function renderMapLink(coords) {
    const url = buildMapsUrl(coords);
    if (!url) return '';
    return `<a href="${url}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 mt-1 text-[10px] font-extrabold uppercase text-sky-600 dark:text-sky-400 hover:underline"><i class="fa-solid fa-location-dot"></i> ${L('Open in Maps', 'فتح الخريطة')}</a>`;
}

// ---------- "Late" = an Open task (unassigned, or assigned but not yet accepted
// by the technician) that has been waiting more than 4 hours ----------
const LATE_AFTER_MS = 4 * 60 * 60 * 1000;

// Short "how long ago" chip (e.g. "2h ago", "3d ago") used on the technician
// home cards so the oldest-first ordering is visible, not just implied.
function formatElapsed(date) {
    if (!date) return '';
    const ms = Date.now() - date.getTime();
    if (ms < 0) return '';
    const mins = Math.floor(ms / 60000);
    if (mins < 1) return L('Just now', 'الآن');
    if (mins < 60) return L(`${mins}m ago`, `منذ ${mins} د`);
    const hours = Math.floor(mins / 60);
    if (hours < 24) return L(`${hours}h ago`, `منذ ${hours} س`);
    const days = Math.floor(hours / 24);
    return L(`${days}d ago`, `منذ ${days} يوم`);
}
let taskBoardSignature = ''; // counters + open-task count shown at the last render

// ---------- Job phases (repair chain) ----------
// repair   = technician working in place (customer's location)
// replace  = a piece is needed -> new task for another technician
// withdraw = unit is taken away -> new task to pick it up
// return   = repaired unit goes back to the customer
const PHASE_LABELS = {
    repair: ['Repair (In Place)', 'صيانة في الموقع'],
    replace: ['Replace Piece', 'استبدال قطعة'],
    withdraw: ['Withdraw – Get It', 'سحب الوحدة – استلامها'],
    workshop: ['Fix in Workshop', 'إصلاح في الورشة'],
    return: ['Need to Get It Back', 'بحاجة لاستلامها'],
    unit: ['New Unit Order', 'طلب وحدة جديدة']
};
// Which phases a technician can send the job to from the current one.
// First step (repair): Done (finished) OR replace (assigned to a new tech, ends with Done)
// OR withdraw. Withdraw chain: withdraw -> workshop -> return, each hand-off
// returns an unassigned task to the board; the return step ends with Done.
const PHASE_NEXT = { repair: ['replace', 'withdraw'], withdraw: ['workshop'], workshop: ['return'] };

function getTaskPhase(task) {
    return task.phase || (task.orderType === 'Tech Fix Service' ? 'repair' : 'unit');
}

function getPhaseLabel(phase) {
    const p = PHASE_LABELS[phase] || PHASE_LABELS.repair;
    return L(p[0], p[1]);
}

const TASK_COUNTERS = [
    { key: 'unassigned', en: 'Not Assigned', ar: 'غير معيّن', color: 'text-yellow-500', icon: 'fa-user-clock', match: t => isTaskUnassigned(t) },
    { key: 'awaiting', en: 'Assigned but Not Accepted', ar: 'معيّنة – لم تُقبل بعد', color: 'text-orange-500', icon: 'fa-hourglass-half', match: t => !isTaskUnassigned(t) && t.status === 'Open' && !t.delay },
    { key: 'late', en: 'Late', ar: 'متأخر', color: 'text-red-500', icon: 'fa-triangle-exclamation', match: t => isTaskLate(t) },
    // One counter for both: a fix on hold (delayed) and a fix whose delay date has come (returned).
    { key: 'delayed', en: 'Delayed & Returned Fixes', ar: 'إصلاحات مؤجلة وعائدة', color: 'text-fuchsia-500', icon: 'fa-calendar-xmark', match: t => !!getDelayState(t) },
    { key: 'replace', en: 'Replace Piece', ar: 'استبدال قطعة', color: 'text-rose-500', icon: 'fa-gears', match: t => getTaskPhase(t) === 'replace' },
    { key: 'workshop', en: 'Fix in Workshop', ar: 'إصلاح في الورشة', color: 'text-violet-500', icon: 'fa-industry', match: t => getTaskPhase(t) === 'workshop' },
    { key: 'withdraw', en: 'Withdraw Get It', ar: 'سحب – استلام', color: 'text-amber-600', icon: 'fa-truck-ramp-box', match: t => getTaskPhase(t) === 'withdraw' },
    { key: 'getBack', en: 'Get Back', ar: 'إرجاع الوحدة', color: 'text-emerald-500', icon: 'fa-truck-fast', match: t => getTaskPhase(t) === 'return' },
    { key: 'units', en: 'Unit Orders', ar: 'طلبات الوحدات', color: 'text-cyan-500', icon: 'fa-box', match: t => getTaskPhase(t) === 'unit' }
];
let activeTaskCounter = null; // which counter's list is open below the counters

// Overview: which technician's card is open (shows that technician's active tasks)
let activeWorkloadTech = null;
function setWorkloadTech(username) {
    activeWorkloadTech = (activeWorkloadTech === username) ? null : username;
    renderAdminDashboard();
}

// Finished Tasks page: which customers to show - all | ours (our own customers) | arabi
let finishedSourceFilter = 'all';
function setFinishedSource(key) {
    finishedSourceFilter = key;
    const sel = document.getElementById('adminOrderUserFilter');
    if (sel) sel.value = 'all';          // a customer picked earlier may not belong to the new group
    renderAdminDashboard();
}

// Appliance is independent of job phase and the existing order/payment type.
const APPLIANCES = {
    ac: ['Air conditioner', 'تكييف'],
    fridge: ['Fridge', 'ثلاجة'],
    washer: ['Washer', 'غسالة'],
    heater: ['Heater', 'سخان'],
    freezer: ['Freezer', 'ديب فريزر'],
    cooler: ['Water cooler', 'مبرد مياه']
};

function applianceOf(job) {
    if (Object.hasOwn(APPLIANCES, job.appliance)) return job.appliance;
    const product = String(job.productType || '').trim();
    const type = String(product || job.servicesType || job.arabiServiceType || '').trim().toLowerCase().replace(/[-_]+/g, ' ');
    if (/freezer|فريزر/.test(type)) return 'freezer';
    if (/fridge|refrigerator|ثلاج|تلاج/.test(type)) return 'fridge';
    if (/\bwasher\b|washing machine|غسال/.test(type)) return 'washer';
    if (/heater|سخان/.test(type)) return 'heater';
    if (/water\s*(cooler|cooling|dispenser)|مبرد\s*(ال)?مي|كولدير/.test(type)) return 'cooler';
    return 'ac';
}

function applianceLabel(key) { return L(...APPLIANCES[key]); }
function isNonAcAppliance(task) { return applianceOf(task) !== 'ac'; }
function applianceBadge(task) {
    return isFixTask(task) ? `<span class="inline-block rounded-lg px-2 py-1 text-xs font-bold bg-teal-50 text-teal-800 dark:bg-teal-950 dark:text-teal-200">${applianceLabel(applianceOf(task))}</span>` : '';
}

function refreshApplianceFilter(id) {
    const select = document.getElementById(id);
    const scope = nonAcView() ? 'non-ac' : 'all';
    if (!select || (select.dataset.lang === state.currentLang && select.dataset.scope === scope)) return;
    const previous = availableAppliances().includes(select.value) ? select.value : '';
    select.dataset.scope = scope;
    select.setAttribute('aria-label', L('Appliance type', 'نوع الجهاز'));
    select.innerHTML = `<option value="">${L('All appliances', 'كل الأجهزة')}</option>` +
        availableAppliances().map(k => `<option value="${k}">${applianceLabel(k)}</option>`).join('');
    select.value = previous;
    select.dataset.lang = state.currentLang;
}

// Match the staff login independently of the displayed name and position.
function limitedExecutive(user) {
    if (!user) return false;
    if (user.jobScope === 'non-ac') return true;
    const matches = name => normalizeIntakeText(String(name || '').normalize('NFKC'))
        .replace(/[\s\p{Cf}]/gu, '') === 'محمدهاشم';
    return (isStaffRole(user.role) && matches(user.username)) ||
        (user.role === 'executive' && matches(user.name));
}

function nonAcView() {
    return limitedExecutive(state.currentUser);
}

// Jobs keep their appliance for their lifetime. Loads/deletions replace the
// array and local insertions change its length. Keep the original job objects.
const scopedLists = new WeakMap();
function dashboardRecords(user, records) {
    if (!limitedExecutive(user)) return records;
    let view = scopedLists.get(records);
    if (!view || view.length !== records.length) {
        view = { length: records.length, rows: records.filter(isNonAcAppliance) };
        scopedLists.set(records, view);
    }
    return view.rows;
}

function availableAppliances() {
    return Object.keys(APPLIANCES).filter(key => key !== 'ac' || !nonAcView());
}

function matchesTaskAppliance(task) {
    if (nonAcView() && !isNonAcAppliance(task)) return false;
    const selected = document.getElementById('taskAppliance')?.value;
    return !selected || applianceOf(task) === selected;
}

function getTasksForCounter(key) {
    const def = TASK_COUNTERS.find(d => d.key === key);
    return def ? state.tasks.filter(t => matchesTaskAppliance(t) && t.status !== 'Done' && def.match(t)) : [];
}

function getTaskCounts() {
    const counts = { open: state.tasks.filter(t => matchesTaskAppliance(t) && t.status !== 'Done').length };
    TASK_COUNTERS.forEach(d => { counts[d.key] = getTasksForCounter(d.key).length; });
    return counts;
}

function getTaskBoardSignature() {
    return JSON.stringify(getTaskCounts());
}

// Click a counter to open its list below; click it again (or Close) to hide it.
function setTaskFilter(key) {
    activeTaskCounter = (activeTaskCounter === key) ? null : key;
    renderAdminDashboard();
}

// What needs a decision right now comes first; the job pipeline (where each job is) sits underneath.
const TASK_COUNTER_TIERS = [
    { key: 'attention', en: 'Needs attention', ar: 'يحتاج انتباه', icon: 'fa-bell', keys: ['unassigned', 'awaiting', 'late', 'delayed'], cols: 'grid-cols-2 lg:grid-cols-4' },
    { key: 'pipeline', en: 'Job pipeline', ar: 'مسار الأعمال', icon: 'fa-diagram-project', keys: ['replace', 'workshop', 'withdraw', 'getBack', 'units'], cols: 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-6', extra: 'area' }
];
const TASK_COUNTER_TONES = { unassigned: 'amber', awaiting: 'orange', late: 'red', delayed: 'fuchsia', replace: 'rose', workshop: 'violet', withdraw: 'amber', getBack: 'emerald', units: 'cyan' };

// ---- Orders by area code: mirrors the "Search by: Area code" filter (no separate selector) ----
const normAreaCode = v => toAsciiDigits(String(v === undefined || v === null ? '' : v)).trim().toLowerCase().replace(/\s+/g, '');

function getAreaCodeJobs() {
    // one entry per order/job: root tasks (Arabi + sheet imports + repairs) and orders that have no task
    const roots = state.tasks.filter(t => !t.parentTaskId && matchesTaskAppliance(t));
    const taskOrderIds = new Set(roots.map(t => t.orderId).filter(Boolean));
    const rows = roots.map(t => {
        const o = t.orderId ? state.orders.find(x => x.id === t.orderId) : null;
        return { code: t.areaCode || (o && o.areaCode) || '', done: t.status === 'Done' };
    });
    state.orders.forEach(o => {
        if (matchesTaskAppliance(o) && !taskOrderIds.has(o.id) && o.areaCode) rows.push({ code: o.areaCode, done: /^(delivered|completed|approved)$/i.test(o.status || '') });
    });
    return rows.filter(r => normAreaCode(r.code));
}

// Same card size as the other counters; shows the count for whatever area code is typed in the search box.
function renderAreaCodeCard(big) {
    const { by, term } = getTaskSearchState();
    const filtering = by === 'area' && !!term;
    const jobs = getAreaCodeJobs();
    const list = filtering ? jobs.filter(j => searchFieldMatches([j.code], 'area', term)) : jobs;
    const done = list.filter(j => j.done).length;
    const label = filtering ? `${L('Orders in area code', 'الطلبات في كود المنطقة')} ${escapeHtml(term)}` : L('Orders · all area codes', 'الطلبات · كل الأكواد');
    return `
        <div data-tone="sky" class="dash-counter dash-area-counter ${big ? 'is-big' : ''} text-start rounded-2xl border ps-5 pe-4 py-4 border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
            <span class="flex items-start justify-between gap-2">
                <span class="text-[11px] font-bold text-slate-400 uppercase leading-snug">${label}</span>
                <i class="fa-solid fa-hashtag text-sky-500 text-sm opacity-80"></i>
            </span>
            <span class="area-count-num block ${big ? 'text-4xl' : 'text-3xl'} font-extrabold mt-2 ${list.length ? 'text-sky-500' : 'text-slate-300 dark:text-slate-600'}" dir="ltr">${list.length}</span>
            <span class="block text-[11px] font-bold text-slate-400 mt-1">${L('Open', 'مفتوح')} ${list.length - done} · ${L('Done', 'منجز')} ${done}</span>
        </div>`;
}

// ---- Technician workload: active tasks per technician/assistant, so the load can be balanced ----
function getTechnicianWorkload() {
    const active = state.tasks.filter(t => matchesTaskAppliance(t) && t.status !== 'Done');
    const rows = state.users.filter(u => u.role === 'technician').map(u => {
        const mine = active.filter(t => isTaskAssignedTo(t, u.username));
        return {
            user: u,
            total: mine.length,
            waiting: mine.filter(t => t.status === 'Open' && !t.delay).length,
            progress: mine.filter(t => t.status === 'In Progress').length,
            late: mine.filter(t => isTaskLate(t)).length,
            delayed: mine.filter(t => !!getDelayState(t)).length
        };
    });
    rows.sort((x, y) => x.total - y.total || String(x.user.name || x.user.username).localeCompare(String(y.user.name || y.user.username)));
    return rows;
}

function renderTechnicianWorkload() {
    const rows = getTechnicianWorkload();
    if (!rows.length) return '';
    const unassigned = state.tasks.filter(t => t.status !== 'Done' && isTaskUnassigned(t)).length;
    const max = Math.max(1, ...rows.map(r => r.total));
    const avg = rows.reduce((n, r) => n + r.total, 0) / rows.length;
    const chip = (n, txt, cls) => n ? `<span class="text-[10px] font-bold ${cls}">${txt} ${n}</span>` : '';
    return `
    <div class="space-y-2">
        <p class="dash-tier-label"><i class="fa-solid fa-scale-balanced"></i>${L('Technician workload', 'حمل العمل على الفنيين')}
            <span class="ms-2 normal-case font-bold text-slate-400">${L('Unassigned', 'غير معيّن')} ${unassigned} · ${L('Average', 'المتوسط')} ${avg.toFixed(1)}</span></p>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            ${rows.map((r, i) => {
                const tone = r.total === 0 ? 'text-emerald-500' : r.total > avg + 1 ? 'text-red-500' : r.total > avg ? 'text-amber-500' : 'text-sky-500';
                const bar = r.total === 0 ? 'bg-emerald-500' : r.total > avg + 1 ? 'bg-red-500' : r.total > avg ? 'bg-amber-500' : 'bg-sky-500';
                const name = escapeHtml(r.user.name || r.user.username);
                const role = isAssistantUser(r.user) ? L('Assistant', 'مساعد') : L('Technician', 'فني');
                const isOpen = activeWorkloadTech === r.user.username;
                return `
                <button type="button" onclick="setWorkloadTech('${escapeHtml(r.user.username)}')" aria-pressed="${isOpen}" title="${L('Show this technician\'s tasks', 'عرض مهام هذا الفني')}"
                    class="text-start w-full rounded-2xl border ${isOpen ? 'border-sky-500 ring-2 ring-sky-400/40 bg-sky-50 dark:bg-sky-950/30' : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'} hover:border-sky-400 transition ps-5 pe-4 py-3">
                    <div class="flex items-center justify-between gap-3">
                        <div class="min-w-0">
                            <p class="text-xs font-extrabold truncate">${name}</p>
                            <p class="text-[10px] text-slate-400 font-bold">${role}${i === 0 ? ' · ' + L('Lightest load', 'الأقل حملاً') : ''}</p>
                        </div>
                        <span class="text-3xl font-extrabold ${tone}" dir="ltr">${r.total}</span>
                    </div>
                    <div class="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 mt-2 overflow-hidden"><div class="h-full ${bar} rounded-full" style="width:${Math.round(r.total / max * 100)}%"></div></div>
                    <div class="flex flex-wrap gap-x-3 mt-2 min-h-[14px]">
                        ${chip(r.waiting, L('Not accepted', 'لم تُقبل'), 'text-orange-500')}
                        ${chip(r.progress, L('In progress', 'قيد التنفيذ'), 'text-sky-500')}
                        ${chip(r.late, L('Late', 'متأخر'), 'text-red-500')}
                        ${chip(r.delayed, L('Delayed', 'مؤجل'), 'text-fuchsia-500')}
                    </div>
                </button>`;
            }).join('')}
        </div>
        ${renderWorkloadTaskList(rows)}
    </div>`;
}

// The tasks behind the number on the clicked technician card
function renderWorkloadTaskList(rows) {
    const row = rows.find(r => r.user.username === activeWorkloadTech);
    if (!row) return '';
    const canManage = !!state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr');
    const technicianUsers = state.users.filter(u => u.role === 'technician');
    const tasks = state.tasks.filter(t => matchesTaskAppliance(t) && t.status !== 'Done' && isTaskAssignedTo(t, row.user.username))
        .sort((a, b) => String(a.createdAt || a.createdDate || '').localeCompare(String(b.createdAt || b.createdDate || '')));
    const name = escapeHtml(row.user.name || row.user.username);
    return `
        <div class="rounded-2xl border border-sky-300 dark:border-sky-800 bg-white dark:bg-slate-900 overflow-hidden shadow-sm">
            <div class="flex items-center justify-between gap-3 px-5 py-3 border-b border-slate-100 dark:border-slate-800 bg-sky-50/60 dark:bg-sky-950/20">
                <h4 class="text-xs font-extrabold uppercase tracking-wide text-slate-600 dark:text-slate-300"><i class="fa-solid fa-list-check text-sky-500 me-1.5"></i>${name} · ${L('Tasks', 'المهام')} (${tasks.length})</h4>
                <button type="button" onclick="setWorkloadTech('${escapeHtml(row.user.username)}')" class="text-[11px] font-bold text-slate-400 hover:text-slate-600 dark:hover:text-white"><i class="fa-solid fa-xmark"></i> ${L('Close', 'إغلاق')}</button>
            </div>
            <div class="overflow-x-auto overflow-y-auto max-h-[60vh] custom-scrollbar">
                <table class="w-full text-left border-collapse text-xs">
                    <thead class="sticky top-0 z-10"><tr class="bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-800 text-slate-400 font-bold uppercase">
                        <th class="p-4 text-center">${L('Job & Problem', 'المهمة والمشكلة')}</th><th class="p-4 text-center">${L('Customer', 'العميل')}</th>
                        <th class="p-4 text-center">${L('Assigned To', 'المسند إليه')}</th><th class="p-4 text-center">${L('Report', 'التقرير')}</th>
                    </tr></thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                        ${tasks.length ? tasks.map(t => buildTaskRow(t, technicianUsers, canManage)).join('') : `<tr><td colspan="4" class="text-center p-6 text-slate-400 font-bold">${L('No active tasks.', 'لا توجد مهام نشطة.')}</td></tr>`}
                    </tbody>
                </table>
            </div>
        </div>`;
}

function renderTaskCounters() {
    const c = getTaskCounts();
    const card = (d, big) => {
        const active = activeTaskCounter === d.key;
        const n = c[d.key];
        return `
        <button type="button" onclick="setTaskFilter('${d.key}')" aria-pressed="${active}" data-tone="${TASK_COUNTER_TONES[d.key] || 'sky'}"
            class="dash-counter ${big ? 'is-big' : ''} ${d.key === 'late' && n ? 'is-alert' : ''} text-start rounded-2xl border ps-5 pe-4 py-4 ${active ? 'is-active border-sky-500 ring-2 ring-sky-400/40 bg-sky-50 dark:bg-sky-950/30' : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'}">
            <span class="flex items-start justify-between gap-2">
                <span class="text-[11px] font-bold text-slate-400 uppercase leading-snug">${L(d.en, d.ar)}</span>
                <i class="fa-solid ${d.icon} ${d.color} text-sm opacity-80"></i>
            </span>
            <span class="block ${big ? 'text-4xl' : 'text-3xl'} font-extrabold mt-2 ${n ? d.color : 'text-slate-300 dark:text-slate-600'}">${n}</span>
        </button>`;
    };
    return TASK_COUNTER_TIERS.map(tier => `
        <div class="space-y-2">
            <p class="dash-tier-label"><i class="fa-solid ${tier.icon}"></i>${L(tier.en, tier.ar)}</p>
            <div class="grid ${tier.cols} gap-3">${tier.keys.map(k => card(TASK_COUNTERS.find(d => d.key === k), tier.key === 'attention')).join('')}${tier.extra === 'area' ? renderAreaCodeCard(false) : ''}</div>
        </div>`).join('');
}

// What the customer/order should show for a task in a given status.

function getOrderStatusForTask(task, taskStatus) {
    const phase = getTaskPhase(task);
    if (taskStatus === 'Done') return 'Delivered';
    if (phase === 'return' || phase === 'withdraw') return 'On The Way';
    if (taskStatus === 'In Progress') return 'In Progress';
    if (phase === 'repair') return 'Inspection Requested';
    if (phase === 'unit') return 'Pending Dispatch';
    return 'In Progress'; // replace / withdraw waiting for a technician still reads as in progress
}

// When the task started waiting: for an unassigned task, since it became unassigned
// (creation, or the last decline); for an assigned-but-not-yet-accepted task, since
// it was assigned to the technician — that's the clock the 4-hour "late" rule uses.
function getTaskWaitingSince(task) {
    const order = task.orderId ? state.orders.find(o => o.id === task.orderId) : null;
    const value = ((task.assignedTo || task.assistantTo) && task.assignedAt)
        ? task.assignedAt
        : (task.unassignedSince || task.createdAt || (order && order.createdAt) || task.createdDate);
    if (!value) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const [y, m, d] = value.split('-').map(Number);
        return new Date(y, m - 1, d);
    }
    const date = new Date(value);
    return isNaN(date.getTime()) ? null : date;
}

// A task counts as "not assigned" when nobody is on it, or the technician on it no longer exists.
function isTaskUnassigned(task) {
    return !(isValidAssignee(task.assignedTo) || isValidAssignee(task.assistantTo));
}

// A task can have a technician (assignedTo) and an assistant (assistantTo) working on it side by side.
// Both see it, both can work on it, and whoever marks it Done closes it for both.
function isValidAssignee(username) {
    return !!username && state.users.some(u => u.username === username && u.role === 'technician');
}

function isAssistantUser(user) {
    return !!user && user.role === 'technician' && user.position === 'assistant';
}

function isPlainTechnician(user) {
    return !!user && user.role === 'technician' && (user.position === 'technician' || !user.position);
}

// ---- Delayed fixes ----
// A technician or assistant can put a fix on hold because of the customer's circumstances.
// task.delay = { until: 'YYYY-MM-DD', reason, by, at }.
// Before that date the fix is "delayed". From that date on it is "returned" (due back)
// until a worker resumes it, accepts it or finishes it.
function isFixTask(task) {
    return getTaskPhase(task) !== 'unit';
}

function getDelayState(task) {
    if (!task.delay || !task.delay.until || task.status === 'Done') return null;
    return task.delay.until > getLocalDateString() ? 'delayed' : 'returned';
}

function isTaskAssignedTo(task, username) {
    return !!username && (task.assignedTo === username || task.assistantTo === username);
}

// "@tech + @assistant" for display
function formatTaskAssignees(task) {
    return [task.assignedTo, task.assistantTo].filter(Boolean).map(u => '@' + u).join(' + ');
}

// Removes orders (and the tasks that belong to them). Used when a customer or order is deleted.
function purgeOrders(shouldRemove) {
    const removed = new Set(state.orders.filter(shouldRemove).map(o => o.id));
    if (!removed.size) return false;
    state.allOrders = state.allOrders.filter(o => !removed.has(o.id));
    state.allTasks = state.allTasks.filter(t => !removed.has(t.orderId));
    return true;
}

// Cleans up leftovers of customers deleted earlier: their orders, and tasks whose order is gone.
function purgeOrphans() {
    if (nonAcView()) return false;
    const names = new Set(state.users.map(u => u.username.toLowerCase()));
    let changed = purgeOrders(o => o.username && !names.has(String(o.username).toLowerCase()));
    const ids = new Set(state.orders.map(o => o.id));
    const before = state.tasks.length;
    state.allTasks = state.allTasks.filter(t => !t.orderId || ids.has(t.orderId));
    return changed || state.tasks.length !== before;
}

function isTaskLate(task) {
    // Once a technician has accepted it (In Progress) or it's Done, it's never "late" —
    // only a task still sitting Open (unassigned, or assigned but not accepted yet)
    // past the 4-hour window turns late/red.
    if (task.status !== 'Open' || task.delay) return false;
    const since = getTaskWaitingSince(task);
    return !!since && (Date.now() - since.getTime()) > LATE_AFTER_MS;
}

// Runs every few seconds: re-draws the admin task board only when a task has just become late.
function checkLateTasks() {
    if (!state.currentUser || getCurrentViewId() !== 'admin-dashboard') return;
    if (!isTopAdmin(state.currentUser.role) && state.currentUser.role !== 'hr') return;
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    if (getTaskBoardSignature() !== taskBoardSignature) renderAdminDashboard();
}

// Where the job is: area name + GPS pin. Falls back to the linked order for
// older tasks that were created before the pin was copied onto the task.
function getTaskLocation(task) {
    const order = task.orderId ? state.orders.find(o => o.id === task.orderId) : null;
    return {
        label: order ? (order.location || '') : '',
        coords: task.locationCoords || (order && order.locationCoords) || null
    };
}

// Finance: only explicitly accepted payments contribute to the dashboard revenue.
// A recorded repair amount is NOT revenue until it has been approved in Payments.
function getApprovedRepairAmount(task) {
    return task && task.status === 'Done' && task.orderType === 'Tech Fix Service' && task.paymentStatus === 'approved'
        ? Math.max(0, Number(task.amountReceived) || 0) : 0;
}

function getCollectedAmount(order) {
    return state.tasks
        .filter(t => t.orderId === order.id)
        .reduce((sum, t) => sum + getApprovedRepairAmount(t), 0);
}

function getOrderRevenue(order) {
    if (order.type === 'Insurance') return order.status === 'Approved' ? Math.max(0, Number(order.amount) || 0) : 0;
    // Repairs are represented by their approved task payments. A separate order payment
    // only counts when that order itself has an explicit approval.
    const approvedOrderPayment = order.paymentStatus === 'approved' ? Math.max(0, Number(order.amount) || 0) : 0;
    return approvedOrderPayment + (order.type === 'Tech Fix Service' ? getCollectedAmount(order) : 0);
}

function getArabiCollectedAmount() {
    return state.tasks
        .filter(t => t.source === 'arabi')
        .reduce((sum, t) => sum + getApprovedRepairAmount(t), 0);
}

function getSheetCollectedAmount() {
    return state.tasks
        .filter(t => t.source === 'sheet')
        .reduce((sum, t) => sum + getApprovedRepairAmount(t), 0);
}

// Staff manually confirming an insurance month as paid is also an acceptance event.
// Exclude calendar entries created from customer-submitted insurance orders: the
// related Approved order is already counted above, so it must never count twice.
function getManualInsurancePayments() {
    if (nonAcView()) return [];
    const folders = Array.isArray(state.customerFolders) ? state.customerFolders : [];
    const users = new Map(state.users.map(u => [String(u.username || '').toLowerCase(), u]));
    const entries = [];
    folders.forEach(folder => {
        Object.entries((folder.insurance && folder.insurance.payments) || {}).forEach(([month, p]) => {
            if (!p || p.paid !== true || p.via === 'customer') return;
            const staff = users.get(String(p.by || '').toLowerCase());
            // Entries without an identifiable staff acceptance are not silently
            // classified as approved money.
            if (!staff || !isStaffRole(staff.role)) return;
            entries.push({ month, by: p.by, role: staff.role, folderId: folder.id, customer: folder.name || folder.phone || '', paidAt: p.paidAt || p.updatedAt || '', amount: Math.max(0, Number(p.amount) || Number(folder.insurance.amount) || 0) });
        });
    });
    return entries;
}

// Auditable, already-approved receipts handled by Customer Services. The source of
// truth remains the orders/tasks/insurance calendar; no duplicate cash ledger is created.
// A customer insurance order generates a calendar marker via='customer', which is NOT
// counted again as a manual insurance receipt.
function getCSAcceptedReceipts() {
    const cs = new Set(state.users.filter(u => u.role === 'hr').map(u => String(u.username || '').toLowerCase()));
    const who = username => cs.has(String(username || '').toLowerCase());
    const amount = item => Math.max(0, Number(item && item.amount) || 0);
    const receipts = [];
    state.orders.forEach(o => {
        if (o.type === 'Insurance' && o.status === 'Approved' && who(o.approvedBy)) {
            receipts.push({ id: 'insurance:' + o.id, by: o.approvedBy, kind: 'insurance', customer: o.username || o.customerName || '',
                amount: amount(o), at: o.approvedAt || o.date || '', note: o.insuranceMonth || o.itemTitle || '' });
        } else if (o.type !== 'Insurance' && o.type !== 'Tech Fix Service' && o.paymentStatus === 'approved' && who(o.paymentDecidedBy)) {
            receipts.push({ id: 'buy:' + o.id, by: o.paymentDecidedBy, kind: 'buy', customer: o.customerName || o.username || '',
                amount: amount(o), at: o.paymentDecidedAt || o.date || '', note: o.itemTitle || '' });
        }
    });
    state.tasks.forEach(t => {
        if (t.status === 'Done' && t.orderType === 'Tech Fix Service' && t.paymentStatus === 'approved' && who(t.paymentDecidedBy)) {
            receipts.push({ id: 'fix:' + t.id, by: t.paymentDecidedBy, kind: 'fix', customer: t.customerName || '',
                amount: Math.max(0, Number(t.amountReceived) || 0), at: t.paymentDecidedAt || t.completedDate || '', note: t.title || '' });
        }
    });
    getManualInsurancePayments().filter(p => p.role === 'hr').forEach(p => {
        receipts.push({ id: 'manual-insurance:' + p.folderId + ':' + p.month, by: p.by, kind: 'manual-insurance',
            customer: p.customer || '', amount: p.amount, at: p.paidAt || '', note: p.month });
    });
    return receipts.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}
function getCSAcceptedMoney() {
    return getCSAcceptedReceipts().reduce((sum, p) => sum + p.amount, 0);
}

function getAllRevenue() {
    return state.orders.reduce((sum, o) => sum + getOrderRevenue(o), 0)
        + getArabiCollectedAmount() + getSheetCollectedAmount()
        + getManualInsurancePayments().reduce((sum, p) => sum + p.amount, 0);
}

// "Received from customer" line for a finished repair (unit orders don't collect money on site).
function renderReceivedLine(task) {
    if (task.orderType !== 'Tech Fix Service') return '';
    if (task.status !== 'Done' || task.amountReceived === undefined || task.amountReceived === null) return '';
    const method = task.paymentMethod ? ` ${L('via', 'عبر')} ${task.paymentMethod === 'Cash' ? L('Cash', 'نقدي') : task.paymentMethod}` : '';
    return `<span class="block text-[10px] font-bold text-emerald-600 dark:text-emerald-400 mt-1">${L('Received from customer', 'المبلغ المستلم من العميل')}: ${Number(task.amountReceived).toLocaleString()} EGP${method}</span>`;
}

// Read-only star row (supports half stars, used for averages).
function renderStarRow(value, sizeClass = 'text-sm') {
    let html = '';
    for (let i = 1; i <= 5; i++) {
        let icon = 'fa-regular fa-star text-slate-300 dark:text-slate-600';
        if (value >= i - 0.25) icon = 'fa-solid fa-star text-amber-400';
        else if (value >= i - 0.75) icon = 'fa-solid fa-star-half-stroke text-amber-400';
        html += `<i class="${icon}"></i>`;
    }
    return `<span class="inline-flex gap-0.5 ${sizeClass}">${html}</span>`;
}

function getRoleLabel(role) {
    if (state.currentLang === 'ar') {
        if (role === 'executive') return 'المدير التنفيذي';
        if (role === 'head-admin') return 'المسؤول الرئيسي';
        if (role === 'admin') return 'مسؤول';
        if (role === 'hr') return 'خدمة العملاء';
        if (role === 'technician') return 'فني صيانة';
        return 'عميل';
    }
    if (role === 'executive') return 'Executive Director';
    if (role === 'head-admin') return 'Head Admin';
    if (role === 'admin') return 'Admin';
    if (role === 'hr') return 'Customer Services';
    if (role === 'technician') return 'Technician';
    return 'Customer';
}

// Job title used specifically for the "Who Are We" hierarchy dump
function getHierarchyJobTitle(role) {
    if (state.currentLang === 'ar') {
        if (role === 'executive') return 'المدير التنفيذي';
        if (role === 'head-admin') return 'رئيس الهيكل';
        if (role === 'hr') return 'خدمة العملاء';
        if (role === 'technician') return 'فني صيانة';
        if (role === 'admin') return 'مسؤول';
        return 'عميل';
    }
    if (role === 'executive') return 'Executive Director';
    if (role === 'head-admin') return 'Head';
    if (role === 'hr') return 'Customer Services';
    if (role === 'technician') return 'Technician';
    if (role === 'admin') return 'Admin';
    return 'Customer';
}

// Any account that is part of the internal staff/management structure
function isStaffRole(role) {
    return role === 'head-admin' || role === 'executive' || role === 'admin' || role === 'hr' || role === 'technician';
}

// Payments can also be accepted by Customer Services ('hr'), with staff attribution.
function canAcceptPayments() {
    return !!state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr');
}

// Top-level management: the Admin (head-admin) and the Executive Director work side by side and
// share the same access and visibility across the whole website.
function isTopAdmin(role) {
    return role === 'head-admin' || role === 'executive';
}

// ---- Employee categories & positions (used by the "Add Employee" form) ----
// Each category maps to one permission role, so the existing access rules keep working:
//   Technical        -> role 'technician' (technician workspace & task assignment)
//   Customer Service -> role 'hr'         (customer chats, task board, customer log)
// The exact job title is saved on the account as `position`.
const STAFF_CATEGORIES = {
    'technical': {
        role: 'technician',
        en: 'Technical', ar: 'الفريق الفني',
        positions: [
            { key: 'technical-manager', en: 'Technical Manager', ar: 'مدير فني' },
            { key: 'area-supervisor', en: 'Area Supervisor', ar: 'مشرف منطقة' },
            { key: 'technician', en: 'Technician', ar: 'فني صيانة' },
            { key: 'assistant', en: 'Assistant', ar: 'مساعد' }
        ]
    },
    'customer-service': {
        role: 'hr',
        en: 'Customer Service', ar: 'خدمة العملاء',
        positions: [
            { key: 'administrative-manager', en: 'Administrative Manager', ar: 'مدير إداري' },
            { key: 'customer-service-representative', en: 'Customer Service Representative', ar: 'ممثل خدمة العملاء' },
            { key: 'financial-manager', en: 'Financial Manager', ar: 'مدير مالي' },
            { key: 'accountant', en: 'Accountant', ar: 'محاسب' }
        ]
    },
    // Office departments. They use the existing 'admin' role (staff login, no customer data).
    'store': {
        role: 'admin',
        en: 'Store', ar: 'المخزن',
        positions: [
            { key: 'store-administrator', en: 'Administrator', ar: 'مسؤول' },
            { key: 'store-assistant', en: 'Assistant', ar: 'مساعد' }
        ]
    },
    'purchases': {
        role: 'admin',
        en: 'Purchases', ar: 'المشتريات',
        positions: [
            { key: 'purchases-manager', en: 'Manager', ar: 'مدير' },
            { key: 'purchases-assistant', en: 'Assistant', ar: 'مساعد' }
        ]
    },
    'quality': {
        role: 'admin',
        en: 'Quality', ar: 'الجودة',
        positions: [
            { key: 'quality-quality', en: 'Quality', ar: 'جودة' },
            { key: 'quality-supervisor', en: 'Supervisor', ar: 'مشرف' }
        ]
    }
};

// Built-in categories + the jobs the admin added with "Add Job".
function getStaffCategories() {
    const all = {};
    Object.keys(STAFF_CATEGORIES).forEach(k => {
        all[k] = { ...STAFF_CATEGORIES[k], positions: STAFF_CATEGORIES[k].positions.slice() };
    });
    (state.customJobs || []).forEach(j => {
        if (!all[j.category]) {
            all[j.category] = {
                role: 'admin',
                en: j.categoryEn || j.category,
                ar: j.categoryAr || j.categoryEn || j.category,
                positions: [],
                custom: true
            };
        }
        all[j.category].positions.push({ key: j.key, en: j.en, ar: j.ar || j.en, jobId: j.id });
    });
    return all;
}

// Which category an employee belongs to (older accounts have no saved category).
function getUserCategoryKey(user) {
    if (!user) return null;
    if (user.role === 'executive') return 'executive';
    const cats = getStaffCategories();
    if (user.category && cats[user.category]) return user.category;
    return Object.keys(cats).find(k => cats[k].role === user.role && cats[k].positions.some(p => p.key === user.position)) || null;
}

// The job title shown for an employee (falls back to the generic role label for older accounts
// that were created before positions existed).
function getPositionLabel(user) {
    if (!user) return getRoleLabel('customer');
    if (user.role === 'executive') return getRoleLabel('executive');
    const ar = state.currentLang === 'ar';
    const catKey = getUserCategoryKey(user);
    const cat = catKey && getStaffCategories()[catKey];
    const pos = cat && cat.positions.find(p => p.key === user.position);
    if (pos) {
        const posName = ar ? pos.ar : pos.en;
        return `${ar ? cat.ar : cat.en} – ${posName}`;
    }
    return getRoleLabel(user.role);
}

function getAdminUsers() {
    return state.users.filter(user => isStaffRole(user.role));
}

function getAssignabledAdmins() {
    return state.users.filter(user => user.role === 'admin' || user.role === 'hr' || user.role === 'technician');
}

function getCurrentUserId() {
    if (state.currentUser && state.currentUser.id) {
        return state.currentUser.id;
    }
    if (state.currentUser && state.currentUser.username) {
        const found = state.users.find(u => u.username && u.username.toLowerCase() === state.currentUser.username.toLowerCase());
        if (found && found.id) {
            state.currentUser.id = found.id;
            saveState();
            return found.id;
        }
    }
    return 'USR-GUEST';
}

// SILENT BACKGROUND ADMIN NOTIFICATION DISPATCH
// No customer-facing toasts are displayed here.
// Dispatches via EmailJS (if configured), FormSubmit AJAX API, and
// dynamic hidden iframe POST (ensures delivery even when browsed via file://)
async function sendAutomatedAdminNotification(order) {
    const userId = order.userId || getCurrentUserId();
    const unitOrdered = order.itemTitle || 'N/A';
    const location = order.location || 'N/A';
    const customerName = order.customerName || order.username || 'Valued Customer';
    const customerUsername = order.username ? `@${order.username}` : 'N/A';
    const isRepair = order.type === 'Tech Fix Service';

    const subject = isRepair
        ? `🛠️ New Repair Booking: ${unitOrdered} (Location: ${location})`
        : `🚨 Purchase Confirmed: ${unitOrdered} (User: ${userId})`;

    // Structured payload
    const payload = {
        _subject: subject,
        _template: "table",
        _captcha: "false",
        "Notification Type": isRepair ? "Repair Booking Request" : (order.type || "Product Order Confirmation"),
        "User ID": userId,
        "Customer Username": customerUsername,
        "Customer Full Name": customerName,
        "Unit / Service": unitOrdered,
        "Service / Delivery Location": location,
        "Shared GPS Location": order.locationCoords ? buildMapsUrl(order.locationCoords) : 'Not shared',
        "Order ID": order.id,
        "Order Type": order.type || 'Product Order',
        "Total Amount": order.amount ? `${Number(order.amount).toLocaleString()} EGP` : 'Inspection / Free Quote',
        "Payment Method & Reference": order.gateway || 'Pending Payment',
        "Customer Contact Phone": order.customerContactPhone || 'Not provided',
        "Customer WhatsApp": order.customerWhatsApp || 'Not provided',
        "Order Date": order.date || getLocalDateString(),
        "Timestamp": new Date().toLocaleString()
    };

    console.log('[CoolingArt] Sending automated admin notification:', ADMIN_EMAIL, payload);

    let sentViaEmailJs = false;

    // 1. Optional EmailJS dispatch
    try {
        const emailjsConfig = JSON.parse(localStorage.getItem('ca_emailjs_config') || 'null');
        if (window.emailjs && emailjsConfig && emailjsConfig.serviceId && emailjsConfig.templateId && emailjsConfig.publicKey) {
            emailjs.init(emailjsConfig.publicKey);
            await emailjs.send(emailjsConfig.serviceId, emailjsConfig.templateId, {
                to_email: ADMIN_EMAIL,
                subject: subject,
                user_id: userId,
                unit_ordered: unitOrdered,
                location: location,
                map_link: order.locationCoords ? buildMapsUrl(order.locationCoords) : '',
                customer_name: customerName,
                customer_username: customerUsername,
                order_id: order.id,
                amount: order.amount ? `${Number(order.amount).toLocaleString()} EGP` : 'Inspection / Quote',
                gateway: order.gateway || '',
                phone: order.customerContactPhone || '',
                whatsapp: order.customerWhatsApp || '',
                date: order.date || ''
            });
            sentViaEmailJs = true;
            console.log('[CoolingArt] Automated email dispatched via EmailJS.');
        }
    } catch (e) {
        console.warn('[CoolingArt] EmailJS dispatch skipped or error:', e);
    }

    // 2. FormSubmit AJAX API (active on web servers / http / https)
    if (!sentViaEmailJs) {
        try {
            const response = await fetch(`https://formsubmit.co/ajax/${ADMIN_EMAIL}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json'
                },
                body: JSON.stringify(payload)
            });
            const data = await response.json().catch(() => null);
            console.log('[CoolingArt] FormSubmit AJAX response:', data);
        } catch (err) {
            console.warn('[CoolingArt] FormSubmit AJAX request bypassed or failed (expected on file:// url):', err);
        }

        // 3. FormSubmit Silent Hidden Form Post (works across file:// and all origins)
        try {
            dispatchHiddenFormSubmit(ADMIN_EMAIL, payload);
        } catch (e) {
            console.warn('[CoolingArt] Hidden form dispatch fallback error:', e);
        }
    }
}

// Fallback hidden form dispatcher: posts payload to FormSubmit through hidden iframe
// to bypass browser CORS / file:// fetch origin barriers
function dispatchHiddenFormSubmit(toEmail, payload) {
    let iframe = document.getElementById('coolingart_email_frame');
    if (!iframe) {
        iframe = document.createElement('iframe');
        iframe.name = 'coolingart_email_frame';
        iframe.id = 'coolingart_email_frame';
        iframe.style.display = 'none';
        document.body.appendChild(iframe);
    }

    const form = document.createElement('form');
    form.method = 'POST';
    form.action = `https://formsubmit.co/${toEmail}`;
    form.target = 'coolingart_email_frame';
    form.style.display = 'none';

    for (const [key, value] of Object.entries(payload)) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = key;
        input.value = typeof value === 'object' ? JSON.stringify(value) : String(value);
        form.appendChild(input);
    }

    document.body.appendChild(form);
    form.submit();
    setTimeout(() => {
        if (form.parentNode) form.parentNode.removeChild(form);
    }, 2500);
    console.log('[CoolingArt] Hidden form dispatch successfully posted to FormSubmit.');
}

async function testAdminEmailDelivery() {
    showToast(state.currentLang === 'ar' ? 'جاري إرسال بريد تجريبي للإدارة...' : 'Sending test email to admin...', 'info');
    const testOrder = {
        id: createDateBasedId('TEST'),
        itemTitle: 'Test AC Unit Diagnostic Visit',
        location: 'Dokki',
        amount: 0,
        type: 'Tech Fix Service',
        gateway: 'On-Site Diagnostic',
        username: state.currentUser ? state.currentUser.username : 'admin',
        customerName: state.currentUser ? state.currentUser.name : 'System Admin',
        customerContactPhone: state.currentUser ? state.currentUser.contactPhone : '01012345678',
        customerWhatsApp: state.currentUser ? state.currentUser.whatsapp : '01012345678',
        date: getLocalDateString()
    };
    await sendAutomatedAdminNotification(testOrder);
    showToast(state.currentLang === 'ar'
        ? `تم إرسال الإشعار إلى ${ADMIN_EMAIL}! تفقّد بريدك (ورابط التفعيل إن كان أول استخدام).`
        : `Notification sent to ${ADMIN_EMAIL}! Check your inbox (and activation link if first time).`, 'success');
}

function notifyAdminAboutOrder(order) {
    // Non-blocking automated background delivery
    sendAutomatedAdminNotification(order);
}
// NOTE: Customer Services and Technician staff are NO LONGER hardcoded here. The head admin creates
// those accounts from the admin dashboard ("Create Staff Account") so they are never
// forced through the public customer signup form.
const INITIAL_USERS = [
    { id: 'USR-20260911000001', username: 'admin', role: 'head-admin', name: 'Eng. Ahmed', whatsapp: '+20 100 000 0000', contactPhone: '+20 100 000 0000', joinedDate: '2026-01-01' },
    { id: 'USR-20260911000006', username: 'ahmed', role: 'customer', name: 'Ahmed Hassan', whatsapp: '+20 101 234 5678', contactPhone: '+20 101 234 5678', joinedDate: '2026-08-15' },
    { id: 'USR-20260911000007', username: 'coco', role: 'customer', name: 'Coco', whatsapp: '+20 106 587 6092', contactPhone: '+20 106 587 6092', joinedDate: '2026-09-01' },
    // Without at least one 'hr' (Customer Services) account, the "Chat with CS" bot flow
    // has no one to round-robin-assign to and always reports "no agent available".
    { id: 'USR-20260911000008', username: 'cs1', role: 'hr', name: 'Mona Samir', whatsapp: '+20 111 222 3344', contactPhone: '+20 111 222 3344', joinedDate: '2026-01-05' }
];

const INITIAL_ORDERS = [
    {
        id: 'INS-591',
        date: '2026-09-07',
        userId: 'USR-20260911000007',
        username: 'coco',
        itemTitle: 'Monthly Protection Insurance (#5245)',
        amount: 100,
        type: 'Insurance',
        insurancePaid: '100 EGP / Month',
        gateway: 'Vodafone Cash (Ref: 01065876092)',
        status: 'Active / Verified'
    },
    {
        id: 'ORD-771',
        date: '2026-09-01',
        userId: 'USR-20260911000006',
        username: 'ahmed',
        itemTitle: 'Carrier Inverter 2.25 HP Split AC',
        amount: 28500,
        type: 'Product',
        insurancePaid: 'No',
        gateway: 'Card',
        status: 'Completed'
    },
    {
        id: 'INS-902',
        date: '2026-09-05',
        userId: 'USR-20260911000006',
        username: 'ahmed',
        itemTitle: 'Monthly Unit Protection Insurance',
        amount: 100,
        type: 'Insurance',
        insurancePaid: '100 EGP / Month',
        gateway: 'InstaPay (Ref: INSTA-8821)',
        status: 'Active / Verified'
    }
];

let state = {
    users: JSON.parse(localStorage.getItem('ca_users')) || INITIAL_USERS,
    products: JSON.parse(localStorage.getItem('ca_products')) || INITIAL_PRODUCTS,
    services: JSON.parse(localStorage.getItem('ca_services')) || INITIAL_TECH_SERVICES,
    get orders() { return dashboardRecords(this.currentUser, this.allOrders); },
    allOrders: JSON.parse(localStorage.getItem('ca_orders')) || INITIAL_ORDERS,
    get tasks() { return dashboardRecords(this.currentUser, this.allTasks); },
    allTasks: JSON.parse(localStorage.getItem('ca_tasks')) || INITIAL_TASKS,
    areas: loadAreas(),
    aboutVideos: loadAboutVideos(),
    customJobs: loadCustomJobs(),
    customerFolders: loadCustomerFolders(),
    // The logged-in user is kept per browser TAB (sessionStorage), so signing in
    // as someone else in another tab can never switch the account of this tab on refresh.
    currentUser: null,
    authMode: 'login',
    currentLang: localStorage.getItem('ca_lang') || 'en',
    revenueResetBaseline: Number(localStorage.getItem('ca_revenue_reset_baseline') || 0)
};

// Ensure users have unique IDs
state.users.forEach((u, idx) => {
    if (!u.id) u.id = `AC-20260911` + String(idx + 1).padStart(6, '0');
});
if (state.currentUser && !state.currentUser.id) {
    const matched = state.users.find(u => u.username && u.username.toLowerCase() === state.currentUser.username.toLowerCase());
    state.currentUser.id = matched ? matched.id : createDateBasedId('USR');
}
// Ensure all orders have userId backfilled
state.orders.forEach(o => {
    if (!o.userId && o.username) {
        const u = state.users.find(user => user.username && user.username.toLowerCase() === o.username.toLowerCase());
        if (u && u.id) o.userId = u.id;
    }
});

// Auto update admin name if stored as "System Administrator" in existing local Storage
if (state.currentUser && state.currentUser.role === 'admin' && state.currentUser.name === 'System Administrator') {
    state.currentUser.name = 'System Admin';
}
state.users.forEach(u => {
    if (u.role === 'admin' && u.name === 'System Administrator') {
        u.name = 'System Admin';
    }
});
// Head admin is now "Eng. Ahmed" — rename any browser that still has an old/different
// name stored for the head-admin account (e.g. "System Admin" or a previously edited name).
state.users.forEach(u => {
    if (u.role === 'head-admin' && u.name !== 'Eng. Ahmed') {
        u.name = 'Eng. Ahmed';
    }
});
if (state.currentUser && state.currentUser.role === 'head-admin' && state.currentUser.name !== 'Eng. Ahmed') {
    state.currentUser.name = 'Eng. Ahmed';
}
// Retire legacy password hashes without scheduling a cloud write.
if (state.users.some(u => 'password' in u)) {
    state.users = cloudStripSecrets('ca_users', state.users);
    cloudWriteLocal('ca_users', state.users);
}

// The Insurance page was removed — insurance is now a repair service, so make
// sure the service exists even in browsers that already stored older data.
if (!state.services.some(s => s.id === 's5')) {
    state.services.push({ id: 's5', name: 'Cooling Art Protection Insurance', price: 100, desc: 'Monthly protection plan covering breakdowns, electrical failures and Freon gas leaks — 100 EGP per month for up to two years. Pay via InstaPay or Vodafone Cash.', image: '' });
    saveState();
}

let userToDeleteId = null;

// If the browser's ~5 MB is full, a save throws. Besides reporting it, start moving big images to the
// cloud in the background and save again, so the site heals itself instead of silently losing changes.
function saveState() {
    try {
        saveStateCore();
    } catch (err) {
        if (typeof freeBrowserStorage === 'function') {
            freeBrowserStorage().then(freed => { if (freed) { try { saveStateCore(); } catch (e) { /* still full */ } } }).catch(() => { });
        }
        throw err;
    }
}

function saveStateCore() {
    for (const user of state.users) if (limitedExecutive(user)) user.jobScope = 'non-ac';
    localStorage.setItem('ca_users', JSON.stringify(state.users));
    localStorage.setItem('ca_products', JSON.stringify(state.products));
    localStorage.setItem('ca_services', JSON.stringify(state.services));
    localStorage.setItem('ca_orders', JSON.stringify(state.allOrders));
    localStorage.setItem('ca_tasks', JSON.stringify(state.allTasks));
    localStorage.setItem('ca_areas', JSON.stringify(state.areas));
    localStorage.setItem('ca_about_videos', JSON.stringify(state.aboutVideos || []));
    localStorage.setItem('ca_custom_jobs', JSON.stringify(state.customJobs || []));
    localStorage.setItem('ca_customer_folders', JSON.stringify(state.customerFolders || []));
    try { sessionStorage.setItem('ca_current_user', JSON.stringify(state.currentUser ? { id: state.currentUser.id } : null)); } catch (e) { /* storage unavailable */ }
    localStorage.setItem('ca_revenue_reset_baseline', String(state.revenueResetBaseline || 0));

    // Auto-sync orders to Supabase Database in the background
    debounceSyncOrdersToSupabase();
}

let syncOrdersTimeout = null;
function debounceSyncOrdersToSupabase() {
    if (syncOrdersTimeout) clearTimeout(syncOrdersTimeout);
    syncOrdersTimeout = setTimeout(() => {
        syncOrdersToSupabase(false);
    }, 2000);
}

// Syncs all orders & repair requests to Supabase table "orders_and_services"
async function syncOrdersToSupabase(showNotification = false) {
    if (!supabaseClient) {
        if (showNotification) showToast('Supabase SDK not connected.', 'error');
        return;
    }
    if (!state.orders || state.orders.length === 0) {
        if (showNotification) showToast(L('No orders found to back up.', 'لا توجد طلبات للنسخ الاحتياطي.'), 'info');
        return;
    }
    try {
        const payload = buildOrderRecords();

        const { error } = await supabaseClient
            .from('orders_and_services')
            .upsert(payload, { onConflict: 'id', returning: 'minimal' });

        if (error) {
            console.warn('[Supabase Sync] Error during orders backup:', error.message, error);
            if (showNotification) {
                // Detect RLS / permission errors specifically
                const isRLS = error.message && (error.message.includes('permission denied') || error.code === '42501');
                if (isRLS) {
                    showToast('⚠️ Supabase RLS is blocking the backup. Go to Supabase → Table Editor → orders_and_services → RLS → Disable RLS (or add an INSERT policy for the anon role).', 'error', 8000);
                } else {
                    showToast(`Backup error: ${error.message}`, 'error');
                }
            }
        } else {
            console.log('[Supabase Sync] Successfully backed up orders to Supabase DB table "orders_and_services"');
            if (showNotification) showToast(L(`✅ Backed up ${payload.length} orders to Supabase!`, `✅ تم النسخ الاحتياطي لـ ${payload.length} طلب على Supabase!`), 'success');
        }
    } catch (err) {
        console.warn('[Supabase Sync] Exception during sync:', err);
        if (showNotification) showToast('Supabase connection error. Check console for details.', 'error');
    }
}
window.syncOrdersToSupabase = syncOrdersToSupabase;

// One record per order. Used by the Supabase backup and by the Excel download.
function buildOrderRecords() {
    return state.orders.map(o => {
        const customerUser = state.users.find(u => u.username.toLowerCase() === (o.username || '').toLowerCase());
        const task = state.tasks.find(t => t.orderId === o.id);
        return {
            id: o.id,
            order_ref: o.id,
            status: o.status || 'Pending',
            date: o.date || '',
            type: o.type || 'Product',
            username: o.username || '',
            customer_name: customerUser ? (customerUser.name || o.username) : o.username,
            customer_phone: customerUser ? (customerUser.contactPhone || customerUser.whatsapp || '') : '',
            item_title: o.itemTitle || '',
            amount: o.amount || 0,
            gateway: o.gateway || '',
            location: o.location || '',
            customer_address: o.customerAddress || '',
            assigned_tech: task ? task.assignedTo : '',
            notes: o.notes || '',
            rating: o.customerFeedback ? o.customerFeedback.rating : null,
            feedback: o.customerFeedback ? o.customerFeedback.text : null,
            updated_at: new Date().toISOString()
        };
    });
}

// One documented, language-independent column order for download AND re-import.
// Do not localize these titles: the next spreadsheet must have exactly the same headers.
const SYSTEM_EXCEL_HEADERS = [
    'Order ID', 'Customer Name', 'Building Number', 'Address', 'Product Type',
    'Customer Complain', 'Date', 'Office Notes', 'Call Center Notes',
    'Services Type', 'Has Issue', 'SAP Number', 'Reporting Entity', 'Technician Assigned', 'Area Code'
];
// Arabic version of the same 14 columns (same order). Building number has its own column. The importers recognise these titles too.
const SYSTEM_EXCEL_HEADERS_AR = [
    'رقم الطلب', 'اسم العميل', 'رقم العقار', 'العنوان', 'نوع المنتج',
    'شكوى العميل', 'التاريخ', 'ملاحظات المكتب', 'ملاحظات الكول سنتر',
    'نوع الخدمة', 'هل توجد مشكلة', 'رقم ساب', 'الجهة المبلغة', 'الفني المكلف', 'كود المنطقة'
];
const SYSTEM_EXCEL_WIDTHS = [22, 25, 14, 44, 24, 38, 18, 40, 40, 24, 15, 22, 26, 26, 14];

// Building number and address are separate columns. If no building number was saved,
// a leading number in the address ("12 Street name") is split off into the building column.
function splitBuildingAddress(building, address) {
    let b = String(building || '').trim(), a = String(address || '').trim();
    if (b) {
        // strip the building number if an older merged address still starts with it
        if (a.startsWith(b + ' ')) a = a.slice(b.length).trim();
        return [b, a];
    }
    const m = a.match(/^([0-9\u0660-\u0669]+(?:\s?[-\/]\s?[0-9\u0660-\u0669]+)?[A-Za-z\u0621-\u064A]?)[\s,،.\-]+(\S[\s\S]*)$/);
    return m ? [m[1].trim(), m[2].trim()] : ['', a];
}

function systemOrderExcelRow(o) {
    const task = getLinkedTaskForOrder(o.id);
    const user = state.users.find(u => u.username && u.username.toLowerCase() === String(o.username || '').toLowerCase());
    const isArabi = o.source === 'arabi';
    const techName = task && task.assignedTo
        ? ((state.users.find(u => u.username === task.assignedTo) || {}).name || task.assignedTo)
        : ((task && task.importedTechnicianAssigned) || o.assignedTech || '');
    const [buildingNo, addressOnly] = splitBuildingAddress(o.buildingNumber, isArabi ? (o.arabiAddress || o.customerAddress || '') : (o.customerAddress || ''));
    return [
        isArabi ? (o.arabiOrderId || o.id) : o.id,
        isArabi ? o.customerName : ((user && user.name) || o.customerName || o.username || ''),
        buildingNo,
        addressOnly,
        isArabi ? (o.productType || '') : (o.productType || (o.type === 'Product' ? o.itemTitle : '')),
        isArabi ? (o.customerComplain || o.itemTitle || '') : (o.customerComplain || o.notes || (o.type === 'Tech Fix Service' ? o.itemTitle : '')),
        isArabi ? (o.arabiDate || o.date || '') : (o.date || ''),
        o.officeNotes || '',
        isArabi ? (o.callCenterNotes || '') : (o.callCenterNotes || o.notes || ''),
        isArabi ? (o.arabiServiceType || 'Tech Fix Service') : (o.servicesType || o.type || ''),
        isArabi ? (o.hasIssue || '') : (o.hasIssue || (o.customerFeedback && o.customerFeedback.status === 'Done - Issue Remains' ? 'Yes' : '')),
        o.sapNumber || '',
        o.reportingEntity || '',
        techName,
        o.areaCode || ''
    ].map(v => v === null || v === undefined ? '' : String(v));
}

function makeSystemOrdersWorkbook(orders, filename, lang) {
    makeSystemRowsWorkbook(orders.map(systemOrderExcelRow), filename, lang);
}

function makeSystemRowsWorkbook(rows, filename, lang) {
    if (typeof XLSX === 'undefined') {
        showToast(L('Excel library could not load. Check your internet connection and refresh.', 'تعذر تحميل مكتبة الإكسل. تأكد من الاتصال بالإنترنت وأعد تحميل الصفحة.'), 'error');
        return;
    }
    const isAr = lang !== 'en'; // Arabic by default
    const ws = XLSX.utils.aoa_to_sheet([(isAr ? SYSTEM_EXCEL_HEADERS_AR : SYSTEM_EXCEL_HEADERS)].concat(rows));
    ws['!cols'] = SYSTEM_EXCEL_WIDTHS.map(wch => ({ wch }));
    ws['!autofilter'] = { ref: `A1:O${rows.length + 1}` };
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, isAr ? 'الطلبات والصيانة' : 'Orders & Repairs');
    if (isAr) wb.Workbook = { Views: [{ RTL: true }] }; // Arabic sheet opens right-to-left
    XLSX.writeFile(wb, filename);
    showToast(L(`Downloaded ${rows.length} rows.`, `تم تحميل ${rows.length} صف.`), 'success');
}

// Arabi tasks are projections, NOT extra paid orders: never add them to state.orders/revenue.
function makeArabiOrder(task) {
    const current = getArabiCurrentTask(task);
    return {
        id: task.id, arabiOrderId: task.arabiOrderId || '', source: 'arabi',
        username: 'arabi:' + normalizeIntakeText(task.customerName || '') + '|' + normalizeIntakeText(task.address || ''),
        customerName: task.customerName || '', customerContactPhone: task.phone || '',
        itemTitle: task.fix || task.title || '', customerComplain: task.fix || '',
        type: 'Tech Fix Service', amount: 0, gateway: '',
        status: current.status === 'Done' ? 'Delivered' : current.status === 'In Progress' ? 'In Progress' : 'Pending',
        date: task.arabiDate || task.createdDate || '', createdAt: task.createdAt || '',
        buildingNumber: task.buildingNumber || '',
        areaCode: task.areaCode || '',
        arabiAddress: task.arabiAddress !== undefined ? task.arabiAddress : task.address || '',
        customerAddress: task.address || '', productType: task.productType || '',
        appliance: applianceOf(task),
        officeNotes: task.officeNotes || '', callCenterNotes: task.callCenterNotes || task.notes || '',
        arabiServiceType: task.arabiServiceType || '', hasIssue: task.hasIssue || '',
        sapNumber: task.sapNumber || '', reportingEntity: task.reportingEntity || '',
        notes: task.notes || '',
        assignedTech: current.assignedTo || task.importedTechnicianAssigned || ''
    };
}
function getArabiCurrentTask(root) {
    // A job can be handed off to another technician; show the current/latest assignment.
    const chain = state.tasks.filter(t => t.id === root.id ||
        (t.source === 'arabi' && t.parentTaskId && getArabiRootTaskId(t) === root.id));
    return chain.find(t => t.status !== 'Done') || chain.sort((a,b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || root;
}
function getArabiRootTaskId(task) {
    let cur = task;
    for (let i = 0; i < 12 && cur.parentTaskId; i++) {
        const parent = state.tasks.find(t => t.id === cur.parentTaskId);
        if (!parent) break;
        cur = parent;
    }
    return cur.id;
}
function getAllGlobalOrders() {
    const staffNames = new Set(state.users.filter(u => isStaffRole(u.role)).map(u => String(u.username || '').toLowerCase()));
    const regular = state.orders.filter(o => !staffNames.has(String(o.username || '').toLowerCase()));
    return regular.concat(state.tasks.filter(t => t.source === 'arabi' && !t.parentTaskId).map(makeArabiOrder));
}
function downloadOrdersExcel() {
    if (!canExportExcel()) return;
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    makeSystemOrdersWorkbook(getAllGlobalOrders(), `orders-and-repairs-${getLocalDateString()}.xlsx`);
}
// "YYYY-MM-DD" (local) for a date string or ISO timestamp; '' when it is not a date.
function exportDayKey(v) {
    if (!v) return '';
    const raw = toAsciiDigits(String(v)).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    const dmy = raw.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
    if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    const ymd = raw.match(/^(\d{4})[\/.](\d{1,2})[\/.](\d{1,2})$/);
    if (ymd) return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
    const d = new Date(raw);
    return Number.isFinite(d.getTime()) ? getLocalDateString(d) : '';
}
// No dates picked = everything. With a range, a row with no usable date is left out.
function exportInRange(day, from, to) {
    if (!from && !to) return true;
    if (!day) return false;
    return (!from || day >= from) && (!to || day <= to);
}

// Everything the Finished Tasks page lists (our orders + Arabi requests), filtered by the request date.
function getExportOrders(from, to) {
    return getAllGlobalOrders().filter(o => exportInRange(exportDayKey(o.date) || exportDayKey(o.createdAt), from, to));
}

function canExportExcel() {
    return !!state.currentUser && isTopAdmin(state.currentUser.role); // admin only, not Customer Services
}
function readExportRange() {
    const from = (document.getElementById('exportFromDate') || {}).value || '';
    const to = (document.getElementById('exportToDate') || {}).value || '';
    if (from && to && from > to) {
        showToast(L('"From date" must be before "To date".', 'يجب أن يكون "من تاريخ" قبل "إلى تاريخ".'), 'error');
        return null;
    }
    return { from, to };
}
function rangeFileSuffix(r) {
    return r.from || r.to ? `_${r.from || 'start'}_to_${r.to || 'today'}` : `_${getLocalDateString()}`;
}

function downloadFinishedTasksExcel() {
    if (!canExportExcel()) return;
    const r = readExportRange();
    if (!r) return;
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    const orders = getExportOrders(r.from, r.to);
    if (!orders.length) {
        showToast(L('Nothing found for these dates.', 'لا توجد بيانات في هذه التواريخ.'), 'info');
        return;
    }
    makeSystemOrdersWorkbook(orders, `finished-tasks${rangeFileSuffix(r)}.xlsx`);
}
function downloadArabiExcel() {
    if (!canUseArabi()) return;
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    makeSystemOrdersWorkbook(getArabiTasks().map(makeArabiOrder), `arabi-requests-${getLocalDateString()}.xlsx`);
}
function downloadSystemExcelTemplate() {
    if (!canUseArabi()) return;
    makeSystemOrdersWorkbook([], 'orders-and-repairs-template-ar.xlsx');
}
window.downloadOrdersExcel = downloadOrdersExcel;
window.downloadArabiExcel = downloadArabiExcel;
window.downloadFinishedTasksExcel = downloadFinishedTasksExcel;
window.downloadSystemExcelTemplate = downloadSystemExcelTemplate;


// ================= INTERNATIONALIZATION (i18n) DICTIONARY =================
const TRANSLATIONS = {
    en: {
        nav_home: "Home",
        nav_dashboard: "Dashboard",
        nav_dashboard_text: "Dashboard",
        nav_products: "Products",
        nav_tech_fix: "Repairs",
        nav_insurance: "Insurance",
        nav_payments: "Payments",
        nav_about: "Policies",
        nav_reviews: "Ratings",
        reviews_title: "Ratings & Videos",
        reviews_desc: "What our customers say about us, and a look at how we work.",
        nav_who_are_we: "Who Are We",
        nav_contact: "Contact Us",
        lang_toggle_label: "عربي",
        role_head_admin: "Head Admin",
        role_executive: "Executive Director",
        role_admin: "Admin",
        role_hr: "Customer Services",
        role_technician: "Technician",
        role_customer: "Customer",
        head_badge: "Head",
        hero_tagline: "Egypt's #1 Climate Control Specialists",
        hero_title_1: "Mastering the Art of ",
        hero_title_2: "Pure Cooling.",
        home_svc_products_t: "Premium AC Units",
        home_svc_products_d: "High-efficiency inverter split, central and portable units from trusted brands.",
        home_svc_repairs_t: "Fast Technical Fix",
        home_svc_repairs_d: "Certified engineers for repairs, Freon refills, deep cleaning and re-installation.",
        home_svc_insurance_t: "Protection Insurance",
        home_svc_insurance_d: "Extend your unit's coverage for just EGP 100 a month, for up to two years.",
        home_link_explore: "Explore",
        home_trust_1: "Al-Araby authorized service center",
        home_trust_2: "24-hour emergency repairs",
        home_trust_3: "Pay via InstaPay or Vodafone Cash",
        home_trust_4: "Free seasonal maintenance with insurance",
        hero_desc: "Purchase high-efficiency AC units, request instant technical repairs, and protect your units with our monthly Insurance Protection Plan via InstaPay or Vodafone Cash.",
        btn_explore_ac: "Explore AC Units",
        btn_book_fix: "Book Technical Fix",
        btn_insurance_plan: "Insurance Plan",
        products_title: "Air Conditioning Products",
        products_subtitle: "High performance residential and commercial cooling units",
        search_products_placeholder: "Search AC models...",
        btn_order_unit: "Order Unit",
        price_label: "Price",
        egp_symbol: "EGP",
        tech_fix_title: "Technical Fix & Repair Support",
        tech_fix_subtitle: "Professional maintenance, Freon refills, and emergency repairs by certified Cooling Art engineers",
        btn_book_repair: "Book Repair",
        insurance_title: "Cooling Art Protection Insurance",
        insurance_subtitle: "Protect your AC units against unexpected breakdowns, electrical failures, and Freon gas leaks. Pay your monthly insurance premium instantly using InstaPay or Vodafone Cash.",
        pay_insurance_title: "Pay Monthly Insurance",
        select_gateway: "Select Payment Gateway",
        instapay_desc: "Instant Bank Transfer",
        vodafone_desc: "E-Wallet Transfer",
        instapay_address_label: "InstaPay Address:",
        instapay_address_sub: "Transfer to the address above and paste the transaction reference code below.",
        vodafone_number_label: "Vodafone Cash Number:",
        vodafone_number_sub: "Send to this wallet number and enter the transaction sender number below.",
        service_location_label: "Service Location",
        select_location_default: "Select location...",
        share_location_label: "Share your location",
        share_location_hint: "Tap the button to send us your exact GPS position.",
        btn_share_location: "Share my location",
        btn_update_location: "Update location",
        other_area_label: "Write your area / address",
        other_area_placeholder: "e.g., Shubra, street name, building no.",
        target_ac_serial_label: "Target AC Unit Serial",
        customer_serial_label: "Customer Serial Number",
        customer_serial_hint: "Your registered serial number is shown as \"User ID\" in your dashboard.",
        tx_ref_label: "Transaction Reference / Sender Phone",
        address_label: "Or type your address",
        address_placeholder: "e.g., 12 El Nozha St, Cairo",
        address_hint: "If you'd rather not share your GPS location, type your full address here instead — either one is enough.",
        return_to_technician: "Return to technician",
        btn_submit_insurance: "Submit Insurance Payment",
        complete_order_title: "Complete Order",
        complete_repair_title: "Book Repair Inspection",
        repair_checkout_subtitle: "Select your location and the AC unit you would like checked by our technician.",
        unit_to_check_label: "Unit to be checked",
        unit_to_check_placeholder: "e.g., Carrier Inverter 2.25 HP (Living Room)",
        btn_confirm_repair: "Confirm Repair Booking",
        btn_test_email: "Test<br>Email",
        checkout_subtitle: "Choose a payment method and complete the request details below.",
        selected_item: "Selected Item",
        btn_confirm_order: "Confirm Order",
        master_controls: "Master Controls",
        admin_dashboard_title: "Cooling Art Admin Dashboard",
        admin_dashboard_desc: "Manage customer orders and technical repair requests",
        btn_create_staff: "Add Employee",
        btn_add_job: "Add Job",
        btn_add_customer: "Add Customer",
        total_revenue: "Total Revenue",
        registered_users: "Customers",
        active_insurance: "Active Insurance",
        active_repairs: "Active Repairs",
        registered_customers_title: "Registered Customers",
        search_users_placeholder: "Search by name, username, phone...",
        global_orders_title: "Finished Tasks",
        filter_by_customer: "Filter by Customer:",
        global_orders_subtitle: "Manage Cooling Art and Arabi purchases and repair requests",
        filter_by_user: "Filter by User:",
        all_users: "All Users",
        task_board_title: "Task Board",
        task_board_subtitle: "Tasks distributed from the head admin to the admin team",
        th_user_id: "User ID",
        th_username: "Username",
        th_fullname: "Full Name",
        th_whatsapp: "WhatsApp",
        th_contact_phone: "Contact Phone",
        th_total_orders: "Total Orders",
        th_action: "Action",
        th_date: "Date",
        th_order_ref: "Order Ref",
        th_customer: "Customer",
        th_item_repair: "Item / Repair",
        th_location: "Location",
        th_gateway: "Gateway",
        th_amount: "Amount",
        th_state: "State",
        th_task_id: "Task ID",
        th_title: "Title",
        th_job_problem: "Job & Problem",
        th_details: "Details",
        th_report: "Report",
        th_assigned_to: "Assigned To",
        th_priority: "Priority",
        th_due_date: "Due Date",
        th_status: "Status",
        th_customer_feedback: "Customer Feedback",
        user_id_label: "User ID",
        date_joined_label: "Date Joined",
        account_type_label: "Account Type",
        my_orders_title: "My Orders & Bookings",
        tech_workspace: "Technician Workspace",
        welcome_back: "Welcome back",
        whats_on_plate: "What's on your plate right now",
        task_log_title: "Task Log",
        task_log_subtitle: "The tasks you completed today",
        active_right_now: "Active Right Now",
        open_tasks: "Open",
        in_progress_tasks: "In Progress",
        nothing_on_plate: "Nothing on your plate",
        nothing_on_plate_sub: "You have no open or in-progress tasks right now.",
        total_completed: "Total Completed",
        completed_this_week: "Completed This Week",
        completed_this_month: "Completed This Month",
        btn_decline: "Decline",
        btn_accept_task: "Accept Task",
        btn_mark_done: "Mark as Done",
        status_done: "Done",
        about_title: "About Cooling Art & Official Policies",
        who_we_are_text: "Cooling Art is an Egyptian company founded in Cairo, dedicated to delivering engineering excellence in HVAC climate solutions. We sell high-efficiency inverter air conditioners, provide 24-hour emergency technical repairs, and offer affordable monthly unit insurance protection.",
        about_desc: "Founded in Cairo, Egypt, Cooling Art is dedicated to delivering engineering excellence in HVAC climate solutions. From high-efficiency inverter air conditioners to 24-hour emergency technical repairs and affordable monthly unit insurance protection.",
        terms_title: "2-Year Extended AC Insurance — Full Terms & Conditions",
        terms_subtitle: "As certified by Cooling Art, an authorized service center and distributor for Al-Araby air conditioning units",
        terms_intro: "Once a unit's original Al-Araby manufacturer warranty (1–2 years) expires, we offer a continued protection plan for ",
        terms_fee: "EGP 100 per month, for up to two additional years",
        term_1: "The plan covers every part of the AC unit except the remote control and the external pipe/tubing connections.",
        term_2: "Only units whose original Al-Araby warranty has already ended (after one or two years) are eligible — no exceptions.",
        term_3: "Includes one free maintenance visit at the start of every season. For any fault outside of that, simply call in a service report.",
        term_4: "Repairs, spare parts, Freon gas recharges, technician transport, and unit pickup are all provided free of charge for the full two-year period.",
        please_note: "Please Note",
        void_warning: "The insurance plan is considered void in the following cases:",
        void_1: "Non-payment of the agreed EGP 100 monthly fee for two consecutive months.",
        void_2: "Any scratching, erasing, or altering of the warranty start date on the card.",
        void_3: "Relocating the unit from the address where it was originally inspected without the company's knowledge — moves are only permitted through Cooling Art, at a fee agreed in advance between the company and the customer.",
        not_covered_title: "Work not covered by the insurance:",
        not_covered_1: "Any fault caused by tampering with the unit — whether by another technician or by the customer themselves.",
        not_covered_2: "Any fault caused by rodents (rats/mice).",
        not_covered_3: "Any fault resulting from breakage or fire.",
        not_covered_4: "The remote control and the external pipe connections/cabling between the indoor and outdoor units.",
        auth_center_note: "Cooling Art is an Al-Araby authorized service center with a registered account number on file. For maintenance reports, use the ",
        or_call_report: "page or call in your report by phone.",
        who_we_are_title: "Who We Are",
        who_we_are_subtitle: "Every registered account in our organization — by name and job",
        technicians_header: "Technical Team",
        hr_header: "Customer Service Team",
        contact_title: "Contact Cooling Art",
        contact_subtitle: "Get in touch with our emergency team or order hotline",
        email_us: "Email Us",
        call_hotline: "Call Hotline",
        whatsapp_live: "WhatsApp Live",
        instant_chat: "Instant Chat",
        account_access: "Account Access",
        tab_login: "Login",
        tab_signup: "Sign-Up",
        label_fullname: "Full Name",
        label_whatsapp: "WhatsApp Number",
        label_contact_number: "Contact Number",
        label_username: "Username",
        label_password: "Password",
        btn_login: "Login to Cooling Art",
        btn_register: "Register New Account",
        btn_cancel: "Cancel",
        btn_reset: "Reset",
        btn_delete: "Delete",
        btn_logout: "Logout",
        logout_confirm_msg: "Are you sure you want to log out of your Cooling Art account?",
        btn_login_signup: "Login / Sign Up",
        leave_feedback: "Leave Feedback",
        feedback_satisfied: "Satisfied",
        feedback_issue: "Issue Reported",
        needs_technician: "Needs Technician",
        company_name: "Cooling Art Air Conditioning Co.",
        footer_rights: "© 2026 Cooling Art Platform. All rights reserved. Specialized HVAC & Insurance Services.",
        forgot_password: "Forgot Password?",
        fp_title: "Reset Password",
        fp_desc: "Sign in with your registered phone number to reset your password.",
        fp_phone: "Registered Phone Number",
        fp_new_password: "New Password",
        fp_send: "Verify & Continue",
        fp_reset: "Set New Password",
        fp_not_found: "No account matches that username and phone number.",
        fp_success: "Password updated! You are now signed in.",
        fp_invalid_pw: "Password must be at least 6 characters (letters, numbers, underscore only).",
        edit: "Edit",
        out_of_stock: "Out of Stock",
        in_stock: "In Stock",
        edit_product: "Edit Product",
        edit_service: "Edit Service",
        edit_order: "Edit Order",
        item_details: "Item / Repair details",
        price_egp: "Price (EGP)",
        status_label: "Status",
        save_changes: "Save Changes",
        stock_label: "Mark as Out of Stock",
        image_url_label: "Image URL",
        negative_ratings: "Negative Ratings",
        total_tasks: "Total Tasks",
        removed_badge: "Removed",
        repair_insurance_cta_t: "Protect Your Repaired Unit",
        repair_insurance_cta_d: "Cover breakdowns, electrical failures and Freon leaks for only 100 EGP / month.",
        btn_view_insurance: "View Insurance Plan"
    },
    ar: {
        nav_home: "الرئيسية",
        nav_dashboard: "لوحة التحكم",
        nav_dashboard_text: "لوحة التحكم",
        nav_products: "المنتجات",
        nav_tech_fix: "الصيانة",
        nav_insurance: "التأمين",
        nav_payments: "المدفوعات",
        nav_about: "السياسات",
        nav_reviews: "التقييمات",
        reviews_title: "التقييمات والفيديوهات",
        reviews_desc: "ماذا يقول عملاؤنا عنا، ونظرة على طريقة عملنا.",
        nav_who_are_we: "فريق العمل",
        nav_contact: "تواصل معنا",
        lang_toggle_label: "English",
        role_head_admin: "المدير العام",
        role_executive: "المدير التنفيذي",
        role_admin: "مدير",
        role_hr: "خدمة العملاء",
        role_technician: "فني صيانة",
        role_customer: "عميل",
        head_badge: "الرئيسي",
        hero_tagline: "متخصصو التحكم في المناخ رقم 1 في مصر",
        hero_title_1: "إتقان فن ",
        hero_title_2: "التبريد النقي.",
        home_svc_products_t: "وحدات تكييف مميزة",
        home_svc_products_d: "وحدات سبليت وسنترال ومحمولة عالية الكفاءة من أفضل الماركات.",
        home_svc_repairs_t: "صيانة فنية سريعة",
        home_svc_repairs_d: "مهندسون معتمدون للإصلاح وشحن الفريون والتنظيف العميق وإعادة التركيب.",
        home_svc_insurance_t: "تأمين الحماية",
        home_svc_insurance_d: "مدّ تغطية جهازك مقابل 100 جنيه شهرياً لمدة تصل إلى سنتين.",
        home_link_explore: "استكشف",
        home_trust_1: "مركز صيانة معتمد من العربي",
        home_trust_2: "إصلاح طوارئ على مدار 24 ساعة",
        home_trust_3: "ادفع عبر إنستا باي أو فودافون كاش",
        home_trust_4: "صيانة موسمية مجانية مع التأمين",
        hero_desc: "اشترِ أجهزة التكييف عالية الكفاءة، واطلب صيانة فنية فورية، واحمِ أجهزتك من خلال خطة التأمين الشهري عبر انستا باي أو فودافون كاش.",
        btn_explore_ac: "تصفح أجهزة التكييف",
        btn_book_fix: "حجز صيانة فنية",
        btn_insurance_plan: "خطة التأمين",
        products_title: "أجهزة تكييف الهواء",
        products_subtitle: "وحدات تبريد عالية الأداء للمنازل والشركات",
        search_products_placeholder: "ابحث عن موديلات التكييف...",
        btn_order_unit: "طلب الجهاز",
        price_label: "السعر",
        egp_symbol: "ج.م",
        tech_fix_title: "خدمات الدعم الفني والصيانة",
        tech_fix_subtitle: "صيانة احترافية، إعادة شحن الفريون، وإصلاحات طارئة بواسطة مهندسي كولينج آرت المعتمدين",
        btn_book_repair: "حجز صيانة",
        insurance_title: "تأمين حماية كولينج آرت",
        insurance_subtitle: "احمِ أجهزة التكييف الخاصة بك ضد الأعطال المفاجئة والمشاكل الكهربائية وتسريبات الفريون. ادفع اشتراك التأمين الشهري فوراً عبر انستا باي أو فودافون كاش.",
        pay_insurance_title: "سداد الاشتراك الشهري للتأمين",
        select_gateway: "اختر وسيلة الدفع",
        instapay_desc: "تحويل بنكي فوري",
        vodafone_desc: "تحويل محفظة إلكترونية",
        instapay_address_label: "عنوان انستا باي:",
        instapay_address_sub: "قم بالتحويل إلى العنوان أعلاه وأدخل رقم عملية التحويل بالأسفل.",
        vodafone_number_label: "رقم فودافون كاش:",
        vodafone_number_sub: "قم بالتحويل إلى رقم المحفظة هذا وأدخل رقم الهاتف المرسل منه بالأسفل.",
        service_location_label: "منطقة الخدمة",
        select_location_default: "اختر المنطقة...",
        share_location_label: "شارك موقعك",
        share_location_hint: "اضغط على الزر لإرسال موقعك الدقيق (GPS) إلينا.",
        btn_share_location: "مشاركة موقعي",
        btn_update_location: "تحديث الموقع",
        other_area_label: "اكتب منطقتك / عنوانك",
        other_area_placeholder: "مثال: شبرا، اسم الشارع، رقم العقار",
        target_ac_serial_label: "الرقم التسلسلي للجهاز",
        customer_serial_label: "الرقم التسلسلي للعميل",
        customer_serial_hint: "رقمك التسلسلي المسجل يظهر في لوحة حسابك باسم \"معرف المستخدم\".",
        tx_ref_label: "رقم عملية التحويل / رقم هاتف الراسل",
        address_label: "أو اكتب عنوانك",
        address_placeholder: "مثال: 12 شارع النزهة، القاهرة",
        address_hint: "إذا كنت تفضّل عدم مشاركة موقعك عبر GPS، اكتب عنوانك الكامل هنا — أيهما يكفي.",
        return_to_technician: "إعادة إلى الفني",
        btn_submit_insurance: "تأكيد سداد التأمين",
        complete_order_title: "إتمام طلب شراء",
        complete_repair_title: "حجز فحص وصيانة",
        repair_checkout_subtitle: "حدد موقع الخدمة وجهاز التكييف المطلوب فحصه بواسطة الفني.",
        unit_to_check_label: "الوحدة المراد فحصها",
        unit_to_check_placeholder: "مثال: كاريير انفرتر 2.25 حصان (غرفة المعيشة)",
        btn_confirm_repair: "تأكيد حجز الصيانة",
        btn_test_email: "اختبار<br>البريد",
        checkout_subtitle: "اختر طريقة الدفع وأكمل تفاصيل الطلب أدناه.",
        selected_item: "المنتج / الخدمة المحددة",
        btn_confirm_order: "تأكيد الطلب",
        master_controls: "التحكم الرئيسي",
        admin_dashboard_title: "لوحة تحكم إدارة كولينج آرت",
        admin_dashboard_desc: "إدارة طلبات العملاء وطلبات الصيانة الفنية",
        btn_create_staff: "إضافة موظف",
        btn_add_job: "إضافة وظيفة",
        btn_add_customer: "إضافة عميل",
        total_revenue: "إجمالي الإيرادات",
        registered_users: "العملاء",
        active_insurance: "التأمينات النشطة",
        active_repairs: "الصيانة النشطة",
        registered_customers_title: "العملاء المسجلون",
        search_users_placeholder: "البحث بالاسم، اسم المستخدم، الهاتف...",
        global_orders_title: "المهام المنتهية",
        filter_by_customer: "تصفية حسب العميل:",
        global_orders_subtitle: "إدارة وتصفية مشتريات العملاء وحجوزات الصيانة",
        filter_by_user: "تصفية حسب العميل:",
        all_users: "جميع العملاء",
        task_board_title: "جدول المهام",
        task_board_subtitle: "المهام الموزعة من المدير العام إلى فريق العمل",
        th_user_id: "معرف المستخدم",
        th_username: "اسم المستخدم",
        th_fullname: "الاسم بالكامل",
        th_whatsapp: "واتساب",
        th_contact_phone: "رقم التواصل",
        th_total_orders: "إجمالي الطلبات",
        th_action: "إجراء",
        th_date: "التاريخ",
        th_order_ref: "رقم الطلب",
        th_customer: "العميل",
        th_item_repair: "المنتج / الخدمة",
        th_location: "المنطقة",
        th_gateway: "وسيلة الدفع",
        th_amount: "المبلغ",
        th_state: "الحالة",
        th_task_id: "رقم المهمة",
        th_title: "العنوان",
        th_job_problem: "المهمة والمشكلة",
        th_details: "التفاصيل",
        th_report: "التقرير",
        th_assigned_to: "المسند إليه",
        th_priority: "الأولوية",
        th_due_date: "تاريخ الاستحقاق",
        th_status: "الحالة",
        th_customer_feedback: "تقييم العميل",
        user_id_label: "معرف المستخدم",
        date_joined_label: "تاريخ الانضمام",
        account_type_label: "نوع الحساب",
        my_orders_title: "طلباتي وحجوزاتي",
        tech_workspace: "مساحة عمل الفني",
        welcome_back: "مرحباً بك",
        whats_on_plate: "المهام المطلوبة منك الآن",
        task_log_title: "سجل المهام",
        task_log_subtitle: "المهام التي أنجزتها اليوم",
        active_right_now: "المهام النشطة الآن",
        open_tasks: "مفتوحة",
        in_progress_tasks: "قيد التنفيذ",
        nothing_on_plate: "لا توجد مهام حالياً",
        nothing_on_plate_sub: "ليس لديك أي مهام مفتوحة أو قيد التنفيذ في الوقت الحالي.",
        total_completed: "إجمالي المنجز",
        completed_this_week: "المنجز هذا الأسبوع",
        completed_this_month: "المنجز هذا الشهر",
        btn_decline: "رفض المهمة",
        btn_accept_task: "قبول المهمة",
        btn_mark_done: "تحديد كمنجز",
        status_done: "منجز",
        about_title: "عن كولينج آرت والسياسات الرسمية",
        who_we_are_text: "كولينج آرت شركة مصرية تأسست في القاهرة، وتهدف إلى تقديم التميز الهندسي في حلول تكييف الهواء. نبيع أجهزة التكييف الإنفيرتر عالية الكفاءة، ونقدم خدمات الصيانة الفنية الطارئة على مدار 24 ساعة، ونوفر تغطية التأمين الشهري للأجهزة بأسعار مناسبة.",
        about_desc: "تأسست شركة كولينج آرت في القاهرة - مصر، وتهدف إلى تقديم التميز الهندسي في حلول تكييف الهواء. بدءاً من أجهزة التكييف الإنفيرتر عالية الكفاءة إلى خدمات الصيانة الفنية الطارئة على مدار 24 ساعة وتغطية التأمين الشهري بأسعار مناسبة.",
        terms_title: "تأمين التكييف الممتد لمدة عامين — الشروط والأحكام الكاملة",
        terms_subtitle: "معتمد من كولينج آرت، مركز صيانة وموزع معتمد لأجهزة تكييف العربي",
        terms_intro: "بمجرد انتهاء فترة ضمان المصنع الأصلية من العربي (1–2 سنة)، نقدم برنامج حماية مستمر مقابل ",
        terms_fee: "100 جنيه شهرياً، ولمدة تصل إلى سنتين إضافيتين",
        term_1: "يغطي البرنامج جميع أجزاء جهاز التكييف باستثناء وحدة التحكم عن بعد (الريموت) والوصلات/الأنابيب الخارجية.",
        term_2: "ينطبق فقط على الأجهزة التي انتهت فترة ضمانها الأصلي من العربي — دون استثناءات.",
        term_3: "يتضمن زيارة صيانة مجانية واحدة في بداية كل موسم. ولأي أعطال أخرى، يكفي فقط إرسال بلاغ صيانة.",
        term_4: "الإصلاحات، قطع الغيار، إعادة شحن الفريون، انتقال الفني، ونقل الجهاز تُقدم جميعها مجاناً بالكامل طوال فترة العامين.",
        please_note: "تنبيه هام",
        void_warning: "يُعد اشتراك التأمين ملغياً وغير سارٍ في الحالات التالية:",
        void_1: "عدم سداد الاشتراك الشهري المتفق عليه (100 جنيه) لمدة شهرين متتاليين.",
        void_2: "أي كشط أو مسح أو تعديل في تاريخ بدء الضمان المدون على البطاقة.",
        void_3: "نقل الجهاز من العنوان الذي تم فحصه فيه أول مرة دون علم الشركة — النقل مسموح فقط عن طريق كولينج آرت مقابل رسوم متفق عليها مسبقاً.",
        not_covered_title: "الأعمال غير المشمولة بالتأمين:",
        not_covered_1: "أي عطل ناتج عن العبث بالجهاز — سواء من قِبل فني آخر أو من قِبل العميل نفسه.",
        not_covered_2: "أي عطل ناتج عن القوارض (الفئران).",
        not_covered_3: "أي عطل ناتج عن الكسر أو الحريق.",
        not_covered_4: "وحدة التحكم عن بعد (الريموت) والتوصيلات والكابلات الخارجية بين الوحدتين الداخلية والخارجية.",
        auth_center_note: "كولينج آرت مركز صيانة معتمد من العربي برقم حساب مسجل. لبلاغات الصيانة استخدم صفحة ",
        or_call_report: "أو اتصل بنا لإرسال البلاغ عبر الهاتف.",
        who_we_are_title: "من نحن",
        who_we_are_subtitle: "جميع الحسابات المسجلة في مؤسستنا — بالاسم والوظيفة",
        technicians_header: "الفريق الفني",
        hr_header: "فريق خدمة العملاء",
        contact_title: "تواصل مع كولينج آرت",
        contact_subtitle: "تواصل مع فريق الطوارئ أو الخط الساخن للطلبات",
        email_us: "راسلنا عبر البريد",
        call_hotline: "اتصل بالخط الساخن",
        whatsapp_live: "واتساب مباشر",
        instant_chat: "محادثة فورية",
        account_access: "الدخول للحساب",
        tab_login: "تسجيل الدخول",
        tab_signup: "إنشاء حساب",
        label_fullname: "الاسم بالكامل",
        label_whatsapp: "رقم الواتساب",
        label_contact_number: "رقم التواصل",
        label_username: "اسم المستخدم",
        label_password: "كلمة السر",
        btn_login: "تسجيل الدخول",
        btn_register: "تسجيل حساب جديد",
        btn_cancel: "إلغاء",
        btn_reset: "إعادة ضبط",
        btn_delete: "حذف",
        btn_logout: "تسجيل الخروج",
        logout_confirm_msg: "هل أنت تأكد من أنك تريد تسجيل الخروج من حساب كولينج آرت؟",
        btn_login_signup: "تسجيل الدخول / إنشاء حساب",
        leave_feedback: "إضافة تقييم",
        feedback_satisfied: "راضٍ عن الخدمة",
        feedback_issue: "يوجد ملاحظة",
        needs_technician: "بانتظار فني",
        company_name: "شركة كولينج آرت للتكييف",
        footer_rights: "© 2026 منصة كولينج آرت. جميع الحقوق محفوظة. خدمات التكييف والتأمين المتخصصة.",
        forgot_password: "نسيت كلمة السر؟",
        fp_title: "إعادة تعيين كلمة السر",
        fp_desc: "سجّل الدخول برقم هاتفك المسجل لإعادة تعيين كلمة السر.",
        fp_phone: "رقم الهاتف المسجل",
        fp_new_password: "كلمة السر الجديدة",
        fp_send: "تحقق واستمر",
        fp_reset: "تعيين كلمة السر الجديدة",
        fp_not_found: "لا يوجد حساب يطابق اسم المستخدم ورقم الهاتف.",
        fp_success: "تم تحديث كلمة السر! تم تسجيل دخولك.",
        fp_invalid_pw: "كلمة السر يجب ألا تقل عن 6 أحرف (حروف وأرقام وشرطة سفلية فقط).",
        edit: "تعديل",
        out_of_stock: "نفدت الكمية",
        in_stock: "متوفر",
        edit_product: "تعديل المنتج",
        edit_service: "تعديل الخدمة",
        edit_order: "تعديل الطلب",
        item_details: "تفاصيل المنتج / الصيانة",
        price_egp: "السعر (جنيه)",
        status_label: "الحالة",
        save_changes: "حفظ التعديلات",
        stock_label: "تحديد كـ (نفدت الكمية)",
        image_url_label: "رابط الصورة",
        negative_ratings: "تقييمات سلبية",
        total_tasks: "إجمالي المهام",
        removed_badge: "محذوف",
        repair_insurance_cta_t: "أمّن الوحدة التي تم إصلاحها",
        repair_insurance_cta_d: "غطِّ الأعطال والمشاكل الكهربائية وتسريبات الفريون مقابل 100 جنيه فقط شهرياً.",
        btn_view_insurance: "عرض خطة التأمين"
    }
};

const LOCATION_AR = {
    'Faisal': 'فيصل',
    'Haram': 'الهرم',
    '6th of October': '6 أكتوبر',
    'Sheikh Zayed': 'الشيخ زايد',
    'Dokki': 'الدقي',
    'Mohandessin': 'المهندسين',
    'Maadi': 'المعادي',
    'Nasr City': 'مدينة نصر',
    'Heliopolis': 'مصر الجديدة',
    'New Cairo': 'القاهرة الجديدة',
    'Downtown Cairo': 'وسط البلد',
    'Mokattam': 'المقطم',
    'Alexandria': 'الإسكندرية',
    'Other Area': 'منطقة أخرى',
    'Return to technician': 'إعادة إلى الفني',
    'Tap to play': 'اضغط للتشغيل',
    'Created': 'أُنشئت'
};

const PRODUCT_TRANSLATIONS = {
    'p1': { name: 'تكييف كاريير إنفيرتر 2.25 حصان سبليت', category: 'تكييف سبليت', specs: 'تبريد سريع، موفر للطاقة، غاز صديق للبيئة R410A' },
    'p2': { name: 'تكييف شارب 1.5 حصان بارد ساخن إنفيرتر', category: 'تكييف سبليت', specs: 'تكنولوجيا بلازما كلاستر، شاشة ديجيتال' },
    'p3': { name: 'وحدة تكييف مركزية إل جي 5 حصان VRF', category: 'تكييف مركزي', specs: 'توزيع هواء لعدة غرف، أداء شاق' },
    'p4': { name: 'تكييف فريش سمارت متنقل 1.75 حصان', category: 'تكييف متنقل', specs: 'سهل الحركة بعجلات، ريموت كنترول' }
};

const SERVICE_TRANSLATIONS = {
    's1': { name: 'صيانة طارئة للأعطال الفنية', desc: 'زيارة فحص وتشخيص وإصلاح الأعطال الكهربائية للأجهزة المتوقفة أو غير المبردة.' },
    's2': { name: 'إعادة شحن فريون بالكامل (R410A / R22)', desc: 'فحص كامل للضغط، كشف التسريبات، وإعادة شحن الفريون بالكامل.' },
    's3': { name: 'غسيل كيميائي عميق للمبخر والملفات', desc: 'غسيل بمضخة ضغط عالي، معالجة الفلاتر بمضاد البكتيريا، وتسليك الصرف.' },
    's4': { name: 'فك وتثبيت تكييف بالكامل', desc: 'نقل احترافي يشمل عزل المواسير النحاسية واختبار التشغيل.' },
    's5': { name: 'تأمين حماية كولينج آرت', desc: 'خطة حماية شهرية تغطي الأعطال والمشاكل الكهربائية وتسريبات الفريون — 100 جنيه شهرياً لمدة تصل إلى سنتين. ادفع عبر انستا باي أو فودافون كاش.' }
};

function getLocationLabel(location) {
    if (state.currentLang === 'ar') {
        const area = (state.areas || []).find(a => a.name === location);
        if (area && area.nameAr) return area.nameAr;
        if (LOCATION_AR[location]) return LOCATION_AR[location];
    }
    return location;
}

function t(key, fallback = '') {
    const lang = state.currentLang || 'en';
    if (TRANSLATIONS[lang] && TRANSLATIONS[lang][key]) {
        return TRANSLATIONS[lang][key];
    }
    if (TRANSLATIONS['en'] && TRANSLATIONS['en'][key]) {
        return TRANSLATIONS['en'][key];
    }
    return fallback || key;
}

function toggleLanguage() {
    state.currentLang = state.currentLang === 'en' ? 'ar' : 'en';
    localStorage.setItem('ca_lang', state.currentLang);
    window.location.reload();
}

function applyLanguage() {
    const lang = state.currentLang || 'en';
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';

    const toggleLabel = document.getElementById('langToggleLabel');
    if (toggleLabel) {
        toggleLabel.textContent = t('lang_toggle_label', 'عربي');
    }

    document.querySelectorAll('[data-i18n]').forEach(el => {
        const key = el.getAttribute('data-i18n');
        const text = t(key);
        if (text) {
            el.textContent = text;
        }
    });

    document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
        const key = el.getAttribute('data-i18n-placeholder');
        const text = t(key);
        if (text) {
            el.setAttribute('placeholder', text);
        }
    });

    // Anything without a translation key (table rows, toasts, statuses...) is handled here.
    if (lang === 'ar') startArabicLayer();
}


// ================= FULL ARABIC LAYER =================
// Translates every remaining English string on screen (static HTML, table rows, toasts,
// statuses) when the site is in Arabic. It runs once on load and then watches the page,
// so anything rendered later is translated as well. English mode is untouched.
const AR_UI = {
    // ----- page / layout -----
    'Cooling Art - Premium AC Sales, Technical Fix & Insurance': 'كولينج آرت - بيع التكييفات المتميزة والصيانة الفنية والتأمين',
    'Toggle Theme': 'تبديل المظهر',
    'Service Areas': 'مناطق الخدمة',
    'Areas customers can choose when booking a repair, ordering a unit, or paying insurance. Add one below and it shows up instantly.': 'المناطق التي يمكن للعملاء اختيارها عند حجز صيانة أو طلب وحدة أو سداد التأمين. أضف منطقة بالأسفل وستظهر فوراً.',
    'Add Area': 'إضافة منطقة',
    'New area name, e.g., Shubra': 'اسم المنطقة الجديدة، مثال: شبرا',
    'InstaPay': 'إنستاباي',
    'Vodafone Cash': 'فودافون كاش',
    'Card': 'بطاقة',
    'On-Site Diagnostic': 'تشخيص في الموقع',
    'Pending Payment': 'في انتظار الدفع',
    'Tap the button to send us your exact GPS position.': 'اضغط الزر لإرسال موقعك الدقيق عبر GPS.',
    'Share my location': 'مشاركة موقعي',
    'e.g., Carrier 2.25HP Serial #8821-X9': 'مثال: كاريير 2.25 حصان، سيريال #8821-X9',
    'e.g., INSTA-99214 or 01012345678': 'مثال: INSTA-99214 أو 01012345678',
    'e.g., Carrier Inverter 2.25 HP (Living Room)': 'مثال: كاريير إنفيرتر 2.25 حصان (غرفة المعيشة)',
    'Master Controls': 'التحكم الرئيسي',
    'Cooling Art Admin Dashboard': 'لوحة تحكم كولينج آرت',
    'Manage customer orders and technical repair requests': 'إدارة طلبات العملاء وطلبات الصيانة الفنية',
    'Create Staff Account': 'إنشاء حساب موظف',
    'Create Customer Services and Technician accounts (head admin only)': 'إنشاء حسابات خدمة العملاء والفنيين (للمسؤول الرئيسي فقط)',
    'Team Accounts': 'حسابات الفريق',
    'All Customer Services and Technician accounts created by the head admin': 'جميع حسابات خدمة العملاء والفنيين التي أنشأها المسؤول الرئيسي',
    'User ID': 'رقم المستخدم', 'Username': 'اسم المستخدم', 'Full Name': 'الاسم الكامل', 'Role': 'الدور',
    'WhatsApp': 'واتساب', 'Contact Phone': 'هاتف التواصل', 'Action': 'إجراء', 'Password': 'كلمة المرور',
    'Welcome back': 'مرحباً بعودتك', 'Task Log': 'سجل المهام',
    'Date Joined': 'تاريخ الانضمام', 'WhatsApp Number': 'رقم واتساب', 'Account Type': 'نوع الحساب',
    'Total Orders': 'إجمالي الطلبات', 'My Orders & Bookings': 'طلباتي وحجوزاتي', 'Date': 'التاريخ',
    'Order Ref': 'رقم الطلب', 'Item / Repair': 'المنتج / الصيانة', 'Amount': 'المبلغ', 'Status': 'الحالة', 'Feedback': 'التقييم',
    'WhatsApp number already taken': 'رقم واتساب مستخدم بالفعل',
    'Contact number already taken': 'رقم التواصل مستخدم بالفعل',
    'Username already taken': 'اسم المستخدم مستخدم بالفعل',
    'Confirm User Deletion': 'تأكيد حذف المستخدم',
    'Are you sure you want to delete this user?': 'هل أنت متأكد أنك تريد حذف هذا المستخدم؟',
    'Reset Total Revenue': 'إعادة ضبط إجمالي الإيرادات',
    'This will restart the revenue counter from zero. No orders will be deleted.': 'سيتم بدء عداد الإيرادات من الصفر. لن يتم حذف أي طلبات.',
    'Let us know if the job was completed to your satisfaction.': 'أخبرنا إن كان العمل قد تم بما يرضيك.',
    'Rating (0 – 5 stars)': 'التقييم (من 0 إلى 5 نجوم)',
    'Please choose a rating from 0 to 5.': 'يرجى اختيار تقييم من 0 إلى 5.',
    'Done — Satisfied with the service': 'تم — راضٍ عن الخدمة',
    'Done — But an issue remains': 'تم — لكن ما زالت هناك مشكلة',
    'Anything you\'d like to add...': 'أي شيء تود إضافته...',
    'Submit Feedback': 'إرسال التقييم',
    'e.g. Mahmoud Ali': 'مثال: محمود علي', 'e.g. 01012345678': 'مثال: 01012345678', 'e.g. 01098765432': 'مثال: 01098765432',
    'e.g., Mona Adel': 'مثال: منى عادل', 'e.g., mona.cs': 'مثال: mona.cs', 'Set a password': 'اختر كلمة مرور', 'e.g., 01098765432': 'مثال: 01098765432',
    'Enter username...': 'أدخل اسم المستخدم...', 'Enter password...': 'أدخل كلمة المرور...',
    'Logout': 'تسجيل الخروج', 'Delete User': 'حذف المستخدم', 'Replace Part': 'استبدال قطعة', 'Withdraw – Get It': 'سحب الوحدة – استلامها', 'Withdraw – Get Back': 'سحب الوحدة – إرجاعها للعميل', 'Repair (In Place)': 'صيانة في الموقع', 'Need to Withdraw': 'بحاجة للسحب', 'Withdraw Done': 'تم السحب', 'Fix in Workshop': 'إصلاح في الورشة', 'Need to Get It Back': 'بحاجة لاستلامها', 'Remove area': 'حذف المنطقة', 'Delete Staff Account': 'حذف حساب الموظف',
    // ----- dashboards -----
    'Needs Technician': 'بحاجة لفني', 'Needs Assignment': 'بحاجة إلى تعيين', '-- Assign Technician --': '-- تعيين فني --',
    'No accounts registered yet.': 'لا توجد حسابات مسجلة بعد.',
    'No orders placed yet.': 'لم يتم تقديم أي طلبات بعد.',
    'No customers match your search.': 'لا يوجد عملاء مطابقون لبحثك.',
    'No orders found for the selected user.': 'لا توجد طلبات للمستخدم المحدد.',
    'No staff accounts created yet.': 'لم يتم إنشاء حسابات موظفين بعد.',
    'No active tasks.': 'لا توجد مهام نشطة.',
    'No tasks in this category.': 'لا توجد مهام في هذه الفئة.',
    'No areas yet — customers cannot book repairs until you add at least one.': 'لا توجد مناطق بعد — لا يمكن للعملاء حجز صيانة حتى تضيف منطقة واحدة على الأقل.',
    'Awaiting Completion': 'بانتظار الإنجاز', 'Awaiting Customer': 'بانتظار العميل', 'Job Not Done Yet': 'العمل لم يكتمل بعد',
    'Issue Reported': 'تم الإبلاغ عن مشكلة', 'Satisfied': 'راضٍ', 'Leave Feedback': 'اترك تقييماً',
    'Total Revenue': 'إجمالي الإيرادات', 'Reset': 'إعادة ضبط',
    'Revenue is currently counted from the last reset.': 'يتم احتساب الإيرادات حالياً منذ آخر إعادة ضبط.',
    'Registered Users': 'المستخدمون المسجلون', 'Active Insurance': 'التأمين النشط', 'Active Repairs': 'الصيانات النشطة',
    'Only the head admin can create Customer Services and Technician accounts. These roles never go through the public signup form.': 'المسؤول الرئيسي فقط يمكنه إنشاء حسابات خدمة العملاء والفنيين. هذه الأدوار لا تُنشأ عبر نموذج التسجيل العام.',
    'Customer Services': 'خدمة العملاء', 'Technician': 'فني صيانة', 'All Users': 'كل المستخدمين', 'N/A': 'غير متاح',
    'Active Right Now': 'نشطة الآن', 'Nothing on your plate': 'لا توجد مهام لديك',
    'You have no open or in-progress tasks right now.': 'ليس لديك مهام مفتوحة أو قيد التنفيذ حالياً.',
    'Total Completed': 'إجمالي المكتمل', 'Completed This Week': 'المكتمل هذا الأسبوع', 'Completed This Month': 'المكتمل هذا الشهر',
    'No completed tasks yet': 'لا توجد مهام مكتملة بعد',
    'Tasks you mark "Done" from Home will show up here as a record of your work.': 'المهام التي تحددها "منجزة" من الرئيسية ستظهر هنا كسجل لعملك.',
    'No due date': 'بدون موعد', 'Decline': 'رفض', 'Accept Task': 'قبول المهمة', 'Mark as Done': 'تحديد كمنجز',
    'Repair Request': 'طلب صيانة', 'New Unit Order': 'طلب وحدة جديدة', 'Close': 'إغلاق',
    // ----- statuses / priorities -----
    'Open': 'مفتوح', 'In Progress': 'قيد التنفيذ', 'Done': 'منجز', 'Completed': 'مكتمل', 'Delivered': 'تم التسليم',
    'On The Way': 'في الطريق', 'Inspection Requested': 'تم طلب المعاينة', 'Pending Dispatch': 'قيد الإرسال',
    'Active / Verified': 'نشط / موثق', 'High': 'عالية', 'Normal': 'عادية', 'Urgent': 'عاجلة',
    // ----- orders / items -----
    'Protection Insurance': 'تأمين الحماية', 'Month you are paying for': 'الشهر الذي تدفع عنه', 'Monthly Protection Insurance': 'تأمين الحماية الشهري',
    'Monthly Unit Protection Insurance': 'تأمين حماية الوحدة الشهري', 'Test AC Unit Diagnostic Visit': 'زيارة تشخيص تجريبية للتكييف',
    '100 EGP / Month': '100 جنيه / شهرياً', 'Other Area': 'منطقة أخرى'
};
Object.assign(AR_UI, {
    'Customers': 'العملاء',
    'Out of Stock': 'نفدت الكمية',
    'In Stock': 'متوفر',
    'Edit': 'تعديل',
    'Save Changes': 'حفظ التعديلات',
    'Total Tasks': 'إجمالي المهام',
    'Negative Ratings': 'تقييمات سلبية',
    'Removed': 'محذوف',
    'No ratings yet': 'لا توجد تقييمات بعد',
    'Price (EGP)': 'السعر (جنيه)',
    'Edit Product': 'تعديل المنتج',
    'Edit Service': 'تعديل الخدمة',
    'Edit Order': 'تعديل الطلب',
    'This item is currently Out of Stock.': 'هذا المنتج نفدت كميته حالياً.',
    'Product updated.': 'تم تحديث المنتج.',
    'Service updated.': 'تم تحديث الخدمة.',
    'Order updated.': 'تم تحديث الطلب.',
    'Only the head admin can edit orders.': 'المسؤول الرئيسي فقط يمكنه تعديل الطلبات.',
    'Rating hidden from the public page — kept in admin records.': 'تم إخفاء التقييم من الصفحة العامة — وبقي محفوظاً في سجلات الإدارة.',
    'Please enter valid item details and price.': 'يرجى إدخال تفاصيل وسعر صحيحين.',
    'Not Assigned': 'غير معيّن',
    'Assigned but Not Accepted': 'معيّنة – لم تُقبل بعد',
    'Replace in Customer Home': 'استبدال قطعة (منزل العميل)',
    'Withdraw Get It': 'سحب – استلام',
    'In Progress in Workshop': 'قيد التنفيذ – في الموقع',
    'Get Back': 'إرجاع الوحدة',
    'Unit Orders': 'طلبات الوحدات',
    'Or type your address': 'أو اكتب عنوانك',
    'Joined': 'انضم',
    'Photo': 'الصورة',
    // ----- toasts -----
    'Access restricted to administrators only.': 'الدخول مقصور على المسؤولين فقط.',
    'Access restricted to technicians only.': 'الدخول مقصور على الفنيين فقط.',
    'Please login to view your dashboard.': 'يرجى تسجيل الدخول لعرض لوحتك.',
    'Invalid username or password!': 'اسم المستخدم أو كلمة المرور غير صحيحة!',
    'Logged out safely.': 'تم تسجيل الخروج بأمان.',
    'The head admin account cannot be deleted.': 'لا يمكن حذف حساب المسؤول الرئيسي.',
    'Only the head admin can delete users and orders.': 'المسؤول الرئيسي فقط يمكنه حذف المستخدمين والطلبات.',
    'Order successfully deleted!': 'تم حذف الطلب بنجاح!',
    'User successfully deleted!': 'تم حذف المستخدم بنجاح!',
    'Thanks for your feedback!': 'شكراً على تقييمك!',
    'Only the head admin or an admin can manage service areas.': 'المسؤول الرئيسي أو المسؤول فقط يمكنه إدارة مناطق الخدمة.',
    'Please type the area name.': 'يرجى كتابة اسم المنطقة.',
    'Only the head admin can create staff accounts.': 'المسؤول الرئيسي فقط يمكنه إنشاء حسابات الموظفين.',
    'Please select a valid staff role.': 'يرجى اختيار دور وظيفي صحيح.',
    'Please complete the staff account form.': 'يرجى إكمال نموذج حساب الموظف.',
    'WhatsApp number must be exactly 11 digits.': 'يجب أن يتكون رقم واتساب من 11 رقماً بالضبط.',
    'Contact number must be exactly 11 digits.': 'يجب أن يتكون رقم التواصل من 11 رقماً بالضبط.',
    'That username is already taken.': 'اسم المستخدم هذا مستخدم بالفعل.',
    'Only the head admin or Customer Services can reassign tasks.': 'المسؤول الرئيسي أو خدمة العملاء فقط يمكنهم إعادة تعيين المهام.',
    'This task is already Done — the assigned technician can no longer be changed.': 'هذه المهمة منجزة بالفعل — لا يمكن تغيير الفني المعيّن.',
    'Please choose a valid technician to reassign to.': 'يرجى اختيار فني صحيح لإعادة التعيين.',
    'You can only update your own assigned tasks.': 'يمكنك تحديث المهام المعيّنة لك فقط.',
    'You can only decline your own assigned tasks.': 'يمكنك رفض المهام المعيّنة لك فقط.',
    'Only a task you have not yet accepted can be declined.': 'يمكن رفض المهمة التي لم تقبلها بعد فقط.',
    'Thank you! Your message has been routed to Cooling Art support.': 'شكراً لك! تم توجيه رسالتك إلى دعم كولينج آرت.',
    'Only the head admin can delete orders.': 'المسؤول الرئيسي فقط يمكنه حذف الطلبات.',
    'Only the head admin can reset revenue.': 'المسؤول الرئيسي فقط يمكنه إعادة ضبط الإيرادات.',
    'Total revenue has been reset.': 'تمت إعادة ضبط إجمالي الإيرادات.'
});
Object.assign(AR_UI, {
    'Customer Log': 'سجل العملاء',
    'Arabi Extraction': 'استخراج عربي',
    'Arabi': 'عربي',
    'Arabi Sheet': 'ملف عربي',
    'Search by name, phone, order ref...': 'ابحث بالاسم أو الهاتف أو رقم الطلب...',
    'Backup to Supabase': 'نسخ احتياطي إلى Supabase',
    'Sync and backup all orders to Supabase Database': 'مزامنة ونسخ كل الطلبات احتياطياً إلى قاعدة بيانات Supabase',
    'Chats': 'المحادثات',
    'Access restricted to the support team only.': 'الدخول مقصور على فريق الدعم فقط.',
    'Registered customers and every order & repair request in the system.': 'العملاء المسجلون وكل الطلبات وبلاغات الصيانة في النظام.',
    'Customer conversations from the Contact Us bot.': 'محادثات العملاء من مساعد تواصل معنا.',
    'Gallery': 'معرض الصور',
    'Image URL to add...': 'رابط الصورة الجديدة...',
    'Add Image': 'إضافة صورة',
    'Delete current image': 'حذف الصورة الحالية',
    'No images yet — add one from the Admin account.': 'لا توجد صور بعد — أضفها من حساب المسؤول.',
    'Image added to the gallery.': 'تمت إضافة الصورة إلى المعرض.',
    'Delete the current gallery image?': 'حذف الصورة الحالية من المعرض؟',
    'Image removed.': 'تم حذف الصورة.',
    'Only admins can edit the gallery.': 'المعرض متاح للتعديل من المسؤولين فقط.',
    'Repair Service': 'خدمة صيانة',
    'Payment method': 'طريقة الدفع',
    'Cash': 'نقدي',
    'via': 'عبر',
    'Serial / Model': 'السيريال / الموديل',
    'Compressor': 'الكومبريسور',
    'Fan': 'المروحة',
    'Additional Repair Image': 'صورة صيانة إضافية',
    'Repair Photos': 'صور الصيانة',
    'Add the 4 repair photos': 'أضف صور الصيانة الأربع',
    'Save Photos': 'حفظ الصور',
    'Pick at least one photo first.': 'اختر صورة واحدة على الأقل أولاً.',
    'Repair photos saved.': 'تم حفظ صور الصيانة.',
    'Get It': 'سحب – استلام',
    'Add Employee': 'إضافة موظف',
    'Category': 'الفئة', 'Position': 'الوظيفة',
    'Technical': 'الفريق الفني', 'Customer Service': 'خدمة العملاء',
    'Executive Director': 'المدير التنفيذي',
    'Technical Manager': 'مدير فني', 'Area Supervisor': 'مشرف منطقة', 'Assistant': 'مساعد',
    'Administrative Manager': 'مدير إداري', 'Customer Service Representative': 'ممثل خدمة العملاء',
    'Financial Manager': 'مدير مالي', 'Accountant': 'محاسب',
    'Add Technical and Customer Service employees (Admin and Executive Director only)': 'إضافة موظفي الفريق الفني وخدمة العملاء (للمسؤول الرئيسي والمدير التنفيذي فقط)',
    'Add Job': 'إضافة وظيفة',
    'Edit Employee': 'تعديل الموظف',
    'Save Changes': 'حفظ التغييرات',
    'All employee accounts added by the Admin and the Executive Director': 'جميع حسابات الموظفين التي أضافها المسؤول الرئيسي والمدير التنفيذي',
    'Only the Admin or the Executive Director can add employees.': 'المسؤول الرئيسي أو المدير التنفيذي فقط يمكنه إضافة الموظفين.',
    'Only the Admin can add or delete an Executive Director.': 'المسؤول الرئيسي فقط يمكنه إضافة أو حذف المدير التنفيذي.',
    'Executive Director — works alongside the Admin with full access to the whole website.': 'المدير التنفيذي — يعمل بجانب المسؤول الرئيسي بصلاحية كاملة على الموقع بالكامل.'
});

const AR_PATTERNS = [
    [/^Cloud save failed: (.+)$/, m => `فشل الحفظ السحابي: ${m[1]}`],
    [/^Backup error: (.+)$/, m => `خطأ في النسخ الاحتياطي: ${m[1]}`],
    [/^Task Assigned: (.+)$/, m => `تم تعيين المهمة: ${m[1]}`],
    [/^(.+): task assigned to @(.+)\.$/, m => `${trCore(m[1]) || m[1]}: تم تعيين المهمة إلى @${m[2]}.`],
    [/^(.+): task withdrawn from @(.+) and reassigned to @(.+)\.$/, m => `${trCore(m[1]) || m[1]}: تم سحب المهمة من @${m[2]} وإعادة تعيينها إلى @${m[3]}.`],
    [/^Welcome back, (.+)!$/, m => `مرحباً بعودتك، ${m[1]}!`],
    [/^Welcome back, (.+)$/, m => `مرحباً بعودتك، ${m[1]}`],
    [/^Welcome (.+)! Your account has been registered\.$/, m => `مرحباً ${m[1]}! تم تسجيل حسابك.`],
    [/^Task Log — (.+)$/, m => `سجل المهام — ${m[1]}`],
    [/^Completed (.+)$/, m => `اكتمل ${m[1]}`],
    [/^Ref: (.+)$/, m => `المرجع: ${m[1]}`],
    [/^(\+ )?([\d,.]+) EGP$/, m => `${m[1] || ''}${m[2]} جنيه`],
    [/^Customer @(\S+) \((.*?)\) — Location: (.*?)\. Order Ref: ([\w-]+)\.(.*)$/, m => {
        const rest = m[5].replace(/ Part needed: (.*?)\./, ' القطعة المطلوبة: $1.').replace(/ Continues ([\w-]+)\./, ' استكمال للمهمة $1.');
        const loc = m[3] === 'N/A' ? 'غير متاح' : getLocationLabel(m[3]);
        return `العميل @${m[1]} (${m[2]}) — الموقع: ${loc}. رقم الطلب: ${m[4]}.${rest}`;
    }],
    [/^Customer @(\S+) \((.*?)\) — Location: (.*?)\.(.*)$/, m => {
        const rest = m[4].replace(/ Part needed: (.*?)\./, ' القطعة المطلوبة: $1.').replace(/ Continues ([\w-]+)\./, ' استكمال للمهمة $1.');
        const loc = m[3] === 'N/A' ? 'غير متاح' : getLocationLabel(m[3]);
        return `العميل @${m[1]} (${m[2]}) — الموقع: ${loc}.${rest}`;
    }],
    [/^Are you sure you want to delete (user|order) "(.*)"\?$/, m => `هل أنت متأكد أنك تريد حذف ${m[1] === 'user' ? 'المستخدم' : 'الطلب'} "${m[2]}"؟`],
    [/^Task (\S+) updated to (.+)$/, m => `تم تحديث المهمة ${m[1]} إلى ${trCore(m[2]) || m[2]}`],
    [/^Order (\S+) updated to (.+)$/, m => `تم تحديث الطلب ${m[1]} إلى ${trCore(m[2]) || m[2]}`],
    [/^Undone — task (\S+) is back to (.+)$/, m => `تم التراجع — عادت المهمة ${m[1]} إلى ${trCore(m[2]) || m[2]}`],
    [/^Task (\S+) can't move from (.+) to (.+)\.$/, m => `لا يمكن نقل المهمة ${m[1]} من ${trCore(m[2]) || m[2]} إلى ${trCore(m[3]) || m[3]}.`],
    [/^Task (\S+) declined\. It has been sent back for reassignment\.$/, m => `تم رفض المهمة ${m[1]}. أُعيدت لإعادة التعيين.`],
    [/^Task assigned to (@\S+)\.$/, m => `تم تعيين المهمة إلى ${m[1]}.`],
    [/^Task withdrawn from (@\S+) and reassigned to (@\S+)\.$/, m => `تم سحب المهمة من ${m[1]} وإعادة تعيينها إلى ${m[2]}.`],
    [/^"(.+)" is already in the list\.$/, m => `"${m[1]}" موجودة بالفعل في القائمة.`],
    [/^Area "(.+)" added — customers can pick it right away\.$/, m => `تمت إضافة المنطقة "${m[1]}" — يمكن للعملاء اختيارها فوراً.`],
    [/^Area "(.+)" removed\.$/, m => `تم حذف المنطقة "${m[1]}".`],
    [/^(.+) account created for (.+)\.$/, m => `تم إنشاء حساب ${trCore(m[1]) || m[1]} لـ ${m[2]}.`]
];

function arHas(key) { return Object.prototype.hasOwnProperty.call(AR_UI, key); }

// Returns the Arabic for one trimmed, whitespace-collapsed string, or null if there is none.
function trCore(s, depth = 0) {
    if (arHas(s)) return AR_UI[s];
    for (const [re, fn] of AR_PATTERNS) {
        const m = s.match(re);
        if (m) return fn(m);
    }
    if (depth < 2) {
        let m = s.match(/^([^:]{2,60}): (.+)$/);            // "Repair Request: Name"
        if (m) {
            const a = trCore(m[1], depth + 1), b = trCore(m[2], depth + 1);
            if (a !== null || b !== null) return `${a !== null ? a : m[1]}: ${b !== null ? b : m[2]}`;
        }
        m = s.match(/^(.+?) \((.+)\)$/);                     // "Name (extra)"
        if (m) {
            const a = trCore(m[1], depth + 1), b = trCore(m[2], depth + 1);
            if (a !== null || b !== null) return `${a !== null ? a : m[1]} (${b !== null ? b : m[2]})`;
        }
    }
    return null;
}

function trText(raw) {
    if (!raw || !/[A-Za-z]/.test(raw)) return raw;
    const core = raw.replace(/\s+/g, ' ').trim();
    const out = core ? trCore(core) : null;
    if (out === null || out === core) return raw;
    return raw.match(/^\s*/)[0] + out + raw.match(/\s*$/)[0];
}

// Product / service / area names come from the app's own data, so map them in as well.
function buildArDynamic() {
    const add = (en, ar) => { if (en && ar && !arHas(en)) AR_UI[en] = ar; };
    [...INITIAL_PRODUCTS, ...(state.products || [])].forEach(p => {
        const tr = PRODUCT_TRANSLATIONS[p.id];
        if (tr) { add(p.name, tr.name); add(p.category, tr.category); add(p.specs, tr.specs); }
    });
    [...INITIAL_TECH_SERVICES, ...(state.services || [])].forEach(sv => {
        const tr = SERVICE_TRANSLATIONS[sv.id];
        if (tr) { add(sv.name, tr.name); add(sv.desc, tr.desc); }
    });
    Object.keys(LOCATION_AR).forEach(k => add(k, LOCATION_AR[k]));
    (state.areas || []).forEach(a => add(a.name, a.nameAr));
}

Object.assign(AR_UI, {
    'Map': 'الخريطة',
    'Live location of every technician and assistant': 'الموقع المباشر لكل فني ومساعد',
    'Nobody is sharing a location right now': 'لا أحد يشارك موقعه الآن',
    'Labor Dashboard': 'لوحة العمال',
    'Jobs done by each technician and assistant, with customer ratings and your own rating': 'المهام المنجزة لكل فني ومساعد، مع تقييمات العملاء وتقييمك الخاص',
    'Employee': 'الموظف',
    'Category – Job': 'القسم – الوظيفة',
    'This Month': 'هذا الشهر',
    'Eng. Ahmed': 'م. أحمد',
    'Customer Rating': 'تقييم العميل',
    'Your Rating': 'تقييمك',
    'Jobs': 'المهام',
    'Add Customer': 'إضافة عميل',
    'Profile Photo': 'الصورة الشخصية',
    'Edit Staff Account': 'تعديل حساب الموظف',
    'Remove job': 'حذف الوظيفة',
    'Add a new job to a category, or create a new category (Admin and Executive Director only)': 'أضف وظيفة جديدة إلى قسم، أو أنشئ قسماً جديداً (للمسؤول والمدير التنفيذي فقط)',
    'Create a customer account (Admin and Executive Director only)': 'إنشاء حساب عميل (للمسؤول والمدير التنفيذي فقط)',
    'New Category Name (English)': 'اسم القسم الجديد (بالإنجليزية)',
    'New Category Name (Arabic, optional)': 'اسم القسم الجديد (بالعربية، اختياري)',
    'Job Title (English)': 'المسمى الوظيفي (بالإنجليزية)',
    'Job Title (Arabic, optional)': 'المسمى الوظيفي (بالعربية، اختياري)',
    'e.g., Ahmed Hassan': 'مثال: أحمد حسن',
    'e.g., ahmed.h': 'مثال: ahmed.h',
    '6+ letters, digits or _': '6 أحرف أو أرقام أو _ على الأقل',
    'The username and password can\'t be changed here — they are the employee\'s login.': 'لا يمكن تغيير اسم المستخدم وكلمة المرور من هنا — فهما بيانات دخول الموظف.',
    'Only the Admin or the Executive Director can add jobs.': 'المسؤول أو المدير التنفيذي فقط يمكنه إضافة وظائف.',
    'Only the Admin or the Executive Director can add customers.': 'المسؤول أو المدير التنفيذي فقط يمكنه إضافة عملاء.',
    'Only the Admin or the Executive Director can rate employees.': 'المسؤول أو المدير التنفيذي فقط يمكنه تقييم الموظفين.',
    'Please enter the job title.': 'يرجى إدخال المسمى الوظيفي.',
    'Please enter the new category name.': 'يرجى إدخال اسم القسم الجديد.',
    'That job already exists in this category.': 'هذه الوظيفة موجودة بالفعل في هذا القسم.',
    'Job removed.': 'تم حذف الوظيفة.',
    'This job is assigned to an employee. Edit or delete that employee first.': 'هذه الوظيفة مسندة إلى موظف. عدّل هذا الموظف أو احذفه أولاً.',
    'Please complete the customer form.': 'يرجى إكمال نموذج العميل.',
    'Employee not found.': 'لم يتم العثور على الموظف.',
    'You can only delay your own assigned tasks.': 'يمكنك تأجيل المهام المسندة إليك فقط.'
});

AR_PATTERNS.push(
    [/^Job "(.+)" added\.$/, m => `تمت إضافة الوظيفة "${m[1]}".`],
    [/^Customer (.+) added\.$/, m => `تمت إضافة العميل ${m[1]}.`],
    [/^(.+) updated\.$/, m => `تم تحديث ${m[1]}.`]
);

Object.assign(AR_UI, {
    'Search by name, username or job...': 'ابحث بالاسم أو اسم المستخدم أو الوظيفة...'
});

// ----- extra coverage: chats, statuses, messages that had no Arabic yet -----
Object.assign(AR_UI, {
    'Approved': 'تمت الموافقة', 'Pending': 'قيد الانتظار', 'Rejected': 'مرفوض', 'Payments': 'المدفوعات', 'Cancelled': 'ملغي', 'Closed': 'مغلقة', 'Late': 'متأخر', 'Low': 'منخفضة',
    'Customer Chats': 'محادثات العملاء',
    'Current chats': 'المحادثات الحالية',
    'Chat history': 'سجل المحادثات',
    'New chats': 'محادثات جديدة',
    'View only': 'عرض فقط',
    'Conversations from the Contact Us bot. Any Customer Services agent can open a chat and answer it; the admin sees who answered.': 'محادثات من مساعد تواصل معنا. يمكن لأي موظف خدمة عملاء فتح المحادثة والرد عليها؛ ويرى المسؤول من قام بالرد.',
    'Download Excel': 'تحميل إكسل',
    'Export to Excel': 'تصدير إلى إكسل',
    'From date': 'من تاريخ',
    'To date': 'إلى تاريخ',
    'Finished tasks': 'المهام المنتهية',
    'Leave both dates empty to download everything.': 'اترك التاريخين فارغين لتحميل كل شيء.',
    'Download all orders as an Excel sheet': 'تحميل كل الطلبات كملف إكسل',
    'Edit contact details': 'تعديل بيانات التواصل',
    'Email': 'البريد الإلكتروني',
    'Hotline': 'الخط الساخن',
    'Menu': 'القائمة',
    'Save': 'حفظ',
    'Order & Request Details': 'تفاصيل الطلب',
    'e.g., USR-20260911000006': 'مثال: USR-20260911000006',
    'e.g., Warehouse': 'مثال: المخزن',
    'e.g., Team Leader': 'مثال: قائد فريق',
    'Back': 'رجوع',
    'No image': 'لا توجد صورة',
    'YouTube video': 'فيديو يوتيوب',
    'Photo must be under 1 MB.': 'يجب أن تكون الصورة أقل من 1 ميجابايت.',
    'WhatsApp number already taken.': 'رقم الواتساب مستخدم بالفعل.',
    'Contact number already taken.': 'رقم التواصل مستخدم بالفعل.',
    'Password must be at least 6 characters: letters, digits or _ only.': 'كلمة السر 6 أحرف على الأقل: حروف أو أرقام أو _ فقط.',
    'Supabase SDK not connected.': 'لم يتم الاتصال بمكتبة Supabase.',
    'Supabase connection error. Check console for details.': 'خطأ في الاتصال بـ Supabase. راجع وحدة التحكم للتفاصيل.',
    'Delayed & Returned Fixes': 'إصلاحات مؤجلة وعائدة',
    // chats (customer side + admin history)
    'End chat': 'إنهاء المحادثة',
    'Search chats by customer, phone, agent or message...': 'ابحث في المحادثات بالعميل أو الهاتف أو الموظف أو الرسالة...',
    'All ratings': 'كل التقييمات', 'Unrated': 'بدون تقييم', 'All agents': 'كل الموظفين', 'Anyone': 'أي طرف',
    'Closed by customer': 'أنهاها العميل', 'Closed by agent': 'أغلقها الموظف',
    'Export CSV': 'تصدير CSV',
    'Chat ended by the customer.': 'أنهى العميل المحادثة.'
});

const AR_ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];

function arFixText(node) {
    const before = node.nodeValue;
    const after = trText(before);
    if (after !== before) node.nodeValue = after;
}

function arFixAttrs(el) {
    AR_ATTRS.forEach(a => {
        if (!el.hasAttribute || !el.hasAttribute(a)) return;
        const before = el.getAttribute(a);
        const after = trText(before);
        if (after !== before) el.setAttribute(a, after);
    });
}

function arTranslateTree(root) {
    if (!root) return;
    if (root.nodeType === 3) { arFixText(root); return; }
    if (root.nodeType !== 1) return;
    if (/^(SCRIPT|STYLE|NOSCRIPT)$/.test(root.tagName)) return;
    arFixAttrs(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
        acceptNode: n => (n.nodeType === 1 && /^(SCRIPT|STYLE|NOSCRIPT)$/.test(n.tagName)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
    });
    let n;
    while ((n = walker.nextNode())) {
        if (n.nodeType === 3) arFixText(n); else arFixAttrs(n);
    }
}

function startArabicLayer() {
    if (window.__arLayerOn) return;
    window.__arLayerOn = true;
    buildArDynamic();
    document.title = trText(document.title);
    arTranslateTree(document.body);
    new MutationObserver(mutations => {
        buildArDynamic();
        mutations.forEach(m => {
            if (m.type === 'childList') m.addedNodes.forEach(arTranslateTree);
            else if (m.type === 'characterData') arFixText(m.target);
            else if (m.type === 'attributes') arFixAttrs(m.target);
        });
    }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: AR_ATTRS });
}

// ================= DYNAMIC NAVIGATION & HISTORY API =================
// Service share links look like  #service/<serviceId>  and open the Repairs page with only that service.
let serviceFocusId = null;
let productFocusId = null;   // same idea for product links:  #product/<productId>
let videoFocusId = null;     // and for video links:  #video/<videoId>  (opens Ratings with only that video)

function getCurrentRoute() {
    if (serviceFocusId) return 'service/' + encodeURIComponent(serviceFocusId);
    if (productFocusId) return 'product/' + encodeURIComponent(productFocusId);
    if (videoFocusId) return 'video/' + encodeURIComponent(videoFocusId);
    return getCurrentViewId();
}

function navigateTo(viewId, fromHistory = false) {
    const serviceRoute = /^service\/(.+)$/.exec(String(viewId));
    serviceFocusId = serviceRoute ? decodeURIComponent(serviceRoute[1]) : null;
    if (serviceRoute) viewId = 'tech-fix';
    const productRoute = /^product\/(.+)$/.exec(String(viewId));
    productFocusId = productRoute ? decodeURIComponent(productRoute[1]) : null;
    if (productRoute) viewId = 'products';
    const videoRoute = /^video\/(.+)$/.exec(String(viewId));
    videoFocusId = videoRoute ? decodeURIComponent(videoRoute[1]) : null;
    if (videoRoute) viewId = 'reviews';

    if (viewId === 'user-dashboard') {
        viewId = 'customer-dashboard';
    }

    // Technicians get their own simplified "Home" (today's active tasks)
    // instead of the public marketing homepage — redirect them transparently.
    if (viewId === 'home' && state.currentUser && state.currentUser.role === 'technician') {
        viewId = 'tech-home';
    }

    // Technicians get their own dedicated task-log page instead of the
    // admin table dashboard — redirect them transparently.
    // Customer Services don't use the Repairs page.
    if (viewId === 'tech-fix' && state.currentUser && state.currentUser.role === 'hr') {
        viewId = 'admin-dashboard';
    }

    if (viewId === 'admin-dashboard' && state.currentUser && state.currentUser.role === 'technician') {
        viewId = 'tech-dashboard';
    }

    if (viewId === 'admin-dashboard' && (!state.currentUser || !isStaffRole(state.currentUser.role))) {
        showToast('Access restricted to administrators only.', 'error');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { }
        navigateTo('home', true);
        return;
    }

    if (viewId === 'payments' && !canAcceptPayments()) {
        showToast('Access restricted to administrators only.', 'error');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { }
        navigateTo('home', true);
        return;
    }

    if (viewId === 'insurance' && !canImportCustomers()) {
        showToast('Access restricted to administrators only.', 'error');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { }
        navigateTo('home', true);
        return;
    }

    if (viewId === 'customer-log' && (!state.currentUser || !isStaffRole(state.currentUser.role) || state.currentUser.role === 'technician' || state.currentUser.role === 'admin')) {
        showToast('Access restricted to administrators only.', 'error');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { }
        navigateTo('home', true);
        return;
    }

    if (viewId === 'map' && (!state.currentUser || (!isTopAdmin(state.currentUser.role) && state.currentUser.role !== 'hr'))) {
        showToast('Access restricted to administrators only.', 'error');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { }
        navigateTo('home', true);
        return;
    }

    if (viewId === 'arabi' && !canUseArabi()) {
        showToast('Access restricted to administrators only.', 'error');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { }
        navigateTo('home', true);
        return;
    }

    if (viewId === 'chats' && (!state.currentUser || (!isTopAdmin(state.currentUser.role) && state.currentUser.role !== 'hr'))) {
        showToast('Access restricted to the support team only.', 'error');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { }
        navigateTo('home', true);
        return;
    }

    if (viewId === 'tech-home' && (!state.currentUser || state.currentUser.role !== 'technician')) {
        showToast('Access restricted to technicians only.', 'error');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { }
        navigateTo('home', true);
        return;
    }

    if (viewId === 'tech-dashboard' && (!state.currentUser || state.currentUser.role !== 'technician')) {
        showToast('Access restricted to technicians only.', 'error');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { }
        navigateTo('home', true);
        return;
    }

    if (viewId === 'customer-dashboard' && !state.currentUser) {
        showToast('Please login to view your dashboard.', 'error');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { }
        openAuthModal();
        return;
    }

    if (viewId !== 'tech-fix') serviceFocusId = null;
    if (viewId !== 'products') productFocusId = null;
    if (viewId !== 'reviews') videoFocusId = null;
    const route = serviceFocusId ? 'service/' + encodeURIComponent(serviceFocusId)
        : productFocusId ? 'product/' + encodeURIComponent(productFocusId)
        : videoFocusId ? 'video/' + encodeURIComponent(videoFocusId) : viewId;

    if (!fromHistory) {
        try {
            history.pushState({ view: route }, '', '#' + route);
        } catch (e) {
            location.hash = '#' + route;
        }
    }

    // Remember the current view so a page refresh reopens it instead of bouncing to Home
    sessionStorage.setItem('ca_last_view', route);

    const views = ['home', 'products', 'tech-fix', 'customer-log', 'arabi', 'map', 'insurance', 'payments', 'chats', 'admin-dashboard', 'tech-home', 'tech-dashboard', 'customer-dashboard', 'about', 'reviews', 'who-are-we', 'contact'];

    views.forEach(v => {
        const el = document.getElementById(`view-${v}`);
        if (el) el.classList.add('hidden');

        const navItem = document.getElementById(`nav-${v}`);
        if (navItem) {
            navItem.classList.remove('nav-link-active');
        }
    });

    const target = document.getElementById(`view-${viewId}`);
    if (target) target.classList.remove('hidden');

    const activeNav = document.getElementById(`nav-${viewId}`) || (viewId === 'tech-home' ? document.getElementById('nav-home') : null);
    if (activeNav) {
        activeNav.classList.add('nav-link-active');
    }

    if (!fromHistory) {
        window.scrollTo({ top: 0, behavior: calmMotion.matches ? 'instant' : 'smooth' });
    }

    if (viewId === 'home') { renderHomeGallery(); syncHomeGalleryFromCloud(); }
    else stopHomeGalleryTimer();
    refreshQuickNav(viewId);
    if (viewId === 'products') renderProducts();
    if (viewId === 'tech-fix') renderTechServices();
    if (viewId === 'admin-dashboard') renderAdminDashboard();
    if (viewId === 'tech-home') renderTechHome();
    if (viewId === 'tech-dashboard') renderTechDashboard();
    if (viewId === 'customer-dashboard') renderCustomerDashboard();
    if (viewId === 'who-are-we') renderWhoWeAreDetails();
    if (viewId === 'reviews') renderReviewsPage();
    if (viewId === 'contact') renderContactPage();
    if (viewId === 'customer-log' || viewId === 'chats') renderAdminDashboard();
    if (viewId === 'about') renderPolicies();
    if (viewId === 'arabi') renderArabiPage();
    if (viewId === 'map') renderMapPage();
    if (viewId === 'insurance') renderInsurancePage();
    if (viewId === 'payments') renderPaymentsPage();
}

// Returns the id (without the "view-" prefix) of whichever section is currently visible
function getCurrentViewId() {
    const views = ['home', 'products', 'tech-fix', 'customer-log', 'arabi', 'map', 'insurance', 'payments', 'chats', 'admin-dashboard', 'tech-home', 'tech-dashboard', 'customer-dashboard', 'about', 'reviews', 'who-are-we', 'contact'];
    for (const v of views) {
        const el = document.getElementById(`view-${v}`);
        if (el && !el.classList.contains('hidden')) return v;
    }
    return 'home';
}

// Re-renders whatever the person is currently looking at instead of bouncing them to Home
function refreshCurrentView() {
    const current = getCurrentViewId();
    if (current === 'products') renderProducts();
    if (current === 'tech-fix') renderTechServices();
    if (current === 'arabi') renderArabiPage();
    if (current === 'map') renderMapPage();
    if (current === 'insurance') renderInsurancePage();
    if (current === 'payments') renderPaymentsPage();
    if (current === 'admin-dashboard') renderAdminDashboard();
    if (current === 'tech-home') renderTechHome();
    if (current === 'tech-dashboard') renderTechDashboard();
    if (current === 'customer-dashboard') renderCustomerDashboard();
    if (current === 'who-are-we') renderWhoWeAreDetails();
    if (current === 'reviews') renderReviewsPage();
    if (current === 'contact') renderContactPage();
    if (current === 'about') renderPolicies();
    renderAuthBox();
    applyRoleBasedNav();
}

function handleHistoryNavigation(e) {
    const targetView = (e && e.state && e.state.view) || (location.hash ? location.hash.replace('#', '') : 'home');
    navigateTo(targetView, true);
}

window.addEventListener('popstate', handleHistoryNavigation);
window.addEventListener('hashchange', handleHistoryNavigation);

function toggleTheme() {
    const html = document.documentElement;
    if (html.classList.contains('dark')) {
        html.classList.remove('dark');
        html.classList.add('light');
        localStorage.setItem('ca_theme', 'light');
    } else {
        html.classList.remove('light');
        html.classList.add('dark');
        localStorage.setItem('ca_theme', 'dark');
    }
}

function openTranslateNotice() {
    toggleLanguage();
}

// includeOther = true adds the "Other Area" choice (used by product orders only).
function getLocationOptionsHtml(selectedLocation = '', includeOther = false) {
    const names = (state.areas || []).map(a => a.name);
    if (includeOther) names.push(OTHER_AREA);
    return [`<option value="">${t('select_location_default', 'Select location...')}</option>`]
        .concat(names.map(location => {
            const selected = location === selectedLocation ? 'selected' : '';
            return `<option value="${escapeHtml(location)}" ${selected}>${escapeHtml(getLocationLabel(location))}</option>`;
        }))
        .join('');
}

if (localStorage.getItem('ca_theme') === 'dark') {
    document.documentElement.classList.add('dark');
}

// ================= AUTHENTICATION LOGIC =================
function openAuthModal() {
    const form = document.getElementById('authForm');
    if (form) form.reset();
    clearAuthErrors();
    document.getElementById('authModal').classList.remove('hidden');
}

function closeAuthModal() {
    const form = document.getElementById('authForm');
    if (form) form.reset();
    clearAuthErrors();
    document.getElementById('authModal').classList.add('hidden');
}

function clearAuthErrors() {
    ['authUsernameError', 'authWhatsAppError', 'authContactError', 'authPasswordError'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.add('hidden');
    });
}

function showAuthFieldError(elementId, textElementId, message) {
    const el = document.getElementById(elementId);
    const textEl = document.getElementById(textElementId);
    if (textEl) textEl.textContent = message;
    if (el) el.classList.remove('hidden');
}

function toggleAuthMode(mode) {
    state.authMode = mode;
    clearAuthErrors();
    const tabLogin = document.getElementById('tabLogin');
    const tabSignup = document.getElementById('tabSignup');
    const submitBtn = document.getElementById('authSubmitBtn');
    const extraFields = document.getElementById('signupExtraFields');
    const passInput = document.getElementById('authPassword');

    // Clear all form fields when switching tabs to prevent credentials from carrying over
    document.getElementById('authUsername').value = '';
    document.getElementById('authPassword').value = '';
    document.getElementById('authFullName').value = '';
    document.getElementById('authWhatsApp').value = '';
    document.getElementById('authContactPhone').value = '';

    if (mode === 'login') {
        tabLogin.className = 'py-2 rounded-lg bg-white dark:bg-slate-700 shadow text-sky-500';
        tabSignup.className = 'py-2 rounded-lg text-slate-500';
        submitBtn.innerText = t('btn_login', 'Login to Cooling Art');
        extraFields.classList.add('hidden');
        document.getElementById('authFullName').required = false;
        document.getElementById('authWhatsApp').required = false;
        document.getElementById('authContactPhone').required = false;
        passInput.setAttribute('autocomplete', 'current-password');
        const fpBox = document.getElementById('forgotPasswordBox');
        if (fpBox) fpBox.classList.remove('hidden');
    } else {
        tabSignup.className = 'py-2 rounded-lg bg-white dark:bg-slate-700 shadow text-sky-500';
        tabLogin.className = 'py-2 rounded-lg text-slate-500';
        submitBtn.innerText = t('btn_register', 'Register New Account');
        extraFields.classList.remove('hidden');
        document.getElementById('authFullName').required = true;
        document.getElementById('authWhatsApp').required = true;
        document.getElementById('authContactPhone').required = true;
        passInput.setAttribute('autocomplete', 'new-password');
        const fpBox = document.getElementById('forgotPasswordBox');
        if (fpBox) fpBox.classList.add('hidden');
    }
}

function authUnavailable() {
    showToast(L('Unable to verify your account. Please try again online.', 'تعذر التحقق من حسابك. حاول مرة أخرى عند الاتصال بالإنترنت.'), 'error');
}

// Creating a customer or employee must never replace the administrator's session.
function registrationClient() {
    return supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'ca_registration' }
    });
}

async function handleAuthSubmit(e) {
    e.preventDefault();
    clearAuthErrors();
    if (!supabaseClient) return authUnavailable();
    const username = document.getElementById('authUsername').value.trim();
    const password = document.getElementById('authPassword').value;
    const dummyEmail = getSupabaseEmail(username);

    if (state.authMode === 'signup') {
        const name = document.getElementById('authFullName').value.trim();
        const whatsapp = document.getElementById('authWhatsApp').value.trim();
        const contactPhone = document.getElementById('authContactPhone').value.trim();
        const phoneRegex = /^\d{11}$/;

        // Password: min 6 chars, only letters/digits/underscores (no spaces or special chars)
        const passwordRegex = /^[A-Za-z0-9_]{6,}$/;
        if (!passwordRegex.test(password)) {
            const msg = password.length < 6
                ? (state.currentLang === 'ar' ? 'كلمة السر يجب أن تكون 6 أحرف على الأقل.' : 'Password must be at least 6 characters.')
                : (state.currentLang === 'ar' ? 'كلمة السر لا تحتوي على مسافات أو رموز خاصة.' : 'No spaces or special characters allowed.');
            showAuthFieldError('authPasswordError', 'authPasswordErrorText', msg);
            return;
        }

        if (!phoneRegex.test(whatsapp)) {
            showAuthFieldError('authWhatsAppError', 'authWhatsAppErrorText',
                state.currentLang === 'ar' ? 'رقم الواتساب يجب أن يكون 11 رقماً.' : 'WhatsApp number must be exactly 11 digits.');
            return;
        }

        if (!phoneRegex.test(contactPhone)) {
            showAuthFieldError('authContactError', 'authContactErrorText',
                state.currentLang === 'ar' ? 'رقم التواصل يجب أن يكون 11 رقماً.' : 'Contact number must be exactly 11 digits.');
            return;
        }

        const usernameExists = state.users.some(u => u.username.toLowerCase() === username.toLowerCase());
        if (usernameExists) {
            document.getElementById('authUsernameError').classList.remove('hidden');
            return;
        }

        const whatsappExists = state.users.some(u => u.whatsapp && u.whatsapp.trim() === whatsapp);
        if (whatsappExists) {
            showAuthFieldError('authWhatsAppError', 'authWhatsAppErrorText',
                state.currentLang === 'ar' ? 'رقم الواتساب مستخدم بالفعل.' : 'WhatsApp number already taken.');
            return;
        }

        const contactExists = state.users.some(u => u.contactPhone && u.contactPhone.trim() === contactPhone);
        if (contactExists) {
            const contactError = document.getElementById('authContactError');
            if (contactError) contactError.classList.remove('hidden');
            return;
        }

        // Register in Supabase using mapped email
        if (supabaseClient) {
            try {
                const { data, error } = await supabaseClient.auth.signUp({
                    email: dummyEmail,
                    password: password,
                    options: {
                        data: {
                            username: username,
                            name: name || username,
                            whatsapp: whatsapp,
                            contactPhone: contactPhone,
                            role: 'customer'
                        }
                    }
                });
                if (error || !data?.session || !data.user) return authUnavailable();
            } catch {
                return authUnavailable();
            }
        }

        const newUser = {
            id: createDateBasedId('USR'),
            username: username,
            role: 'customer',
            name: name || username,
            whatsapp: whatsapp,
            contactPhone: contactPhone,
            joinedDate: getLocalDateString()
        };

        state.users.push(newUser);
        state.currentUser = newUser;
        saveState();
        showToast(`Welcome ${newUser.name}! Your account has been registered.`, 'success');
    } else {
        let authenticatedUser = null;

        // Sign in using the mapped address.
        if (supabaseClient) {
            try {
                const { data, error } = await supabaseClient.auth.signInWithPassword({
                    email: dummyEmail,
                    password: password
                });

                if (!error && data?.user) {
                    if (data.user.email !== dummyEmail) return authUnavailable();
                    // Match with local state user record or create one if needed
                    authenticatedUser = state.users.find(u => u.username.toLowerCase() === username.toLowerCase());
                    if (!authenticatedUser) {
                        authenticatedUser = {
                            id: data.user.id || createDateBasedId('USR'),
                            username: username,
                            role: 'customer',
                            position: null,
                            name: data.user.user_metadata?.name || username,
                            whatsapp: data.user.user_metadata?.whatsapp || '',
                            contactPhone: data.user.user_metadata?.contactPhone || '',
                            joinedDate: getLocalDateString()
                        };
                        state.users.push(authenticatedUser);
                    }
                } else {
                    console.warn('[Supabase Auth] Supabase authentication failed:', error?.message);
                    showToast(state.currentLang === 'ar' ? 'اسم المستخدم أو كلمة السر غير صحيحة!' : 'Invalid username or password!', 'error');
                    return;
                }
            } catch (sbErr) {
                console.warn('[Supabase Auth] Exception during login:', sbErr);
                showToast(state.currentLang === 'ar' ? 'حدث خطأ في الاتصال بالخادم.' : 'Server connection error.', 'error');
                return;
            }
        }

        if (!authenticatedUser) {
            showToast(state.currentLang === 'ar' ? 'اسم المستخدم أو كلمة السر غير صحيحة!' : 'Invalid username or password!', 'error');
            return;
        }

        state.currentUser = authenticatedUser;
        saveState();
        showToast(`Welcome back, ${authenticatedUser.name}!`, 'success');
    }

    closeAuthModal();
    botResetForAuthChange(); // Reset chatbot session for the new logged-in user
    renderApp();

    if (state.currentUser.role === 'technician') {
        navigateTo('home');
    } else if (isStaffRole(state.currentUser.role)) {
        navigateTo('admin-dashboard');
    } else {
        navigateTo('home');
    }
}

// ================= LOGOUT MODAL FUNCTIONS =================

function openLogoutModal() {
    document.getElementById('logoutModal').classList.remove('hidden');
}

function closeLogoutModal() {
    document.getElementById('logoutModal').classList.add('hidden');
}

function confirmLogout() {
    // Each step is isolated: a failure in one (full browser storage, location cleanup, network)
    // must never stop the logout from finishing.
    const step = (label, fn) => { try { fn(); } catch (err) { console.warn('[Logout] ' + label + ' failed:', err); } };
    step('close modal', closeLogoutModal);
    const wasTechnician = !!state.currentUser && state.currentUser.role === 'technician';
    state.currentUser = null;
    step('clear session', () => { sessionStorage.removeItem('ca_current_user'); localStorage.removeItem('ca_current_user'); });
    step('save state', saveState);
    step('supabase sign out', () => {
        if (!supabaseClient) return;
        const p = supabaseClient.auth.signOut();
        if (p && p.catch) p.catch(err => console.warn('[Supabase Auth] SignOut warning:', err));
    });
    if (wasTechnician) step('stop location', stopLocationSharing); // the only way to turn technician location off
    step('reset view', () => {
        sessionStorage.setItem('ca_last_view', 'home');
        try { history.replaceState({ view: 'home' }, '', '#home'); } catch (e) { location.hash = '#home'; }
    });
    step('reset form', () => { const form = document.getElementById('authForm'); if (form) form.reset(); });
    step('toast', () => showToast('Logged out safely.', 'info'));
    step('reset bot', botResetForAuthChange); // Reset chatbot session after logout
    step('render', renderApp);
    step('go home', () => navigateTo('home', true));
}

// ================= DELETE USER MODAL FUNCTIONS =================
let orderToDeleteId = null;

function openDeleteUserModal(userId, username) {
    orderToDeleteId = null;
    const targetUser = state.users.find(u => u.id === userId);
    if (targetUser && targetUser.role === 'head-admin') {
        showToast('The head admin account cannot be deleted.', 'error');
        return;
    }
    if (targetUser && targetUser.role === 'executive' && (!state.currentUser || !isTopAdmin(state.currentUser.role))) {
        showToast('Only the Admin or the Executive Director can add or delete an Executive Director.', 'error');
        return;
    }
    userToDeleteId = userId;
    document.getElementById('deleteUserModalMsg').innerText = `Are you sure you want to delete user "${username}"?`;
    document.getElementById('deleteUserModal').classList.remove('hidden');
}

function openDeleteOrderModal(orderId, title) {
    userToDeleteId = null;
    orderToDeleteId = orderId;
    document.getElementById('deleteUserModalMsg').innerText = `Are you sure you want to delete order "${title}"?`;
    document.getElementById('deleteUserModal').classList.remove('hidden');
}

function closeDeleteUserModal() {
    userToDeleteId = null;
    orderToDeleteId = null;
    document.getElementById('deleteUserModal').classList.add('hidden');
}

// A technician's unfinished tasks go back to the "Not Assigned" pile.
function releaseTechnicianTasks(username) {
    state.tasks.forEach(t => {
        if (t.assistantTo === username && t.status !== 'Done') t.assistantTo = '';
        if (t.assignedTo === username && t.status !== 'Done') {
            t.assignedTo = '';
            t.unassignedSince = new Date().toISOString();
            if (t.status === 'In Progress' && !t.assistantTo) {
                t.status = 'Open';
                const o = t.orderId ? state.orders.find(x => x.id === t.orderId) : null;
                if (o) o.status = getOrderStatusForTask(t, 'Open');
            }
        }
    });
}

function confirmDeleteUser() {
    if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
        showToast('Only the head admin can delete users and orders.', 'error');
        closeDeleteUserModal();
        return;
    }

    if (orderToDeleteId) {
        purgeOrders(order => order.id === orderToDeleteId);
        saveState();
        closeDeleteUserModal();
        showToast('Order successfully deleted!', 'success');
        renderAdminDashboard();
        return;
    }

    if (!userToDeleteId) return;

    const targetUser = state.users.find(u => u.id === userToDeleteId);
    if (!targetUser) {
        closeDeleteUserModal();
        return;
    }

    if (targetUser.role === 'head-admin') {
        showToast('The head admin account cannot be deleted.', 'error');
        closeDeleteUserModal();
        return;
    }
    if (targetUser.role === 'executive' && !isTopAdmin(state.currentUser.role)) {
        showToast('Only the Admin can add or delete an Executive Director.', 'error');
        closeDeleteUserModal();
        return;
    }

    state.users = state.users.filter(u => u.id !== userToDeleteId);
    if (targetUser.role === 'technician') {
        releaseTechnicianTasks(targetUser.username);
    } else if (!isStaffRole(targetUser.role)) {
        // A deleted customer takes their orders and tasks with them.
        purgeOrders(o => String(o.username).toLowerCase() === targetUser.username.toLowerCase());
    }
    saveState();
    closeDeleteUserModal();
    showToast('User successfully deleted!', 'success');
    renderAdminDashboard();
}

// ================= NAVBAR USER STATUS DISPLAY =================
function renderAuthBox() {
    const box = document.getElementById('authNavBox');
    if (state.currentUser) {
        const isNavAdmin = isStaffRole(state.currentUser.role);
        const isTechnicianUser = state.currentUser.role === 'technician';
        let displayName = state.currentUser.name || state.currentUser.username;
        if (isNavAdmin && displayName === 'System Administrator') {
            displayName = 'System Admin';
        }

        const roleLabel = getPositionLabel(state.users.find(u => u.id === state.currentUser.id) || state.currentUser);
        box.innerHTML = `
            <div class="flex items-center space-x-2">
                <button aria-label="${L('Account','الحساب')}" onclick="navigateTo('${isNavAdmin ? 'admin-dashboard' : 'customer-dashboard'}')" class="text-xs font-bold px-2.5 sm:px-3 h-9 sm:h-auto sm:py-2 rounded-xl bg-sky-50 dark:bg-slate-800 border border-sky-200 dark:border-slate-700 text-sky-600 dark:text-sky-400 hover:bg-sky-100 transition flex items-center gap-2 shadow-sm">
                    <i class="fa-solid ${isNavAdmin ? 'fa-user-shield text-amber-500' : (isTechnicianUser ? 'fa-user-gear text-sky-500' : 'fa-circle-user text-sky-500')} text-sm"></i>
                    <span class="whitespace-nowrap hidden sm:inline">${escapeHtml(displayName)}</span>
                    <span class="text-[9px] bg-slate-900 text-white font-extrabold px-1.5 py-0.5 rounded uppercase ml-1 hidden sm:inline">${escapeHtml(roleLabel)}</span>
                </button>
                <button onclick="openLogoutModal()" class="text-xs font-bold text-red-500 hover:text-red-600 px-2 py-1.5 rounded-lg hover:bg-red-50 dark:hover:bg-slate-800 transition" title="Logout">
                    <i class="fa-solid fa-right-from-bracket"></i>
                </button>
            </div>
        `;
    } else {
        box.innerHTML = `
            <button aria-label="${L('Sign in','تسجيل الدخول')}" onclick="openAuthModal()" class="bg-sky-500 hover:bg-sky-600 text-white font-bold px-3 sm:px-4 h-9 sm:h-auto sm:py-2 rounded-xl text-xs uppercase tracking-wider transition shadow-md shadow-sky-500/20 flex items-center gap-2">
                <i class="fa-solid fa-user-plus"></i>
                <span class="hidden sm:inline">${t('btn_login_signup', 'Login / Sign Up')}</span>
            </button>
        `;
    }
}


// ================= HOMEPAGE IMAGE GALLERY (auto-sweep + manual bar, admin-editable) =================
// The banner image itself IS the gallery — there is no separate static hero
// photo. It sweeps automatically every few seconds; hovering pauses it. A
// small dot bar sits at the bottom of the image for manual navigation (the
// images are never repeated in the bar, just indicator dots).
// Head admin / admin can add photos straight from their device and delete
// the current one (stored as compressed base64 in 'ca_home_gallery').
const GALLERY_SWEEP_MS = 6200;
const calmMotion = matchMedia('(prefers-reduced-motion: reduce)');
let galleryPaused = false;
function updateGalleryMotion() {
    const button = document.getElementById('galleryPlayback');
    if (button) {
        button.hidden = calmMotion.matches;
        button.setAttribute('aria-label', galleryPaused ? L('Play slideshow','تشغيل الصور') : L('Pause slideshow','إيقاف الصور'));
        button.innerHTML = galleryPaused ? '<i class="fa-solid fa-play"></i>' : '<i class="fa-solid fa-pause"></i>';
    }
    startHomeGalleryTimer();
}
calmMotion.addEventListener?.('change', updateGalleryMotion);
document.addEventListener('visibilitychange', startHomeGalleryTimer);
function bindGalleryGestures(box) {
    let start;
    box.ontouchstart = event => {
        start = event.touches.length === 1 && !event.target.closest('button') ? event.touches[0] : null;
        stopHomeGalleryTimer();
    };
    box.ontouchcancel = () => { start = null; startHomeGalleryTimer(); };
    box.ontouchend = event => {
        const point = event.changedTouches[0];
        const count = loadHomeGallery().length;
        if (start && point && count > 1) {
            const dx = point.clientX - start.clientX;
            if (Math.abs(dx) > Math.max(38, box.clientWidth * .1) && Math.abs(dx) > 1.6 * Math.abs(point.clientY - start.clientY)) {
                if (dx < 0) stepHomeGallery();
                else jumpHomeGallery((galleryIndex + count - 1) % count);
            }
        }
        start = null;
        startHomeGalleryTimer();
    };
}

const GALLERY_MAX_DIMENSION = 1600;
let galleryIndex = 0;
let galleryTimer = null;

// Gallery is stored in Supabase (table "site_gallery") so it survives deploys,
// and mirrored in localStorage for instant first paint / offline use.
let galleryCache = null;
let galleryLastCloudSync = 0;

function isPlaceholderGalleryItem(g) {
    return !g || !g.url || /^g[123]$/.test(String(g.id || '')) || String(g.url).includes('picsum.photos');
}

function loadHomeGallery() {
    if (galleryCache) return galleryCache;
    try {
        const stored = JSON.parse(localStorage.getItem('ca_home_gallery'));
        if (Array.isArray(stored)) {
            galleryCache = stored.filter(g => !isPlaceholderGalleryItem(g));
            return galleryCache;
        }
    } catch (e) { /* fall through */ }
    galleryCache = []; // no built-in placeholder images any more
    return galleryCache;
}

function saveHomeGallery(images) {
    galleryCache = images;
    localStorage.setItem('ca_home_gallery', JSON.stringify(images));
}

function galleryCloudWarn(error) {
    console.warn('[Gallery Sync]', error && error.message, error);
    const reason = (error && (error.message || error.details || error.code)) || 'unknown error';
    showToast(L('Cloud save failed: ', 'فشل الحفظ السحابي: ') + reason, 'error', 10000);
}

async function galleryCloudInsert(items) {
    if (!supabaseClient) return;
    const base = Date.now();
    const rows = items.map((g, i) => ({
        id: g.id, url: g.url, title: g.title || '', added_by: g.addedBy || '',
        sort_order: g.sort || (base + i)
    }));
    try {
        const { error } = await supabaseClient.from('site_gallery').upsert(rows);
        if (error) galleryCloudWarn(error);
    } catch (err) { galleryCloudWarn(err); }
}

async function galleryCloudDelete(id) {
    if (!supabaseClient || !id) return;
    try {
        const { error } = await supabaseClient.from('site_gallery').delete().eq('id', id);
        if (error) galleryCloudWarn(error);
    } catch (err) { galleryCloudWarn(err); }
}

// Pulls the shared gallery from Supabase (throttled) and re-renders only if it changed.
async function syncHomeGalleryFromCloud(force) {
    if (!supabaseClient) return;
    if (!force && Date.now() - galleryLastCloudSync < 30000) return;
    galleryLastCloudSync = Date.now();
    try {
        const { data, error } = await supabaseClient.from('site_gallery').select('*').order('sort_order', { ascending: true });
        if (error) { console.warn('[Gallery Sync] load failed:', error.message); return; }
        const local = loadHomeGallery();
        if (data && data.length) {
            const remote = data.map(r => ({ id: r.id, url: r.url, title: r.title || '', addedBy: r.added_by || '', sort: r.sort_order }));
            const changed = remote.length !== local.length || remote.some((g, i) => g.id !== local[i].id);
            saveHomeGallery(remote);
            if (changed) {
                if (galleryIndex > remote.length - 1) galleryIndex = 0;
                if (document.getElementById('homeGallerySection')) renderHomeGallery();
            }
        } else if (local.length && typeof canEditAbout === 'function' && canEditAbout()) {
            // First run after deploy: push the images this admin already has on this device to the cloud.
            await galleryCloudInsert(local.map((g, i) => ({ ...g, sort: Date.now() + i })));
        } else if (local.length) {
            saveHomeGallery([]);
            if (document.getElementById('homeGallerySection')) renderHomeGallery();
        }
    } catch (err) { console.warn('[Gallery Sync] exception:', err); }
}
window.syncHomeGalleryFromCloud = syncHomeGalleryFromCloud;

function ensureHomeGallerySection() {
    const home = document.getElementById('view-home');
    if (!home || document.getElementById('homeGallerySection')) return;
    const hero = document.getElementById('homeHeroBleed');
    if (!hero) return;
    const wrap = document.createElement('div');
    wrap.id = 'homeGallerySection';
    hero.appendChild(wrap);
}

function renderHomeGallery() {
    ensureHomeGallerySection();
    const box = document.getElementById('homeGallerySection');
    if (!box) return;
    if (gallerySnapTimeout) { clearTimeout(gallerySnapTimeout); gallerySnapTimeout = null; }
    const canEdit = canEditAbout();
    const images = loadHomeGallery();
    if (galleryIndex > images.length - 1) galleryIndex = 0;

    const slides = images.map(g => `
        <div class="w-full shrink-0">
            <img src="${escapeHtml(g.url)}" onerror="this.onerror=null;this.src=PRODUCT_PLACEHOLDER_IMG" class="home-hero-img w-full object-cover select-none" alt="${escapeHtml(g.title || 'Cooling Art')}">
        </div>`).join('');
    // A clone of the FIRST slide appended after the real last one — lets the
    // track keep sliding forward at the wrap point (…→last→[clone of 1]) and
    // then snap back to the real first slide instantly, so the loop reads as
    // one continuous forward motion (1→2→3→1→2→3…) with no rewind.
    const loopSlide = images.length > 1 ? `
        <div class="w-full shrink-0">
            <img src="${escapeHtml(images[0].url)}" onerror="this.onerror=null;this.src=PRODUCT_PLACEHOLDER_IMG" class="home-hero-img w-full object-cover select-none" alt="${escapeHtml(images[0].title || 'Cooling Art')}">
        </div>` : '';

    // Small dot bar at the bottom of the image — manual navigation only,
    // the images themselves are never repeated here.
    const dots = images.map((g, i) => `
        <button type="button" onclick="jumpHomeGallery(${i})" aria-label="Image ${i + 1} of ${images.length}"
            class="home-gallery-dot rounded-full transition ${i === galleryIndex ? 'w-6 h-2 bg-white' : 'w-2 h-2 bg-white/50 hover:bg-white/80'}"></button>`).join('');

    box.innerHTML = `
    <div dir="ltr">
        <div class="relative group overflow-hidden">
            <div id="homeGalleryTrack" class="flex transition-transform duration-700 ease-in-out" style="transform: translateX(-${galleryIndex * 100}%);">
                ${slides || (canEdit ? `<div class="w-full p-10 text-center text-xs text-slate-400">${L('No images yet — add one from the Admin account.', 'لا توجد صور بعد — أضفها من حساب المسؤول.')}</div>` : '<div class="w-full shrink-0"><img class="home-hero-img w-full object-cover" src="images/1.jpeg" alt="Cooling Art AC service"></div>')}${loopSlide}
            </div>
            ${images.length > 1 ? `
            <button type="button" onclick="stepHomeGallery()" class="absolute right-3 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-black/50 hover:bg-sky-500 text-white flex items-center justify-center transition opacity-0 group-hover:opacity-100" title="${L('Next', 'التالي')}"><i class="fa-solid fa-chevron-right"></i></button>
            <div id="homeGalleryBar" class="absolute bottom-4 sm:bottom-6 left-1/2 -translate-x-1/2 flex items-center gap-1.5 bg-black/35 backdrop-blur-sm rounded-full px-2.5 py-2"><button type="button" id="galleryPlayback" onclick="galleryPaused = !galleryPaused; updateGalleryMotion()"></button>${dots}</div>
            ` : ''}
            ${canEdit ? `
            <div class="absolute top-3 right-3 flex items-center gap-2">
                <input type="file" id="homeGalleryFileInput" accept="image/*" class="hidden" onchange="handleAddGalleryImageFile(event)">
                <button type="button" onclick="document.getElementById('homeGalleryFileInput').click()" title="${L('Add image from device', 'إضافة صورة من الجهاز')}" class="w-9 h-9 rounded-full bg-black/50 hover:bg-sky-500 text-white flex items-center justify-center transition"><i class="fa-solid fa-plus text-xs"></i></button>
                ${images.length ? `<button type="button" onclick="removeHomeGalleryImage()" title="${L('Delete current image', 'حذف الصورة الحالية')}" class="w-9 h-9 rounded-full bg-black/50 hover:bg-red-600 text-white flex items-center justify-center transition"><i class="fa-solid fa-trash-can text-xs"></i></button>` : ''}
            </div>
            ` : ''}
        </div>
    </div>`;

    bindGalleryGestures(box);
    updateGalleryMotion();
}

function startHomeGalleryTimer() {
    stopHomeGalleryTimer();
    if (galleryPaused || calmMotion.matches || document.hidden || getCurrentViewId() !== 'home' || loadHomeGallery().length < 2) return;
    galleryTimer = setInterval(() => stepHomeGallery(true), GALLERY_SWEEP_MS);
}
function stopHomeGalleryTimer() {
    if (galleryTimer) { clearInterval(galleryTimer); galleryTimer = null; }
}
function pauseHomeGallery() { stopHomeGalleryTimer(); }
function resumeHomeGallery() { startHomeGalleryTimer(); }

// Pending "snap back to the real first slide" timer — set right after we
// slide onto the appended clone slide, cleared if the user interacts again
// before it fires.
let gallerySnapTimeout = null;

// Always moves forward one slide — 1→2→3→…→last→1→2→3… — never backward.
function stepHomeGallery(fromTimer) {
    const images = loadHomeGallery();
    if (images.length < 2) return;
    if (gallerySnapTimeout) { clearTimeout(gallerySnapTimeout); gallerySnapTimeout = null; }
    if (galleryIndex >= images.length) {
        galleryIndex = 0;
        applyHomeGalleryIndex(true);
    }
    galleryIndex++;
    applyHomeGalleryIndex();
    if (galleryIndex >= images.length) {
        // We've slid onto the cloned first slide at the end of the track.
        // Once that slide's-worth of animation finishes, snap back to the
        // real first slide with the transition switched off — invisible to
        // the eye since it's the same photo, but resets us to loop again.
        gallerySnapTimeout = setTimeout(() => {
            galleryIndex = 0;
            applyHomeGalleryIndex(true);
            gallerySnapTimeout = null;
        }, 720);
    }
    if (!fromTimer) startHomeGalleryTimer(); // manual use restarts the sweep clock
}

function jumpHomeGallery(i) {
    if (gallerySnapTimeout) { clearTimeout(gallerySnapTimeout); gallerySnapTimeout = null; }
    galleryIndex = i;
    applyHomeGalleryIndex();
    startHomeGalleryTimer();
}

function applyHomeGalleryIndex(instant) {
    const track = document.getElementById('homeGalleryTrack');
    if (track) {
        if (instant) track.style.transitionDuration = '0ms';
        track.style.transform = `translateX(-${galleryIndex * 100}%)`;
        if (instant) {
            void track.offsetWidth; // flush the instant jump before restoring the transition
            track.style.transitionDuration = '';
        }
    }
    const images = loadHomeGallery();
    const activeDot = images.length ? galleryIndex % images.length : 0;
    document.querySelectorAll('.home-gallery-dot').forEach((el, i) => {
        const active = i === activeDot;
        el.className = `home-gallery-dot rounded-full transition ${active ? 'w-6 h-2 bg-white' : 'w-2 h-2 bg-white/50 hover:bg-white/80'}`;
    });
}

// Adds a gallery image picked from the admin's own device — read as a data
// URL, downsized/compressed on a canvas (keeps localStorage usage sane),
// then saved as base64. No external links involved.
function handleAddGalleryImageFile(e) {
    if (!canEditAbout()) {
        showToast(L('Only admins can edit the gallery.', 'المعرض متاح للتعديل من المسؤولين فقط.'), 'error');
        e.target.value = '';
        return;
    }
    const file = e.target.files && e.target.files[0];
    e.target.value = ''; // reset so the same file can be picked again later
    if (!file) return;
    if (!file.type || !file.type.startsWith('image/')) {
        showToast(L('Please choose an image file.', 'يرجى اختيار ملف صورة.'), 'error');
        return;
    }
    const reader = new FileReader();
    reader.onload = ev => {
        const img = new Image();
        img.onload = () => {
            let w = img.width, h = img.height;
            if (w > GALLERY_MAX_DIMENSION) { h = Math.round(h * GALLERY_MAX_DIMENSION / w); w = GALLERY_MAX_DIMENSION; }
            const canvas = document.createElement('canvas');
            canvas.width = w; canvas.height = h;
            canvas.getContext('2d').drawImage(img, 0, 0, w, h);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
            const images = loadHomeGallery();
            const newImg = { id: createDateBasedId('IMG'), url: dataUrl, title: '', addedBy: state.currentUser.username, addedAt: new Date().toISOString(), sort: Date.now() };
            images.push(newImg);
            try {
                saveHomeGallery(images);
                galleryCloudInsert([newImg]);
            } catch (err) {
                showToast(L('Storage is full — delete an old image first.', 'مساحة التخزين ممتلئة — احذف صورة قديمة أولاً.'), 'error');
                return;
            }
            galleryIndex = images.length - 1;
            renderHomeGallery();
            showToast(L('Image added to the gallery.', 'تمت إضافة الصورة إلى المعرض.'), 'success');
        };
        img.onerror = () => showToast(L('Could not read that image.', 'تعذّرت قراءة هذه الصورة.'), 'error');
        img.src = ev.target.result;
    };
    reader.onerror = () => showToast(L('Could not read that image.', 'تعذّرت قراءة هذه الصورة.'), 'error');
    reader.readAsDataURL(file);
}

function removeHomeGalleryImage() {
    if (!canEditAbout()) return;
    const images = loadHomeGallery();
    if (!images.length) return;
    if (!window.confirm(L('Delete the current gallery image?', 'حذف الصورة الحالية من المعرض؟'))) return;
    const removed = images.splice(galleryIndex, 1)[0];
    saveHomeGallery(images);
    if (removed) galleryCloudDelete(removed.id);
    if (galleryIndex > images.length - 1) galleryIndex = Math.max(images.length - 1, 0);
    renderHomeGallery();
    showToast(L('Image removed.', 'تم حذف الصورة.'), 'success');
}

// ================= RENDERING CATALOGS & DASHBOARDS =================
function renderProducts() {
    renderCatalogForms();
    const canEdit = canManageAreas();
    const query = (document.getElementById('productSearch')?.value || '').toLowerCase();
    const grid = document.getElementById('productsGrid');
    const isAr = state.currentLang === 'ar';

    const focusedProduct = productFocusId ? state.products.find(x => x.id === productFocusId) : null;
    const focusBanner = productFocusId ? `
        <div class="col-span-full flex flex-wrap items-center justify-between gap-3 bg-sky-50 dark:bg-slate-800 border border-sky-200 dark:border-slate-700 rounded-2xl px-5 py-3">
            <span class="text-xs font-bold text-slate-700 dark:text-slate-200">${focusedProduct ? L('Showing one product only', 'عرض منتج واحد فقط') : L('This product is not available.', 'هذا المنتج غير متاح.')}</span>
            <button type="button" onclick="navigateTo('products')" class="bg-sky-500 hover:bg-sky-600 text-white font-bold px-4 py-2 rounded-xl text-xs transition">${L('Show all products', 'عرض كل المنتجات')}</button>
        </div>` : '';
    const filtered = productFocusId
        ? (focusedProduct ? [focusedProduct] : [])
        : state.products.filter(p => String(p.name || '').toLowerCase().includes(query) || String(p.specs || '').toLowerCase().includes(query));

    grid.innerHTML = focusBanner + filtered.map(p => {
        const tr = (isAr && PRODUCT_TRANSLATIONS[p.id]) ? PRODUCT_TRANSLATIONS[p.id] : null;
        return `
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm flex flex-col justify-between group">
            <div>
                <div class="h-48 overflow-hidden bg-slate-100">
                    <img src="${escapeHtml(p.image || PRODUCT_PLACEHOLDER_IMG)}" onerror="this.onerror=null;this.src=PRODUCT_PLACEHOLDER_IMG" class="w-full h-full object-cover group-hover:scale-105 transition duration-500">
                </div>
                ${canEdit ? `<div class="flex items-center justify-end gap-2 px-4 pt-3"><button type="button" onclick="copyProductLink('${p.id}')" class="w-8 h-8 rounded-full bg-emerald-50 dark:bg-slate-800 text-emerald-600 hover:bg-emerald-500 hover:text-white flex items-center justify-center transition" title="${L('Copy direct link to this product', 'نسخ رابط مباشر لهذا المنتج')}"><i class="fa-solid fa-link text-xs"></i></button><button type="button" onclick="openEditProductModal('${p.id}')" class="w-8 h-8 rounded-full bg-sky-50 dark:bg-slate-800 text-sky-600 hover:bg-sky-500 hover:text-white flex items-center justify-center transition" title="${L('Edit product', 'تعديل المنتج')}"><i class="fa-solid fa-pen text-xs"></i></button><button type="button" onclick="removeProduct('${p.id}')" class="w-8 h-8 rounded-full bg-red-50 dark:bg-slate-800 text-red-500 hover:bg-red-500 hover:text-white flex items-center justify-center transition" title="${L('Remove product', 'حذف المنتج')}"><i class="fa-solid fa-trash-can text-xs"></i></button></div>` : ''}
                <div class="p-5 space-y-2">
                    <span class="inline-block bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-bold px-2.5 py-1 rounded-full uppercase">${escapeHtml(tr ? tr.category : p.category)}</span>
                    <h3 class="font-bold text-base leading-snug">${escapeHtml(tr ? tr.name : p.name)}</h3>
                    <p class="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">${escapeHtml(tr ? tr.specs : (p.specs || ''))}</p>
                </div>
            </div>
            <div class="p-5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between">
                <div>
                    <span class="text-[10px] text-slate-400 uppercase font-bold block">${t('price_label', 'Price')}</span>
                    <span class="text-lg font-extrabold text-sky-600 dark:text-sky-400">${Number(p.price).toLocaleString()} ${t('egp_symbol', 'EGP')}</span>
                    <span class="block text-[10px] font-bold ${p.outOfStock ? 'text-red-500' : 'text-emerald-500'}">${p.outOfStock ? t('out_of_stock') : t('in_stock')}</span>
                </div>
                ${p.outOfStock
                ? `<button disabled class="bg-slate-200 dark:bg-slate-800 text-slate-400 font-bold px-4 py-2 rounded-xl text-xs cursor-not-allowed uppercase">${t('out_of_stock')}</button>`
                : `<button onclick="orderProductById('${p.id}')" class="bg-sky-500 hover:bg-sky-600 text-white font-bold px-4 py-2 rounded-xl text-xs transition">${t('btn_order_unit', 'Order Unit')}</button>`}
            </div>
        </div>`;
    }).join('');
}

let repairAppliance = 'ac';

function selectRepairAppliance(key) {
    repairAppliance = key;
    renderTechServices();
}

function bookApplianceRepair() {
    openOrderCheckout(applianceLabel(repairAppliance) + ' - ' + L('Repair', 'صيانة'), 0, 'Tech Fix Service', repairAppliance);
}

function renderTechServices() {
    renderAreasManager();
    renderCatalogForms();
    const canEdit = canManageAreas();
    const isAr = state.currentLang === 'ar';
    const grid = document.getElementById('techServicesGrid');
    const picker = document.getElementById('repairAppliances');
    picker.hidden = !!serviceFocusId;
    picker.innerHTML = Object.keys(APPLIANCES).map(key => `
        <button type="button" aria-pressed="${key === repairAppliance}" onclick="selectRepairAppliance('${key}')"
            class="rounded-xl px-3 py-3 text-xs font-bold transition ${key === repairAppliance ? 'bg-sky-600 text-white' : 'bg-slate-100 dark:bg-slate-800 hover:text-sky-500'}">
            ${applianceLabel(key)}
        </button>`).join('');
    if (!serviceFocusId && repairAppliance !== 'ac') {
        grid.innerHTML = `<div class="col-span-full flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <div><h3 class="font-bold">${applianceLabel(repairAppliance)}</h3>
            <p class="text-sm mt-1 text-slate-500 dark:text-slate-400">${L('Book an on-site inspection. Pay the technician after the visit.', 'احجز زيارة للفحص وادفع للفني بعد الزيارة.')}</p></div>
            <button type="button" onclick="bookApplianceRepair()" class="rounded-xl bg-sky-600 hover:bg-sky-700 px-5 py-3 text-white text-sm font-bold">${t('btn_book_repair', 'Book Repair')}</button>
        </div>`;
        return;
    }
    const focused = serviceFocusId ? state.services.find(x => x.id === serviceFocusId) : null;
    const focusBanner = serviceFocusId ? `
        <div class="col-span-full flex flex-wrap items-center justify-between gap-3 bg-sky-50 dark:bg-slate-800 border border-sky-200 dark:border-slate-700 rounded-2xl px-5 py-3">
            <span class="text-xs font-bold text-slate-700 dark:text-slate-200">${focused ? L('Showing one service only', 'عرض خدمة واحدة فقط') : L('This service is not available.', 'هذه الخدمة غير متاحة.')}</span>
            <button type="button" onclick="navigateTo('tech-fix')" class="bg-sky-500 hover:bg-sky-600 text-white font-bold px-4 py-2 rounded-xl text-xs transition">${L('Show all services', 'عرض كل الخدمات')}</button>
        </div>` : '';
    const listToShow = serviceFocusId ? (focused ? [focused] : []) : state.services;
    grid.innerHTML = focusBanner + listToShow.map(s => {
        const tr = (isAr && SERVICE_TRANSLATIONS[s.id]) ? SERVICE_TRANSLATIONS[s.id] : null;
        return `
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm flex flex-col justify-between group">
            <div>
                <div class="h-48 overflow-hidden bg-slate-100 relative">
                    <img src="${escapeHtml(s.image || PRODUCT_PLACEHOLDER_IMG)}" onerror="this.onerror=null;this.src=PRODUCT_PLACEHOLDER_IMG" class="w-full h-full object-cover group-hover:scale-105 transition duration-500">
                    
                    
                </div>
                ${canEdit ? `<div class="flex items-center justify-end gap-2 px-4 pt-3"><button type="button" onclick="copyServiceLink('${s.id}')" class="w-8 h-8 rounded-full bg-emerald-50 dark:bg-slate-800 text-emerald-600 hover:bg-emerald-500 hover:text-white flex items-center justify-center transition" title="${L('Copy direct link to this service', 'نسخ رابط مباشر لهذه الخدمة')}"><i class="fa-solid fa-link text-xs"></i></button><button type="button" onclick="openEditServiceModal('${s.id}')" class="w-8 h-8 rounded-full bg-sky-50 dark:bg-slate-800 text-sky-600 hover:bg-sky-500 hover:text-white flex items-center justify-center transition" title="${L('Edit service', 'تعديل الخدمة')}"><i class="fa-solid fa-pen text-xs"></i></button><button type="button" onclick="removeService('${s.id}')" class="w-8 h-8 rounded-full bg-red-50 dark:bg-slate-800 text-red-500 hover:bg-red-500 hover:text-white flex items-center justify-center transition" title="${L('Remove service', 'حذف الخدمة')}"><i class="fa-solid fa-trash-can text-xs"></i></button></div>` : ''}
                <div class="p-5 space-y-2">
                    <span class="inline-block bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-bold px-2.5 py-1 rounded-full uppercase">${s.id === 's5' ? L('Insurance', 'تأمين') : L('Repair Service', 'خدمة صيانة')}</span>
                    <h3 class="font-bold text-base leading-snug">${escapeHtml(tr ? tr.name : s.name)}</h3>
                    <p class="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">${escapeHtml(tr ? tr.desc : (s.desc || ''))}</p>
                </div>
            </div>
            <div class="p-5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between">
                <div>
                    <span class="text-[10px] text-slate-400 uppercase font-bold block">${t('price_label', 'Price')}</span>
                    <span class="text-lg font-extrabold text-sky-600 dark:text-sky-400">${Number(s.price).toLocaleString()} ${t('egp_symbol', 'EGP')}</span>
                </div>
                <button onclick="bookServiceById('${s.id}')" class="bg-sky-500 hover:bg-sky-600 text-white font-bold px-4 py-2 rounded-xl text-xs transition">
                    ${t('btn_book_repair', 'Book Repair')}
                </button>
            </div>
        </div>`;
    }).join('');
}

// ================= CATALOG MANAGER (head admin / admin add products & services) =================
const PRODUCT_PLACEHOLDER_IMG = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="100%" height="100%" fill="#e2e8f0"/><text x="50%" y="50%" fill="#94a3b8" font-family="sans-serif" font-size="28" text-anchor="middle" dominant-baseline="middle">No image</text></svg>');
const CATALOG_INPUT_CLS = 'w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-3 focus:outline-none focus:ring-2 focus:ring-sky-500';
const CATALOG_CARD_CLS = 'bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 space-y-4 text-xs shadow-sm';

function orderProductById(id) {
    const p = state.products.find(x => x.id === id);
    if (!p) return;
    if (p.outOfStock) {
        showToast(L('This item is currently Out of Stock.', 'هذا المنتج نفدت كميته حالياً.'), 'error');
        return;
    }
    openOrderCheckout(p.name, p.price, 'Product');
}

// Admin only: copies a link that opens the Repairs page with just this one service.
function getServiceLink(id) {
    return location.href.split('#')[0] + '#service/' + encodeURIComponent(id);
}

function getVideoLink(id) {
    return location.href.split('#')[0] + '#video/' + encodeURIComponent(id);
}

function getProductLink(id) {
    return location.href.split('#')[0] + '#product/' + encodeURIComponent(id);
}

function copyLinkToClipboard(link, doneMsg) {
    const done = () => showToast(doneMsg, 'success');
    const fallback = () => {
        const ta = document.createElement('textarea');
        ta.value = link;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); done(); } catch (e) { window.prompt(L('Copy this link:', 'انسخ هذا الرابط:'), link); }
        document.body.removeChild(ta);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(done, fallback);
    else fallback();
}

function copyServiceLink(id) {
    if (!canManageAreas()) return;
    copyLinkToClipboard(getServiceLink(id), L('Service link copied.', 'تم نسخ رابط الخدمة.'));
}

function copyVideoLink(id) {
    if (!canEditAbout()) return;
    copyLinkToClipboard(getVideoLink(id), L('Video link copied.', 'تم نسخ رابط الفيديو.'));
}

function copyProductLink(id) {
    if (!canManageAreas()) return;
    copyLinkToClipboard(getProductLink(id), L('Product link copied.', 'تم نسخ رابط المنتج.'));
}

function bookServiceById(id) {
    const s = state.services.find(x => x.id === id);
    if (!s) return;
    if (s.id === 's5') {
        openInsuranceModal();
        return;
    }
    const type = s.id === 's5' ? 'Product' : 'Tech Fix Service';
    openOrderCheckout(s.name, s.price, type);
}

function renderCatalogForms() {
    const allowed = canManageAreas();
    const pBox = document.getElementById('adminProductFormBox');
    const sBox = document.getElementById('adminServiceFormBox');

    if (pBox) {
        if (!allowed) pBox.innerHTML = '';
        else if (!pBox.firstElementChild) {
            pBox.innerHTML = `
            <form onsubmit="handleAddProductSubmit(event)" class="${CATALOG_CARD_CLS}">
                <h3 class="font-bold text-sm flex items-center gap-2"><i class="fa-solid fa-plus text-sky-500"></i> ${L('Add New Product', 'إضافة منتج جديد')}</h3>
                <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <input type="text" id="newProductName" required maxlength="80" placeholder="${L('Product name, e.g., Carrier 3 HP Split AC', 'اسم المنتج')}" class="${CATALOG_INPUT_CLS}">
                    <input type="text" id="newProductCategory" list="productCategoryList" required maxlength="40" placeholder="${L('Category, e.g., Split AC', 'الفئة، مثال: تكييف سبليت')}" class="${CATALOG_INPUT_CLS}">
                    <datalist id="productCategoryList"></datalist>
                    <input type="number" id="newProductPrice" required min="1" step="any" placeholder="${L('Price (EGP)', 'السعر (جنيه)')}" class="${CATALOG_INPUT_CLS}">
                    <label class="flex items-center gap-2 ${CATALOG_INPUT_CLS} cursor-pointer font-bold text-red-500"><input type="checkbox" id="newProductOutOfStock" class="accent-red-500"> ${L('Out of Stock', 'نفدت الكمية')}</label>
                    ${imagePickFieldHtml('newProductImage', 'newProductImagePreview', 'previewNewProductImage')}
                    <textarea id="newProductSpecs" rows="2" maxlength="200" placeholder="${L('Short specs / description', 'مواصفات مختصرة / وصف')}" class="md:col-span-2 ${CATALOG_INPUT_CLS}"></textarea>
                </div>
                <button type="submit" class="inline-flex items-center gap-2 bg-sky-500 hover:bg-sky-600 text-white font-bold px-5 py-3 rounded-xl uppercase tracking-wider transition"><i class="fa-solid fa-plus"></i> ${L('Add Product', 'إضافة المنتج')}</button>
            </form>`;
        }
        const dl = document.getElementById('productCategoryList');
        if (dl) dl.innerHTML = [...new Set(state.products.map(p => p.category).filter(Boolean))].map(c => `<option value="${escapeHtml(c)}"></option>`).join('');
    }

    if (sBox) {
        if (!allowed) sBox.innerHTML = '';
        else if (!sBox.firstElementChild) {
            sBox.innerHTML = `
            <form onsubmit="handleAddServiceSubmit(event)" class="${CATALOG_CARD_CLS}">
                <h3 class="font-bold text-sm flex items-center gap-2"><i class="fa-solid fa-plus text-sky-500"></i> ${L('Add New Service', 'إضافة خدمة جديدة')}</h3>
                <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <input type="text" id="newServiceName" required maxlength="80" placeholder="${L('Service name, e.g., Split AC Deep Cleaning', 'اسم الخدمة')}" class="${CATALOG_INPUT_CLS}">
                    <input type="number" id="newServicePrice" required min="0" step="any" placeholder="${L('Price (EGP)', 'السعر (جنيه)')}" class="${CATALOG_INPUT_CLS}">
                    ${imagePickFieldHtml('newServiceImage', 'newServiceImagePreview', 'previewNewServiceImage')}
                    <textarea id="newServiceDesc" rows="2" maxlength="200" placeholder="${L('Short description', 'وصف مختصر')}" class="md:col-span-2 ${CATALOG_INPUT_CLS}"></textarea>
                </div>
                <button type="submit" class="inline-flex items-center gap-2 bg-sky-500 hover:bg-sky-600 text-white font-bold px-5 py-3 rounded-xl uppercase tracking-wider transition"><i class="fa-solid fa-plus"></i> ${L('Add Service', 'إضافة الخدمة')}</button>
            </form>`;
        }
    }
}

// Holds the compressed data URL picked in the "Add Product" / "Add Service"
// forms, set by the preview handlers below and consumed on submit.
let pendingNewProductImage = null;
let pendingNewServiceImage = null;
const previewNewProductImage = makeImagePickHandler(v => pendingNewProductImage = v, 'newProductImagePreview');
const previewNewServiceImage = makeImagePickHandler(v => pendingNewServiceImage = v, 'newServiceImagePreview');

function handleAddProductSubmit(e) {
    e.preventDefault();
    if (!canManageAreas()) { showToast(L('Only the head admin or an admin can add products.', 'فقط المدير العام أو المشرف يمكنه إضافة منتجات.'), 'error'); return; }
    const clean = v => v.trim().replace(/\s+/g, ' ');
    const name = clean(document.getElementById('newProductName').value);
    const category = clean(document.getElementById('newProductCategory').value);
    const price = Number(document.getElementById('newProductPrice').value);
    const image = pendingNewProductImage || '';
    const specs = clean(document.getElementById('newProductSpecs').value);

    if (!name || !category || !(price > 0)) { showToast(L('Please enter a name, category and a valid price.', 'يرجى إدخال الاسم والفئة وسعر صحيح.'), 'error'); return; }
    if (state.products.some(p => String(p.name).toLowerCase() === name.toLowerCase())) { showToast(L(`"${name}" already exists.`, `"${name}" موجود بالفعل.`), 'error'); return; }

    state.products.push({ id: 'p' + Date.now(), name, category, price, specs, image, outOfStock: !!(document.getElementById('newProductOutOfStock') && document.getElementById('newProductOutOfStock').checked) });
    saveState();
    e.target.reset();
    pendingNewProductImage = null;
    const preview = document.getElementById('newProductImagePreview');
    if (preview) preview.innerHTML = '<i class="fa-solid fa-image"></i>';
    renderProducts();
    showToast(L(`Product "${name}" added.`, `تمت إضافة المنتج "${name}".`), 'success');
}

function handleAddServiceSubmit(e) {
    e.preventDefault();
    if (!canManageAreas()) { showToast(L('Only the head admin or an admin can add services.', 'فقط المدير العام أو المشرف يمكنه إضافة خدمات.'), 'error'); return; }
    const clean = v => v.trim().replace(/\s+/g, ' ');
    const name = clean(document.getElementById('newServiceName').value);
    const price = Number(document.getElementById('newServicePrice').value);
    const desc = clean(document.getElementById('newServiceDesc').value);

    if (!name || !(price >= 0) || document.getElementById('newServicePrice').value === '') { showToast(L('Please enter a name and a valid price.', 'يرجى إدخال الاسم وسعر صحيح.'), 'error'); return; }
    if (state.services.some(s => String(s.name).toLowerCase() === name.toLowerCase())) { showToast(L(`"${name}" already exists.`, `"${name}" موجودة بالفعل.`), 'error'); return; }

    const svcImage = pendingNewServiceImage || '';
    state.services.push({ id: 's' + Date.now(), name, price, desc, image: svcImage });
    saveState();
    e.target.reset();
    pendingNewServiceImage = null;
    const preview = document.getElementById('newServiceImagePreview');
    if (preview) preview.innerHTML = '<i class="fa-solid fa-image"></i>';
    renderTechServices();
    showToast(L(`Service "${name}" added.`, `تمت إضافة الخدمة "${name}".`), 'success');
}

function removeProduct(id) {
    if (!canManageAreas()) return;
    const p = state.products.find(x => x.id === id);
    if (!p || !window.confirm(L(`Remove "${p.name}" from the products?`, `حذف "${p.name}" من المنتجات؟`))) return;
    state.products = state.products.filter(x => x.id !== id);
    saveState();
    renderProducts();
}

function removeService(id) {
    if (!canManageAreas()) return;
    const s = state.services.find(x => x.id === id);
    if (!s || !window.confirm(L(`Remove "${s.name}" from the services?`, `حذف "${s.name}" من الخدمات؟`))) return;
    state.services = state.services.filter(x => x.id !== id);
    saveState();
    renderTechServices();
}

// ================= POLICIES (head admin / admin can edit) =================
let policyEditing = false;
let whoEditing = false;

function loadPolicyOverrides() {
    try {
        const stored = JSON.parse(localStorage.getItem('ca_policies'));
        if (stored && typeof stored === 'object') return stored;
    } catch (e) { /* no edits saved yet */ }
    return {};
}

function getPolicyDefaults() {
    return {
        title: t('terms_title'),
        subtitle: t('terms_subtitle'),
        intro: t('terms_intro'),
        fee: t('terms_fee'),
        terms: [1, 2, 3, 4].map(i => t('term_' + i)),
        voidTitle: t('void_warning'),
        voids: [1, 2, 3].map(i => t('void_' + i)),
        notCoveredTitle: t('not_covered_title'),
        notCovered: [1, 2, 3, 4].map(i => t('not_covered_' + i)),
        whoTitle: t('who_we_are_title'),
        who: t('who_we_are_text')
    };
}

// Edits are saved per language, so the English and Arabic versions can be edited separately.
function getPolicy() {
    const saved = loadPolicyOverrides()[state.currentLang || 'en'] || {};
    return { ...getPolicyDefaults(), ...saved };
}

function startWhoEdit() { if (canManageAreas()) { whoEditing = true; renderPolicies(); } }
function cancelWhoEdit() { whoEditing = false; renderPolicies(); }
function saveWhoEdit() {
    if (!canManageAreas()) return;
    const whoTitle = document.getElementById('polWhoTitleInline').value.trim();
    const who = document.getElementById('polWhoInline').value.trim();
    if (!whoTitle || !who) { showToast(L('Heading and paragraph cannot be empty.', 'العنوان والنص لا يمكن أن يكونا فارغين.'), 'error'); return; }
    const all = loadPolicyOverrides();
    const lang = state.currentLang || 'en';
    all[lang] = { ...(all[lang] || {}), whoTitle, who };
    localStorage.setItem('ca_policies', JSON.stringify(all));
    whoEditing = false;
    renderPolicies();
    showToast(L('Who We Are updated.', 'تم تحديث "من نحن".'), 'success');
}

function startPolicyEdit() { if (canManageAreas()) { policyEditing = true; renderPolicies(); } }
function cancelPolicyEdit() { policyEditing = false; renderPolicies(); }

function savePolicyEdit() {
    if (!canManageAreas()) return;
    const val = id => document.getElementById(id).value.trim();
    const lines = id => document.getElementById(id).value.split('\n').map(s => s.trim()).filter(Boolean);
    const data = {
        title: val('polTitle'), subtitle: val('polSubtitle'), intro: val('polIntro'), fee: val('polFee'),
        terms: lines('polTerms'), voidTitle: val('polVoidTitle'), voids: lines('polVoids'),
        notCoveredTitle: val('polNotCoveredTitle'), notCovered: lines('polNotCovered'),
        whoTitle: val('polWhoTitle'), who: val('polWho')
    };
    if (!data.title) { showToast(L('The policy needs a title.', 'يجب أن يحتوي النص على عنوان.'), 'error'); return; }
    const all = loadPolicyOverrides();
    all[state.currentLang || 'en'] = data;
    localStorage.setItem('ca_policies', JSON.stringify(all));
    policyEditing = false;
    renderPolicies();
    showToast(L('Policy updated.', 'تم تحديث السياسة.'), 'success');
}

function resetPolicyEdit() {
    if (!canManageAreas()) return;
    if (!window.confirm(L('Restore the original policy text?', 'استعادة نص السياسة الأصلي؟'))) return;
    const all = loadPolicyOverrides();
    delete all[state.currentLang || 'en'];
    localStorage.setItem('ca_policies', JSON.stringify(all));
    policyEditing = false;
    renderPolicies();
    showToast(L('Original policy restored.', 'تمت استعادة السياسة الأصلية.'), 'success');
}

function renderWhoCard() {
    const box = document.getElementById('whoCard');
    if (!box) return;
    const canEdit = canManageAreas();
    if (!canEdit) whoEditing = false;
    const p = getPolicy();
    const cardCls = 'bg-white dark:bg-slate-900 p-6 md:p-8 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-4 shadow-sm';
    if (whoEditing && canEdit) {
        box.innerHTML = `
        <div class="${cardCls}">
            <input type="text" id="polWhoTitleInline" value="${escapeHtml(p.whoTitle)}" class="${CATALOG_INPUT_CLS} text-sm font-bold">
            <textarea id="polWhoInline" rows="4" class="${CATALOG_INPUT_CLS} text-sm leading-relaxed">${escapeHtml(p.who)}</textarea>
            <div class="flex flex-wrap gap-3 text-xs">
                <button type="button" onclick="saveWhoEdit()" class="bg-sky-500 hover:bg-sky-600 text-white font-bold px-5 py-2.5 rounded-xl uppercase tracking-wider transition">${L('Save', 'حفظ')}</button>
                <button type="button" onclick="cancelWhoEdit()" class="bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 font-bold px-5 py-2.5 rounded-xl uppercase tracking-wider transition">${L('Cancel', 'إلغاء')}</button>
            </div>
        </div>`;
        return;
    }
    box.innerHTML = `
    <div class="${cardCls}">
        <div class="flex items-center justify-between gap-3">
            <h1 class="text-2xl font-bold flex items-center gap-3"><i class="fa-solid fa-building text-sky-500"></i> ${escapeHtml(p.whoTitle)}</h1>
            ${canEdit ? `<button type="button" onclick="startWhoEdit()" class="shrink-0 inline-flex items-center gap-2 bg-slate-100 dark:bg-slate-800 hover:bg-sky-100 dark:hover:bg-slate-700 font-bold px-3 py-2 rounded-xl text-xs transition"><i class="fa-solid fa-pen"></i> ${L('Edit', 'تعديل')}</button>` : ''}
        </div>
        <p class="text-sm text-slate-600 dark:text-slate-300 font-medium leading-relaxed">${escapeHtml(p.who)}</p>
    </div>`;
}

function renderPolicies() {
    renderWhoCard();
    const box = document.getElementById('policyCard');
    if (!box) return;
    const canEdit = canManageAreas();
    if (!canEdit) policyEditing = false;
    const p = getPolicy();
    const cardCls = 'bg-white dark:bg-slate-900 p-8 md:p-10 rounded-3xl border border-slate-200 dark:border-slate-800 space-y-8 shadow-sm';

    if (policyEditing) {
        const lbl = txt => `<label class="block text-[11px] font-bold uppercase text-slate-500 mb-1">${txt}</label>`;
        const input = (id, v) => `<input type="text" id="${id}" value="${escapeHtml(v)}" class="${CATALOG_INPUT_CLS} text-sm">`;
        const area = (id, v, rows) => `<textarea id="${id}" rows="${rows}" class="${CATALOG_INPUT_CLS} text-sm leading-relaxed">${escapeHtml(v)}</textarea>`;
        const hint = L('one item per line', 'عنصر في كل سطر');
        box.innerHTML = `
        <div class="${cardCls}">
            <div class="flex flex-wrap items-center justify-between gap-3">
                <h3 class="font-extrabold text-lg flex items-center gap-2"><i class="fa-solid fa-pen-to-square text-sky-500"></i> ${L('Edit Policy', 'تعديل السياسة')}</h3>
                <span class="text-[11px] font-bold text-slate-400">${L('Editing the English version — switch language to edit the Arabic one.', 'تعدّل الآن النسخة العربية — غيّر اللغة لتعديل النسخة الإنجليزية.')}</span>
            </div>
            <div class="space-y-4">
                <div>${lbl(L('Title', 'العنوان'))}${input('polTitle', p.title)}</div>
                <div>${lbl(L('Subtitle', 'العنوان الفرعي'))}${input('polSubtitle', p.subtitle)}</div>
                <div>${lbl(L('Intro text', 'النص التمهيدي'))}${area('polIntro', p.intro, 3)}</div>
                <div>${lbl(L('Highlighted fee text', 'نص الرسوم المميز'))}${input('polFee', p.fee)}</div>
                <div>${lbl(L('What the plan covers', 'ما يغطيه البرنامج') + ' — ' + hint)}${area('polTerms', p.terms.join('\n'), 5)}</div>
                <div>${lbl(L('"Void" warning heading', 'عنوان حالات الإلغاء'))}${input('polVoidTitle', p.voidTitle)}</div>
                <div>${lbl(L('Cases where the plan is void', 'حالات إلغاء التأمين') + ' — ' + hint)}${area('polVoids', p.voids.join('\n'), 4)}</div>
                <div>${lbl(L('"Not covered" heading', 'عنوان الأعمال غير المشمولة'))}${input('polNotCoveredTitle', p.notCoveredTitle)}</div>
                <div>${lbl(L('Work not covered', 'الأعمال غير المشمولة') + ' — ' + hint)}${area('polNotCovered', p.notCovered.join('\n'), 5)}</div>
                <div>${lbl(L('\"Who we are\" heading', 'عنوان \"من نحن\"'))}${input('polWhoTitle', p.whoTitle)}</div>
                <div>${lbl(L('Who we are (company definition)', 'من نحن (تعريف الشركة)'))}${area('polWho', p.who, 4)}</div>
            </div>
            <div class="flex flex-wrap gap-3 text-xs">
                <button type="button" onclick="savePolicyEdit()" class="bg-sky-500 hover:bg-sky-600 text-white font-bold px-5 py-3 rounded-xl uppercase tracking-wider transition">${L('Save Changes', 'حفظ التعديلات')}</button>
                <button type="button" onclick="cancelPolicyEdit()" class="bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 font-bold px-5 py-3 rounded-xl uppercase tracking-wider transition">${L('Cancel', 'إلغاء')}</button>
                <button type="button" onclick="resetPolicyEdit()" class="ms-auto text-red-500 hover:bg-red-50 dark:hover:bg-slate-800 font-bold px-4 py-3 rounded-xl transition">${L('Restore original', 'استعادة الأصل')}</button>
            </div>
        </div>`;
        return;
    }

    const list = (items, cls, tag = 'ul', listCls = 'list-disc') => `
        <${tag} class="text-sm sm:text-base ${cls} leading-relaxed space-y-2.5 ${listCls} pr-5 rtl:pr-0 rtl:pl-5 pl-5">
            ${items.map(i => `<li>${escapeHtml(i)}</li>`).join('')}
        </${tag}>`;

    box.innerHTML = `
    <div class="${cardCls}">
        <div class="flex items-center gap-4">
            <div class="w-12 h-12 rounded-xl bg-sky-100 dark:bg-sky-950 text-sky-500 flex items-center justify-center font-extrabold text-xl shrink-0">
                <i class="fa-solid fa-clipboard-check"></i>
            </div>
            <div class="flex-1 min-w-0">
                <h3 class="font-extrabold text-lg sm:text-xl text-slate-900 dark:text-white">${escapeHtml(p.title)}</h3>
                <p class="text-xs sm:text-sm font-semibold text-slate-400 mt-0.5">${escapeHtml(p.subtitle)}</p>
            </div>
            ${canEdit ? `<button type="button" onclick="startPolicyEdit()" class="shrink-0 inline-flex items-center gap-2 bg-sky-500 hover:bg-sky-600 text-white font-bold px-4 py-2.5 rounded-xl text-xs transition"><i class="fa-solid fa-pen"></i> ${L('Edit', 'تعديل')}</button>` : ''}
        </div>

        <div class="space-y-3">
            <p class="text-sm sm:text-base text-slate-700 dark:text-slate-200 font-semibold leading-relaxed">${escapeHtml(p.intro)}<strong class="text-sky-600 dark:text-sky-400 font-extrabold">${escapeHtml(p.fee)}</strong>.</p>
            ${list(p.terms, 'text-slate-600 dark:text-slate-300 font-medium')}
        </div>

        <div class="rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 p-6 space-y-4">
            <span class="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-red-500 text-white text-xs font-extrabold uppercase tracking-wide">
                <i class="fa-solid fa-triangle-exclamation"></i> <span>${escapeHtml(t('please_note'))}</span>
            </span>
            <p class="text-sm sm:text-base font-extrabold text-red-700 dark:text-red-400">${escapeHtml(p.voidTitle)}</p>
            ${list(p.voids, 'font-semibold text-red-600 dark:text-red-300', 'ol', 'list-decimal')}
        </div>

        <div class="space-y-3">
            <p class="text-sm sm:text-base font-extrabold text-slate-800 dark:text-slate-100">${escapeHtml(p.notCoveredTitle)}</p>
            ${list(p.notCovered, 'font-medium text-slate-600 dark:text-slate-300')}
        </div>

        <p class="text-xs sm:text-sm font-semibold text-slate-500 dark:text-slate-400 pt-4 border-t border-slate-100 dark:border-slate-800 leading-relaxed">
            <span>${escapeHtml(t('auth_center_note'))}</span><a href="javascript:void(0)" onclick="navigateTo('contact')" class="text-sky-500 font-extrabold hover:underline">${escapeHtml(t('nav_contact'))}</a> <span>${escapeHtml(t('or_call_report'))}</span>
        </p>
    </div>`;
}

function clearCheckoutErrors() {
    const txErr = document.getElementById('orderTxRefError');
    if (txErr) txErr.classList.add('hidden');
    const unitErr = document.getElementById('orderRepairUnitError');
    if (unitErr) unitErr.classList.add('hidden');
    const insErr = document.getElementById('insuranceTxRefError');
    if (insErr) insErr.classList.add('hidden');
    const serialErr = document.getElementById('insuranceUnitRefError');
    if (serialErr) serialErr.classList.add('hidden');
}

let pendingCheckoutOrder = null;

function openOrderCheckout(title, price, type, appliance = 'ac') {
    if (!state.currentUser) {
        showToast(state.currentLang === 'ar' ? 'يرجى تسجيل الدخول أولاً!' : 'Please login to place an order!', 'error');
        openAuthModal();
        return;
    }

    const isRepair = type === 'Tech Fix Service';
    pendingCheckoutOrder = { title, price, type, isRepair, appliance };

    clearCheckoutErrors();

    const modal = document.getElementById('orderCheckoutModal');
    const titleBox = document.getElementById('orderCheckoutTitle');
    const subtitleBox = document.getElementById('orderCheckoutSubtitle');
    const itemBox = document.getElementById('orderCheckoutItem');
    const amountBox = document.getElementById('orderCheckoutAmount');
    const gatewaySection = document.getElementById('orderGatewaySection');
    const instapayDetails = document.getElementById('orderInstapayDetails');
    const vodafoneDetails = document.getElementById('orderVodafoneDetails');
    const txRefSection = document.getElementById('orderTxRefSection');
    const txRefInput = document.getElementById('orderCheckoutTxRef');
    const repairUnitSection = document.getElementById('orderRepairUnitSection');
    const repairUnitInput = document.getElementById('orderCheckoutUnit');
    const locationSelect = document.getElementById('orderCheckoutLocation');
    const submitBtn = document.getElementById('orderCheckoutSubmitBtn');
    const form = document.getElementById('orderCheckoutForm');

    // Repair bookings: only the real service areas (no "Other Area").
    // Product orders: service areas + "Other Area" (customer types their own place).
    if (locationSelect) locationSelect.innerHTML = getLocationOptionsHtml('', !isRepair);
    if (form) form.reset();
    resetLocationShareUi();
    if (itemBox) itemBox.innerText = title;

    if (isRepair) {
        // FOR REPAIRS: NO price, NO payment gateways, NO sender phone
        // ONLY Location + Unit to be checked
        if (titleBox) titleBox.innerText = t('complete_repair_title', 'Book Repair Inspection');
        if (subtitleBox) subtitleBox.innerText = L('Select your location and describe the appliance to be checked.', 'اختر منطقتك واكتب بيانات الجهاز المطلوب فحصه.');
        if (amountBox) amountBox.classList.add('hidden');
        if (gatewaySection) gatewaySection.classList.add('hidden');
        if (instapayDetails) instapayDetails.classList.add('hidden');
        if (vodafoneDetails) vodafoneDetails.classList.add('hidden');
        if (txRefSection) txRefSection.classList.add('hidden');
        if (txRefInput) txRefInput.removeAttribute('required');

        if (repairUnitSection) repairUnitSection.classList.remove('hidden');
        if (repairUnitInput) {
            repairUnitInput.setAttribute('required', 'required');
            repairUnitInput.placeholder = appliance === 'ac' ? t('unit_to_check_placeholder', 'AC model')
                : L('Brand, model and issue', 'الماركة والموديل والعطل');
            repairUnitInput.value = '';
        }
        if (submitBtn) submitBtn.innerText = t('btn_confirm_repair', 'Confirm Repair Booking');
    } else {
        // FOR PRODUCT ORDERS: Price, Payment gateways, Sender phone / reference, Location
        if (titleBox) titleBox.innerText = t('complete_order_title', 'Complete Order');
        if (subtitleBox) subtitleBox.innerText = t('checkout_subtitle', 'Choose a payment method and complete the request details below.');
        if (amountBox) {
            amountBox.classList.remove('hidden');
            amountBox.innerText = `${price.toLocaleString()} ${t('egp_symbol', 'EGP')}`;
        }
        if (gatewaySection) gatewaySection.classList.remove('hidden');
        if (txRefSection) txRefSection.classList.remove('hidden');
        if (txRefInput) txRefInput.setAttribute('required', 'required');

        if (repairUnitSection) repairUnitSection.classList.add('hidden');
        if (repairUnitInput) repairUnitInput.removeAttribute('required');

        toggleOrderGatewayDetails('instapay');
        if (submitBtn) submitBtn.innerText = t('btn_confirm_order', 'Confirm Order');
    }

    modal.classList.remove('hidden');
}

// ---------- Customer location sharing (GPS) + "Other Area" text box ----------
let pendingCheckoutCoords = null;

function setLocationStatus(kind, html) {
    const box = document.getElementById('orderLocationStatus');
    if (!box) return;
    const colors = {
        idle: 'text-slate-400',
        loading: 'text-sky-500',
        ok: 'text-emerald-600 dark:text-emerald-400 font-bold',
        error: 'text-red-500 font-bold'
    };
    box.className = `text-[11px] mt-0.5 ${colors[kind] || colors.idle}`;
    box.innerHTML = html;
}

function resetLocationShareUi() {
    pendingCheckoutCoords = null;
    const btn = document.getElementById('orderShareLocationBtn');
    const btnText = document.getElementById('orderShareLocationBtnText');
    if (btn) btn.disabled = false;
    if (btnText) btnText.textContent = t('btn_share_location', 'Share my location');
    setLocationStatus('idle', escapeHtml(t('share_location_hint', 'Tap the button to send us your exact GPS position.')));

    const otherSection = document.getElementById('orderOtherAreaSection');
    const otherInput = document.getElementById('orderCheckoutOtherArea');
    if (otherSection) otherSection.classList.add('hidden');
    if (otherInput) otherInput.value = '';
    const addressInput = document.getElementById('orderCheckoutAddress');
    if (addressInput) addressInput.value = '';
}

// Shows the "write your place" box only when a product order picks "Other Area".
function handleOrderLocationChange() {
    const select = document.getElementById('orderCheckoutLocation');
    const section = document.getElementById('orderOtherAreaSection');
    const input = document.getElementById('orderCheckoutOtherArea');
    if (!select || !section) return;
    const isOther = select.value === OTHER_AREA;
    section.classList.toggle('hidden', !isOther);
    if (!isOther && input) input.value = '';
    if (isOther && input) input.focus();
}

function shareCustomerLocation() {
    const btn = document.getElementById('orderShareLocationBtn');
    const btnText = document.getElementById('orderShareLocationBtnText');

    if (!navigator.geolocation) {
        setLocationStatus('error', escapeHtml(L('Your browser does not support location sharing.', 'متصفحك لا يدعم مشاركة الموقع.')));
        return;
    }
    if (window.isSecureContext === false) {
        setLocationStatus('error', escapeHtml(L('Location sharing needs a secure (https) connection.', 'مشاركة الموقع تتطلب اتصالاً آمناً (https).')));
        return;
    }

    if (btn) btn.disabled = true;
    setLocationStatus('loading', escapeHtml(L('Getting your location… please allow access when your browser asks.', 'جاري تحديد موقعك… يرجى السماح بالوصول عندما يطلب المتصفح ذلك.')));

    navigator.geolocation.getCurrentPosition(
        (pos) => {
            pendingCheckoutCoords = {
                lat: Number(pos.coords.latitude.toFixed(6)),
                lng: Number(pos.coords.longitude.toFixed(6)),
                accuracy: Math.round(pos.coords.accuracy || 0),
                capturedAt: new Date().toISOString()
            };
            if (btn) btn.disabled = false;
            if (btnText) btnText.textContent = t('btn_update_location', 'Update location');
            setLocationStatus('ok',
                `<i class="fa-solid fa-circle-check me-1"></i>${escapeHtml(L('Location captured', 'تم تحديد الموقع'))}` +
                (pendingCheckoutCoords.accuracy ? ` (±${pendingCheckoutCoords.accuracy} ${escapeHtml(L('m', 'م'))})` : '') +
                ` — <a href="${buildMapsUrl(pendingCheckoutCoords)}" target="_blank" rel="noopener noreferrer" class="underline">${escapeHtml(L('preview on map', 'معاينة على الخريطة'))}</a>`);
        },
        (err) => {
            pendingCheckoutCoords = null;
            if (btn) btn.disabled = false;
            let msg;
            if (err && err.code === 1) {
                msg = L('Location access was blocked. Please allow location for this site in your browser settings, then tap the button again.',
                    'تم حظر الوصول إلى الموقع. يرجى السماح بالموقع لهذا الموقع من إعدادات المتصفح ثم اضغط الزر مرة أخرى.');
            } else if (err && err.code === 3) {
                msg = L('Getting your location took too long. Please try again.', 'استغرق تحديد موقعك وقتاً طويلاً. يرجى المحاولة مرة أخرى.');
            } else {
                msg = L('Could not determine your location. Please check that GPS is on and try again.', 'تعذر تحديد موقعك. يرجى التأكد من تشغيل GPS والمحاولة مرة أخرى.');
            }
            setLocationStatus('error', escapeHtml(msg));
        },
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
}

function closeOrderCheckoutModal() {
    pendingCheckoutOrder = null;
    clearCheckoutErrors();
    resetLocationShareUi();
    const form = document.getElementById('orderCheckoutForm');
    if (form) form.reset();
    document.getElementById('orderCheckoutModal').classList.add('hidden');
}

function toggleOrderGatewayDetails(gw) {
    const insta = document.getElementById('orderInstapayDetails');
    const voda = document.getElementById('orderVodafoneDetails');
    const labelInsta = document.getElementById('orderLabelInstapay');
    const labelVoda = document.getElementById('orderLabelVodafone');

    const activeClasses = ['border-2', 'border-sky-500', 'bg-sky-50/50', 'dark:bg-sky-950/40'];
    const inactiveClasses = ['border', 'border-slate-200', 'dark:border-slate-700'];

    if (gw === 'instapay') {
        if (insta) insta.classList.remove('hidden');
        if (voda) voda.classList.add('hidden');
        if (labelInsta) {
            labelInsta.classList.add(...activeClasses);
            labelInsta.classList.remove(...inactiveClasses);
        }
        if (labelVoda) {
            labelVoda.classList.remove(...activeClasses);
            labelVoda.classList.add(...inactiveClasses);
        }
    } else {
        if (voda) voda.classList.remove('hidden');
        if (insta) insta.classList.add('hidden');
        if (labelVoda) {
            labelVoda.classList.add(...activeClasses);
            labelVoda.classList.remove(...inactiveClasses);
        }
        if (labelInsta) {
            labelInsta.classList.remove(...activeClasses);
            labelInsta.classList.add(...inactiveClasses);
        }
    }
}

function submitOrderCheckout(e) {
    e.preventDefault();
    clearCheckoutErrors();

    if (!pendingCheckoutOrder) {
        closeOrderCheckoutModal();
        return;
    }

    const isRepair = pendingCheckoutOrder.type === 'Tech Fix Service';
    let location = document.getElementById('orderCheckoutLocation').value;

    if (!location) {
        showToast(state.currentLang === 'ar' ? 'يرجى اختيار الموقع.' : 'Please choose a location.', 'error');
        return;
    }

    // Product orders only: "Other Area" means the customer writes their own place.
    if (!isRepair && location === OTHER_AREA) {
        const otherInput = document.getElementById('orderCheckoutOtherArea');
        const otherVal = otherInput ? otherInput.value.trim().replace(/\s+/g, ' ') : '';
        if (otherVal.length < 3) {
            showToast(L('Please write your area / address.', 'يرجى كتابة منطقتك / عنوانك.'), 'error');
            if (otherInput) otherInput.focus();
            return;
        }
        location = `${OTHER_AREA}: ${otherVal}`;
    }

    // Location: either a shared GPS pin OR a typed address is accepted
    // (switch REQUIRE_LOCATION_SHARE to false to skip both entirely).
    const addressInput = document.getElementById('orderCheckoutAddress');
    const addressVal = addressInput ? addressInput.value.trim().replace(/\s+/g, ' ') : '';
    if (REQUIRE_LOCATION_SHARE && !pendingCheckoutCoords && addressVal.length < 5) {
        setLocationStatus('error', escapeHtml(L('Please share your location or type your address below.', 'يرجى مشاركة موقعك أو كتابة عنوانك بالأسفل.')));
        showToast(L('Please share your location or type your address.', 'يرجى مشاركة موقعك أو كتابة عنوانك.'), 'error');
        if (addressInput) addressInput.focus();
        return;
    }

    let itemTitle = pendingCheckoutOrder.title;
    let gateway = 'N/A';
    let amount = pendingCheckoutOrder.price || 0;

    if (isRepair) {
        // Booking repairs: Validate Unit to be checked
        const unitInput = document.getElementById('orderCheckoutUnit');
        const unitVal = unitInput ? unitInput.value.trim() : '';
        if (!unitVal) {
            const unitErr = document.getElementById('orderRepairUnitError');
            const unitErrText = document.getElementById('orderRepairUnitErrorText');
            if (unitErr && unitErrText) {
                unitErrText.innerText = state.currentLang === 'ar'
                ? 'يرجى تحديد الجهاز المطلوب فحصه.'
                    : 'Please specify the appliance to be checked.';
                unitErr.classList.remove('hidden');
            }
            if (unitInput) unitInput.focus();
            return;
        }

        itemTitle = `${pendingCheckoutOrder.title} (${unitVal})`;
        gateway = state.currentLang === 'ar' ? 'فحص ميداني (الدفع للفني: نقدي / انستا باي / فودافون كاش)' : 'On-Site Inspection / Pay Technician (Cash / InstaPay / Vodafone Cash)';
        amount = 0; // No price charged upfront for repair booking
    } else {
        // Product orders: Validate transaction reference / sender phone
        const txInput = document.getElementById('orderCheckoutTxRef');
        const txRef = txInput ? txInput.value.trim() : '';
        const selectedGwEl = document.querySelector('input[name="orderGateway"]:checked');
        const selectedGw = selectedGwEl ? selectedGwEl.value : 'InstaPay';

        if (!txRef) {
            const txErr = document.getElementById('orderTxRefError');
            const txErrText = document.getElementById('orderTxRefErrorText');
            if (txErr && txErrText) {
                txErrText.innerText = state.currentLang === 'ar'
                    ? 'يرجى إدخال رقم العملية أو رقم هاتف الراسل.'
                    : 'Please enter transaction reference or sender phone.';
                txErr.classList.remove('hidden');
            }
            if (txInput) txInput.focus();
            return;
        }

        // Sender phone validation: exactly 11 digits
        const cleanRef = txRef.replace(/\s+/g, '');
        const isPhoneLike = /^\d+$/.test(cleanRef) || cleanRef.startsWith('01');
        if (selectedGw === 'Vodafone Cash' || isPhoneLike) {
            if (!/^\d{11}$/.test(cleanRef)) {
                const txErr = document.getElementById('orderTxRefError');
                const txErrText = document.getElementById('orderTxRefErrorText');
                if (txErr && txErrText) {
                    txErrText.innerText = state.currentLang === 'ar'
                        ? 'يجب أن يتكون رقم هاتف الراسل من 11 رقماً بالضبط (مثال: 01012345678).'
                        : 'Sender phone number must be exactly 11 digits (e.g. 01012345678).';
                    txErr.classList.remove('hidden');
                }
                if (txInput) txInput.focus();
                return;
            }
        }

        gateway = `${selectedGw} (Ref: ${txRef})`;
    }

    const newOrder = {
        id: createDateBasedId(isRepair ? 'REP' : 'ORD'),
        ...(isRepair ? { appliance: pendingCheckoutOrder.appliance, productType: APPLIANCES[pendingCheckoutOrder.appliance][0] } : {}),
        date: getLocalDateString(),
        userId: getCurrentUserId(),
        username: state.currentUser.username,
        customerName: state.currentUser.name || state.currentUser.username,
        customerWhatsApp: state.currentUser.whatsapp || '',
        customerContactPhone: state.currentUser.contactPhone || '',
        location: location,
        locationCoords: pendingCheckoutCoords ? { ...pendingCheckoutCoords } : null,
        customerAddress: addressVal || null,
        createdAt: new Date().toISOString(),
        itemTitle: itemTitle,
        amount: amount,
        type: pendingCheckoutOrder.type,
        insurancePaid: isRepair ? 'N/A' : 'Optional',
        gateway: gateway,
        transactionRef: isRepair ? '' : ((document.getElementById('orderCheckoutTxRef') || {}).value || '').trim(),
        paymentStatus: (!isRepair && Number(amount) > 0) ? 'pending' : 'none', // admin approves it on the Payments page
        status: isRepair ? 'Inspection Requested' : 'Pending Dispatch'
    };

    state.allOrders.unshift(newOrder);
    saveState();

    // Silent background admin notification — NO pop-up notification toast shown here
    notifyAdminAboutOrder(newOrder);

    // Auto-create task on Task Board
    createTaskFromOrder(newOrder);

    closeOrderCheckoutModal();

    // Show single user-facing confirmation toast
    if (isRepair) {
        showToast(state.currentLang === 'ar'
            ? `تم حجز فحص الصيانة بنجاح!`
            : `Repair inspection booked successfully!`, 'success');
    } else {
        showToast(state.currentLang === 'ar'
            ? `تم تسجيل طلب "${newOrder.itemTitle}" بنجاح!`
            : `Order for "${newOrder.itemTitle}" confirmed!`, 'success');
    }

    refreshCurrentView();
}

// Auto-generates a task from a customer order (unit purchase or repair
// booking) so it appears on the Task Board unassigned, ready for a head
// admin/Customer Services to dispatch to a technician. Linked back to the order via orderId.
function createTaskFromOrder(order) {
    const isRepair = order.type === 'Tech Fix Service';

    const task = {
        id: createDateBasedId('TSK'),
        title: `${isRepair ? 'Repair Request' : 'New Unit Order'}: ${order.itemTitle}`,
        // Deliberately no phone/WhatsApp number here — technicians get every
        // other detail about the job, but the client's number stays with
        // admin/Customer Services only (visible in the Orders table & confirmation email).
        description: `Customer @${order.username} (${order.customerName}) — Location: ${order.location || 'N/A'}. Order Ref: ${order.id}.`,
        assignedTo: '',
        createdBy: 'System (Auto from Order)',
        createdDate: getLocalDateString(),
        createdAt: new Date().toISOString(),
        dueDate: '',
        priority: isRepair ? 'High' : 'Normal',
        status: 'Open',
        orderId: order.id,
        orderType: order.type,
        appliance: applianceOf(order),
        phase: isRepair ? 'repair' : 'unit',
        locationCoords: order.locationCoords || null
    };

    state.allTasks.unshift(task);
    saveState();
}

// Looks up the task auto-created for a given order, if any, so the Orders
// table can show whether a technician has been assigned yet.
function getLinkedTaskForOrder(orderId) {
    const orderTask = state.tasks.find(t => t.orderId === orderId);
    if (orderTask) return orderTask;
    const arabiRoot = state.tasks.find(t => t.source === 'arabi' && !t.parentTaskId && t.id === orderId);
    return arabiRoot ? getArabiCurrentTask(arabiRoot) : undefined;
}

// Who assigned a task: "Sara (Customer Services)" / "Ahmed (Admin)"
function assignerRoleName(r) { return isTopAdmin(r) ? L('Admin', 'الأدمن') : r === 'hr' ? L('Customer Services', 'خدمة العملاء') : ''; }
function assignerText(meta) {
    if (!meta) return '';
    const role = assignerRoleName(meta.role);
    return `${meta.name || meta.username || ''}${role ? ` (${role})` : ''}`;
}
function viewerSeesAssigner() {
    return !!state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr');
}

function renderOrderTaskBadgeBase(orderId) {
    const task = getLinkedTaskForOrder(orderId);
    if (!task) return '';
    const phase = getTaskPhase(task);
    // Skip the phase line once the job is Done — the phase it finished on is
    // no longer live info, and repeating it under the Done line just added
    // clutter to an already busy cell.
    const phaseLine = (phase !== 'unit' && task.status !== 'Done')
        ? `<span class="block mt-1 text-[9px] font-extrabold text-slate-500 dark:text-slate-400 uppercase tracking-wide"><i class="fa-solid fa-diagram-next"></i> ${escapeHtml(getPhaseLabel(phase))}</span>`
        : '';
    if (task.status === 'Done') {
        const at = task.completedAt || task.completedDate;
        const canReturn = state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr');
        const technicianUsers = state.users.filter(u => isPlainTechnician(u) || u.username === task.assignedTo);
        // One control: pick which technician it goes back to (defaults to
        // whoever did it), then Return — replaces the old plain "Return to
        // technician" button, which could only send it back to the same person.
        const returnBlock = canReturn
            ? `<div class="mt-1.5 flex items-center gap-1">
                    <select id="return-tech-${task.id}" title="${escapeHtml(L('Reassign to', 'إعادة تعيين إلى'))}"
                        class="bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-1.5 py-1 text-[9px] font-bold max-w-[110px]">
                        ${technicianUsers.map(tech => `<option value="${tech.username}" ${tech.username === task.assignedTo ? 'selected' : ''}>@${tech.username}</option>`).join('')}
                    </select>
                    <button type="button" onclick="returnTaskToTechnician('${task.id}', document.getElementById('return-tech-${task.id}').value)"
                        title="${escapeHtml(t('return_to_technician', 'Return to technician'))}"
                        class="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400 text-[9px] font-extrabold uppercase tracking-wide hover:bg-amber-200 dark:hover:bg-amber-900 transition">
                        <i class="fa-solid fa-rotate-left"></i> ${L('Return', 'إعادة')}
                    </button>
                </div>`
            : '';
        return `<span class="block text-[9px] font-extrabold text-emerald-600 dark:text-emerald-400 uppercase tracking-wide"><i class="fa-solid fa-circle-check"></i> ${L('Done', 'منجز')}${formatTaskAssignees(task) ? ` — ${formatTaskAssignees(task)}` : ''}${at ? ` · ${escapeHtml(formatDateTime(at))}` : ''}</span>${renderRepairPhotosIcon(task, true)}${returnBlock}`;
    }
    if (isTaskLate(task)) {
        return `${phaseLine}<span class="block mt-1 text-[9px] font-extrabold text-red-600 dark:text-red-400 uppercase tracking-wide"><i class="fa-solid fa-triangle-exclamation"></i> ${L('Late', 'متأخر')} — ${L('Needs Technician', 'بحاجة لفني')}</span>`;
    }
    if (isTaskUnassigned(task)) {
        return `${phaseLine}<span class="block mt-1 text-[9px] font-extrabold text-amber-600 dark:text-amber-400 uppercase tracking-wide"><i class="fa-solid fa-hourglass-half"></i> Needs Technician</span>`;
    }
    return `${phaseLine}<span class="block mt-1 text-[9px] font-extrabold text-emerald-600 dark:text-emerald-400 uppercase tracking-wide"><i class="fa-solid fa-check"></i> ${formatTaskAssignees(task)}</span>`;
}

// Task badge + a small "assigned by" line (staff only)
function renderOrderTaskBadge(orderId) {
    const base = renderOrderTaskBadgeBase(orderId);
    const task = getLinkedTaskForOrder(orderId);
    if (!base || !task || !viewerSeesAssigner()) return base;
    const line = (meta, who, label) => (who && meta)
        ? `<span class="block mt-1 text-[10px] text-slate-400" dir="auto"><i class="fa-solid fa-user-check text-emerald-400 me-1"></i>${label} ${L('assigned by', 'أسندها')} <b>${escapeHtml(assignerText(meta))}</b></span>` : '';
    return base + line(task.assignedBy, task.assignedTo, L('Technician', 'الفني')) + line(task.assistantBy, task.assistantTo, L('Assistant', 'المساعد'));
}

// Sends a finished (Done) task back to Open so it can be worked again, from
// the Global Orders list. newAssignee lets the admin/CS pick a different
// technician right here instead of always returning to whoever finished it;
// if omitted (or invalid) it falls back to the technician already on the task.
// The completion record is cleared and the linked order goes back to the
// matching live status.
function returnTaskToTechnician(taskId, newAssignee) {
    const canManage = state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr');
    if (!canManage) {
        showToast(L('Only the head admin or Customer Services can return tasks.', 'المسؤول الرئيسي أو خدمة العملاء فقط يمكنهم إعادة المهام.'), 'error');
        return;
    }
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    const task = state.tasks.find(t => t.id === taskId);
    if (!task || task.status !== 'Done') return;

    const validTech = newAssignee && state.users.some(u => u.username === newAssignee && isPlainTechnician(u));
    if (newAssignee && !validTech) return;
    if (validTech) { task.assignedTo = newAssignee; task.assignedBy = makeAssignerInfo(); }

    task.status = 'Open';
    task.completedAt = null;
    task.completedDate = null;
    task.handedOff = false;
    task.handedOffTo = null;
    task.assignedAt = new Date().toISOString(); // restart the 4-hour "late" clock

    const order = task.orderId ? state.orders.find(o => o.id === task.orderId) : null;
    if (order) {
        order.status = getOrderStatusForTask(task, 'Open');
        delete order.completedAt;
    }
    saveState();
    showToast(L(`Task sent back to @${task.assignedTo || '—'} for reassignment.`, `أُعيدت المهمة إلى @${task.assignedTo || '—'} لإعادة التنفيذ.`), 'success');
    renderAdminDashboard();
}

function placeOrder(title, price, type) {
    openOrderCheckout(title, price, type);
}

// ================= WHO ARE WE - TEAM PROFILES =================
// Every staff account is shown as a full mini-profile: a big photo first,
// then the name, job title and a short description with the account details.
// Section heading used on the Who We Are page: icon tile + title + a fading line.
function whoSectionTitle(icon, text, sub) {
    return `
    <div class="flex items-center gap-3">
        <span class="w-10 h-10 rounded-xl bg-sky-100 dark:bg-sky-950 text-sky-600 dark:text-sky-400 flex items-center justify-center shrink-0"><i class="fa-solid ${icon}"></i></span>
        <div class="min-w-0">
            <h2 class="text-lg font-extrabold leading-tight">${text}</h2>
            ${sub ? `<p class="text-[11px] text-slate-400">${sub}</p>` : ''}
        </div>
        <span class="flex-1 h-px bg-gradient-to-r from-sky-300/70 to-transparent dark:from-sky-700/60"></span>
    </div>`;
}

function renderWhoWeAreDetails() {
    renderManagePanel();
    const headBox = document.getElementById('whoWeAreHead');
    const techList = document.getElementById('whoWeAreTechList');
    const hrList = document.getElementById('whoWeAreHrList');
    if (!headBox || !techList || !hrList) return;

    const heads = state.users.filter(u => u.role === 'head-admin');
    const executives = state.users.filter(u => u.role === 'executive');
    const technicians = state.users.filter(u => u.role === 'technician');
    const hrTeam = state.users.filter(u => u.role === 'hr');

    // Hero numbers
    const stat = (icon, n, label) => `
        <div class="flex items-center gap-3 rounded-2xl bg-white/15 border border-white/25 backdrop-blur px-4 py-3">
            <i class="fa-solid ${icon} text-lg text-sky-100"></i>
            <div><span class="block text-xl font-extrabold leading-none">${n}</span><span class="block text-[10px] font-bold uppercase tracking-wide text-sky-100 mt-1">${label}</span></div>
        </div>`;
    const statsBox = document.getElementById('whoStats');
    if (statsBox) {
        statsBox.innerHTML =
            stat('fa-crown', heads.length + executives.length, L('Leadership', 'القيادة')) +
            stat('fa-screwdriver-wrench', technicians.length, t('technicians_header', 'Technical Team')) +
            stat('fa-headset', hrTeam.length, t('hr_header', 'Customer Service Team'));
    }
    const manageHead = document.getElementById('whoManageHeading');
    if (manageHead) manageHead.innerHTML = whoSectionTitle('fa-sliders', L('Management Tools', 'أدوات الإدارة'), L('Team accounts and labor performance', 'حسابات الفريق وأداء العمال'));
    const techCount = document.getElementById('whoTechCount');
    if (techCount) techCount.textContent = technicians.length;
    const hrCount = document.getElementById('whoHrCount');
    if (hrCount) hrCount.textContent = hrTeam.length;

    const bigAvatar = (u, boxCls, iconCls) => `
        <div class="${boxCls} flex items-center justify-center shrink-0 overflow-hidden">
            ${u.photo
            ? `<img src="${u.photo}" class="w-full h-full object-cover" alt="${escapeHtml(u.name || u.username)}">`
            : `<i class="fa-solid fa-user ${iconCls}"></i>`}
        </div>`;

    // ---- Leadership: Head Admin (featured) next to the Executive Director ----
    const headCards = heads.map(u => `
        <div class="relative overflow-hidden rounded-3xl bg-gradient-to-br from-sky-900 via-sky-800 to-slate-900 text-white border border-sky-700/60 p-6 sm:p-8 shadow-lg">
            <span class="pointer-events-none absolute -top-16 -end-16 w-56 h-56 rounded-full bg-sky-400/10 ring-1 ring-white/10"></span>
            <span class="pointer-events-none absolute -bottom-20 -start-10 w-48 h-48 rounded-full bg-cyan-400/10"></span>
            <div class="relative flex flex-col sm:flex-row items-center gap-5 text-center sm:text-start">
                ${bigAvatar(u, 'w-28 h-28 rounded-3xl bg-white/10 ring-4 ring-white/20 shadow-xl text-white/60', 'text-5xl')}
                <div class="space-y-2 min-w-0">
                    <span class="inline-flex items-center gap-1.5 bg-amber-400 text-slate-900 font-extrabold px-2.5 py-1 rounded-lg text-[10px] uppercase"><i class="fa-solid fa-crown"></i>${t('head_badge', 'Head')}</span>
                    <span class="block text-xl sm:text-2xl font-extrabold truncate" dir="auto">${escapeHtml(u.name || u.username)}</span>
                    <p class="text-xs text-sky-200 font-bold">${getRoleLabel('head-admin')}</p>
                </div>
            </div>
        </div>`).join('');
    const execCards = executives.map(u => `
        <div class="relative overflow-hidden rounded-3xl bg-gradient-to-br from-sky-900 via-sky-800 to-slate-900 text-white border border-sky-700/60 p-6 sm:p-8 shadow-lg">
            <span class="pointer-events-none absolute -top-16 -end-16 w-56 h-56 rounded-full bg-sky-400/10 ring-1 ring-white/10"></span>
            <span class="pointer-events-none absolute -bottom-20 -start-10 w-48 h-48 rounded-full bg-cyan-400/10"></span>
            <div class="relative flex flex-col sm:flex-row items-center gap-5 text-center sm:text-start">
                ${bigAvatar(u, 'w-28 h-28 rounded-3xl bg-white/10 ring-4 ring-white/20 shadow-xl text-white/60', 'text-5xl')}
                <div class="space-y-2 min-w-0">
                    <span class="inline-flex items-center gap-1.5 bg-amber-400 text-slate-900 font-extrabold px-2.5 py-1 rounded-lg text-[10px] uppercase"><i class="fa-solid fa-crown"></i>${escapeHtml(getRoleLabel('executive'))}</span>
                    <span class="block text-xl sm:text-2xl font-extrabold truncate" dir="auto">${escapeHtml(u.name || u.username)}</span>
                    <p class="text-xs text-sky-200 font-bold">${escapeHtml(getRoleLabel('executive'))}</p>
                    <div class="flex justify-center sm:justify-start">${renderStaffRating(u.username)}</div>
                </div>
            </div>
        </div>`).join('');
    headBox.innerHTML = (heads.length || executives.length)
        ? whoSectionTitle('fa-crown', L('Leadership', 'القيادة'), L('Management of Cooling Art', 'إدارة كولينج آرت')) +
          `<div class="grid grid-cols-1 ${heads.length && executives.length ? 'lg:grid-cols-2' : ''} gap-5">${headCards}${execCards}</div>`
        : '';

    // ---- Team member cards: photo on a colour band, then name, job and rating ----
    const memberCard = (u, ratingFn, band) => `
        <div class="group rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden text-center transition hover:-translate-y-1 hover:shadow-lg hover:border-sky-300 dark:hover:border-sky-700">
            <div class="h-14 ${band}"></div>
            <div class="px-3 pb-4 -mt-8">
                ${bigAvatar(u, 'w-16 h-16 mx-auto rounded-2xl bg-sky-50 dark:bg-sky-950 text-sky-500 ring-4 ring-white dark:ring-slate-900 shadow-md', 'text-2xl')}
                <span class="block mt-2 text-sm font-extrabold truncate" dir="auto">${escapeHtml(u.name || u.username)}</span>
                <span class="inline-block mt-1 max-w-full truncate text-[10px] font-extrabold uppercase px-2.5 py-1 rounded-full bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-400">${escapeHtml(getPositionLabel(u))}</span>
                <div class="flex justify-center mt-1.5">${ratingFn(u.username)}</div>
            </div>
        </div>`;
    const groupLabel = (icon, text, n) => `
        <p class="col-span-full flex items-center gap-2 text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            <i class="fa-solid ${icon} text-sky-500"></i>${text}<span class="px-1.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500">${n}</span><span class="flex-1 h-px bg-slate-100 dark:bg-slate-800"></span>
        </p>`;
    const emptyState = () => `
        <div class="text-center py-8 text-slate-400">
            <i class="fa-regular fa-user text-3xl mb-2"></i>
            <p class="text-xs font-bold">No accounts registered yet.</p>
        </div>`;
    const grid = inner => `<div class="grid grid-cols-2 sm:grid-cols-3 gap-3">${inner}</div>`;

    // Technicians are rated per finished job (renderStaffRating); Customer
    // Services are rated per finished chat (renderCsRating) — see the star
    // prompt shown to the customer once a CS conversation ends.
    const techBand = 'bg-gradient-to-br from-sky-500 via-sky-400 to-cyan-300 dark:from-sky-800 dark:via-sky-700 dark:to-cyan-700';
    const hrBand = 'bg-gradient-to-br from-purple-500 via-fuchsia-400 to-pink-300 dark:from-purple-800 dark:via-fuchsia-700 dark:to-pink-700';
    const mainTechs = technicians.filter(u => !isAssistantUser(u));
    const assistants = technicians.filter(u => isAssistantUser(u));
    techList.innerHTML = technicians.length === 0 ? emptyState() : grid(
        (mainTechs.length ? groupLabel('fa-screwdriver-wrench', L('Technicians', 'الفنيون'), mainTechs.length) + mainTechs.map(u => memberCard(u, renderStaffRating, techBand)).join('') : '') +
        (assistants.length ? groupLabel('fa-user-gear', L('Assistants', 'المساعدون'), assistants.length) + assistants.map(u => memberCard(u, renderStaffRating, techBand)).join('') : ''));
    hrList.innerHTML = hrTeam.length === 0 ? emptyState() : grid(hrTeam.map(u => memberCard(u, renderCsRating, hrBand)).join(''));
}

// Average star rating a Customer Services agent has received from customers
// after their chats — pulled from ca_cs_chats rather than orders/tasks, since
// a CS conversation isn't tied to a purchase or repair job.
function renderCsRating(username) {
    const rated = loadCsChats().filter(c => (Array.isArray(c.answeredBy) ? c.answeredBy : (c.assignedTo ? [c.assignedTo] : [])).includes(username) && c.customerRating && typeof c.customerRating.rating === 'number');
    if (!rated.length) {
        return `<p class="text-[10px] text-slate-400 italic pt-0.5">${L('No ratings yet', 'لا توجد تقييمات بعد')}</p>`;
    }
    const avg = rated.reduce((s, c) => s + c.customerRating.rating, 0) / rated.length;
    return `<div class="flex items-center gap-1.5 pt-0.5">${renderStarRow(avg, 'text-xs')}<span class="text-[10px] text-slate-400 font-bold">${avg.toFixed(1)} (${rated.length})</span></div>`;
}

// ================= RATINGS & VIDEOS PAGE (own nav item, separate from About) =================
function renderReviewsPage() {
    if (videoFocusId) {
        const ratingsBox = document.getElementById('aboutRatings');
        if (ratingsBox) ratingsBox.innerHTML = '';
    } else {
        renderAboutRatings();
    }
    renderAboutVideos();
}

// Every rating customers have left, newest first.
function getAllRatings() {
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    return state.orders
        .filter(o => o.customerFeedback && !o.customerFeedback.hidden && typeof o.customerFeedback.rating === 'number')
        .map(o => ({
            orderId: o.id,
            rating: o.customerFeedback.rating,
            message: o.customerFeedback.message || '',
            name: String(o.customerName || o.username || '').trim().split(/\s+/)[0],
            date: o.customerFeedback.submittedAt || o.customerFeedback.submittedDate
        }))
        .sort((a, b) => new Date(b.date) - new Date(a.date));
}

function renderAboutRatings() {
    const box = document.getElementById('aboutRatings');
    if (!box) return;

    const ratings = getAllRatings();
    const count = ratings.length;
    const average = count ? ratings.reduce((sum, r) => sum + r.rating, 0) / count : 0;

    const header = `
        <div class="flex items-center gap-4">
            <div class="w-12 h-12 rounded-xl bg-amber-100 dark:bg-amber-950 text-amber-500 flex items-center justify-center font-extrabold text-xl shrink-0">
                <i class="fa-solid fa-star"></i>
            </div>
            <div>
                <h3 class="font-extrabold text-lg sm:text-xl text-slate-900 dark:text-white">${L('Customer Ratings', 'تقييمات العملاء')}</h3>
                <p class="text-xs sm:text-sm font-semibold text-slate-400 mt-0.5">${L('What our customers say after a completed job', 'ماذا يقول عملاؤنا بعد إتمام الخدمة')}</p>
            </div>
        </div>
    `;

    let body;
    if (count === 0) {
        body = `<p class="text-xs text-slate-400 text-center py-6">${L('No ratings yet — customers can rate a finished job from their dashboard.', 'لا توجد تقييمات بعد — يمكن للعملاء تقييم الخدمة بعد إنجازها من لوحتهم.')}</p>`;
    } else {
        const distribution = [5, 4, 3, 2, 1, 0].map(star => {
            const n = ratings.filter(r => r.rating === star).length;
            const pct = Math.round((n / count) * 100);
            return `
                <div class="flex items-center gap-3 text-xs">
                    <span class="w-8 font-bold text-slate-500 shrink-0">${star} <i class="fa-solid fa-star text-amber-400 text-[10px]"></i></span>
                    <div class="flex-1 h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden"><div class="h-full bg-amber-400 rounded-full" style="width:${pct}%"></div></div>
                    <span class="w-8 text-end text-slate-400 font-mono shrink-0">${n}</span>
                </div>`;
        }).join('');

        const canModerate = canEditAbout();
        const reviews = ratings.map(r => `
            <div class="p-4 space-y-1.5">
                <div class="flex items-center justify-between gap-3 flex-wrap">
                    <div class="flex items-center gap-2">
                        ${renderStarRow(r.rating, 'text-xs')}
                        <span class="text-xs font-bold">${escapeHtml(r.name || L('Customer', 'عميل'))}</span>
                    </div>
                    <div class="flex items-center gap-3 shrink-0">
                        <span class="text-[10px] text-slate-400">${escapeHtml(formatDateTime(r.date))}</span>
                        ${canModerate ? `<button onclick="removeRating('${r.orderId}')" class="text-xs text-red-500 hover:text-red-600" title="${L('Delete rating', 'حذف التقييم')}"><i class="fa-solid fa-trash-can"></i></button>` : ''}
                    </div>
                </div>
                ${r.message ? `<p class="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">${escapeHtml(r.message)}</p>` : ''}
            </div>
        `).join('');

        body = `
            <div class="grid grid-cols-1 md:grid-cols-3 gap-6 items-center">
                <div class="text-center space-y-1">
                    <div class="text-5xl font-extrabold text-slate-900 dark:text-white">${average.toFixed(1)}<span class="text-lg text-slate-400"> / 5</span></div>
                    <div>${renderStarRow(average, 'text-lg')}</div>
                    <p class="text-xs text-slate-400 font-semibold">${L(`Based on ${count} rating${count === 1 ? '' : 's'}`, `بناءً على ${count} تقييم`)}</p>
                </div>
                <div class="md:col-span-2 space-y-2">${distribution}</div>
            </div>
            <div class="rounded-2xl border border-slate-100 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 max-h-80 overflow-y-auto custom-scrollbar">${reviews}</div>
        `;
    }

    box.innerHTML = `
        <div class="bg-white dark:bg-slate-900 p-8 md:p-10 rounded-3xl border border-slate-200 dark:border-slate-800 space-y-6 shadow-sm">
            ${header}
            ${body}
        </div>
    `;
}

// Same people who manage service areas (head admin / admin) can edit the videos.
function canEditAbout() {
    return canManageAreas();
}

// Lets the head admin / admin remove a bad/abusive rating from the public Ratings page.
// This clears the feedback off the underlying order — the order itself is kept.
function removeRating(orderId) {
    if (!canEditAbout()) {
        showToast(L('Only admins can moderate ratings.', 'التقييمات متاحة للتعديل من المسؤولين فقط.'), 'error');
        return;
    }
    if (!confirm(L('Delete this rating? This cannot be undone.', 'حذف هذا التقييم؟ لا يمكن التراجع عن هذا الإجراء.'))) return;

    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    const order = state.orders.find(o => o.id === orderId);
    if (order && order.customerFeedback) {
        // Soft delete: hidden from the public Ratings page, kept on the order
        // so it still shows (with a "Removed" badge) in the admin dashboard records.
        order.customerFeedback.hidden = true;
        order.customerFeedback.hiddenAt = new Date().toISOString();
    }
    saveState();
    showToast(L('Rating hidden from the public page — kept in admin records.', 'تم إخفاء التقييم من الصفحة العامة — وبقي محفوظاً في سجلات الإدارة.'), 'success');
    renderAboutRatings();
}

// Turns a pasted link into something we can embed. Returns null if we don't support it.
function getVideoEmbed(url) {
    const u = String(url || '').trim();
    let m = u.match(/(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/);
    if (m) return { kind: 'iframe', platform: 'youtube', videoId: m[1], watchUrl: `https://www.youtube.com/watch?v=${m[1]}`, src: `https://www.youtube-nocookie.com/embed/${m[1]}` };
    m = u.match(/vimeo\.com\/(?:video\/)?(\d+)/);
    if (m) return { kind: 'iframe', platform: 'vimeo', src: `https://player.vimeo.com/video/${m[1]}` };
    m = u.match(/drive\.google\.com\/file\/d\/([\w-]+)/);
    if (m) return { kind: 'iframe', platform: 'drive', src: `https://drive.google.com/file/d/${m[1]}/preview` };
    if (/^https?:\/\/\S+\.(mp4|webm|ogg)(\?\S*)?$/i.test(u)) return { kind: 'file', platform: 'file', src: u };
    if (/^data:video\//i.test(u)) return { kind: 'file', platform: 'file', src: u };
    m = u.match(/^idb:(\S+)$/);
    if (m) return { kind: 'file', platform: 'idb', idbId: m[1], src: '' };
    return null;
}

// YouTube shows its own "Video player configuration error / Error 153" page inside our
// iframe when the video owner has disabled embedding — we can't catch that from our page
// (it's a cross-origin iframe), so instead we ask YouTube's oEmbed endpoint up front
// whether the video is embeddable, and only mount the iframe if it is. Otherwise we show
// our own "Watch on YouTube" card instead of letting YouTube's broken player show through.
// Click-to-play YouTube facade: shows the video thumbnail with a play button and
// only mounts the real iframe AFTER the visitor taps it. Creating the iframe on a
// user gesture (instead of auto-loading it) is what prevents YouTube's
// "Video player configuration error" (Error 153) from ever appearing inside our
// page — the error only occurs when an embed that isn't allowed to play loads by itself.
function youtubeFacadeCardHtml(v, embed) {
    const safeUrl = escapeHtml(embed.watchUrl);
    const thumb = `https://img.youtube.com/vi/${embed.videoId}/hqdefault.jpg`;
    return `
        <div class="relative w-full h-full group">
            <img src="${thumb}" alt="${escapeHtml(v.title)}" class="w-full h-full object-cover">
            <button type="button" onclick="loadYoutubePlayer('${v.id}', '${embed.videoId}')"
                class="absolute inset-0 w-full h-full flex flex-col items-center justify-center gap-2 text-white bg-black/40 group-hover:bg-black/50 transition">
                <span class="w-14 h-14 rounded-full bg-white/95 text-red-600 flex items-center justify-center text-2xl shadow-lg group-hover:scale-105 transition"><i class="fa-solid fa-play ms-1"></i></span>
                <span class="text-xs font-bold">${L('Tap to play', 'اضغط للتشغيل')}</span>
            </button>
            <a href="${safeUrl}" target="_blank" rel="noopener noreferrer"
                class="absolute bottom-2 right-2 text-[10px] font-bold bg-black/60 hover:bg-black/80 text-white px-2 py-1 rounded-md transition">
                <i class="fa-brands fa-youtube text-red-500 me-1"></i>YouTube
            </a>
        </div>
    `;
}

// Swaps the thumbnail facade for the real YouTube iframe (called on user tap only).
function loadYoutubePlayer(videoKey, videoId) {
    const slot = document.getElementById(`videoPlayer-${videoKey}`);
    if (!slot) return;
    slot.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&rel=0" title="YouTube video" class="w-full h-full" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
}

function renderAboutVideos() {
    const box = document.getElementById('aboutVideos');
    if (!box) return;

    state.aboutVideos = loadAboutVideos();
    const canEdit = canEditAbout();
    const allVideos = state.aboutVideos;
    const videos = videoFocusId ? allVideos.filter(v => v.id === videoFocusId) : allVideos;

    // Visitors only see this section once there is something to watch.
    if (!canEdit && allVideos.length === 0) {
        box.innerHTML = '';
        return;
    }

    const inputClass = 'w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-3 focus:outline-none focus:ring-2 focus:ring-sky-500';
    const adminForm = (canEdit && !videoFocusId) ? `
        <form onsubmit="handleAddVideoSubmit(event)" class="grid grid-cols-1 md:grid-cols-5 gap-3 text-xs items-center">
            <input type="text" id="aboutVideoTitle" required maxlength="80" placeholder="${L('Video title', 'عنوان الفيديو')}" class="md:col-span-2 ${inputClass}">
            <input type="file" id="aboutVideoFile" accept="video/*,.mp4,.m4v,.webm,.mov,.mkv,.ogg" onchange="previewAboutVideoFile(event)" class="md:col-span-2 ${IMAGE_PICK_INPUT_CLS}">
            <button type="submit" class="bg-sky-500 hover:bg-sky-600 text-white font-bold rounded-xl py-3 uppercase tracking-wider transition"><i class="fa-solid fa-plus me-1"></i>${L('Add', 'إضافة')}</button>
        </form>
        <p id="aboutVideoFileName" class="text-[11px] text-slate-500 font-bold"></p>
        <p class="text-[11px] text-slate-400">${L('Only admins see this form. Pick a video file from your device (mp4/webm/mov, up to 500 MB).', 'هذا النموذج يظهر للمسؤولين فقط. اختر ملف فيديو من جهازك (mp4/webm).')}</p>
    ` : '';

    const cards = videos.map(v => {
        const embed = getVideoEmbed(v.url);
        let player;
        if (!embed) {
            player = `<div class="w-full h-full flex items-center justify-center text-xs text-slate-400 p-4 text-center">${L('This link can’t be embedded.', 'لا يمكن تضمين هذا الرابط.')}</div>`;
        } else if (embed.platform === 'idb') {
            player = `<video data-idb-id="${escapeHtml(embed.idbId)}" controls controlsList="nodownload noremoteplayback" disablePictureInPicture oncontextmenu="return false" preload="metadata" playsinline class="w-full h-full"></video>`;
        } else if (embed.kind === 'file') {
            player = `<video src="${escapeHtml(embed.src)}" controls controlsList="nodownload noremoteplayback" disablePictureInPicture oncontextmenu="return false" preload="metadata" playsinline class="w-full h-full"></video>`;
        } else if (embed.platform === 'youtube') {
            // Click-to-play facade — no auto-loaded iframe, no Error 153.
            player = youtubeFacadeCardHtml(v, embed);
        } else {
            player = `<iframe src="${escapeHtml(embed.src)}" title="${escapeHtml(v.title)}" class="w-full h-full" loading="lazy" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
        }
        const safeUrl = /^https?:\/\//i.test(v.url) ? escapeHtml(v.url) : '';
        return `
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden bg-slate-50 dark:bg-slate-800/40">
                <div class="aspect-video bg-black" id="videoPlayer-${v.id}">${player}</div>
                <div class="p-3 flex items-center justify-between gap-3">
                    <span class="text-sm font-bold truncate">${escapeHtml(v.title)}</span>
                    <div class="flex items-center gap-3 shrink-0">
                        ${safeUrl && !(embed && (embed.kind === 'file' || embed.platform === 'idb')) ? `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="text-[11px] font-bold text-sky-500 hover:underline">${L('Open', 'فتح')} <i class="fa-solid fa-arrow-up-right-from-square text-[9px]"></i></a>` : ''}
                        ${canEdit ? `<button onclick="copyVideoLink('${v.id}')" class="text-[11px] font-bold text-slate-500 hover:text-sky-500 inline-flex items-center gap-1" title="${L('Generate video link', 'إنشاء رابط الفيديو')}"><i class="fa-solid fa-link"></i> ${L('Link', 'رابط')}</button>` : ''}
                        ${canEdit ? `<button onclick="removeAboutVideo('${v.id}')" class="text-xs text-red-500 hover:text-red-600" title="${L('Remove video', 'حذف الفيديو')}"><i class="fa-solid fa-trash-can"></i></button>` : ''}
                    </div>
                </div>
            </div>
        `;
    }).join('');

    box.innerHTML = `
        <div class="bg-white dark:bg-slate-900 p-8 md:p-10 rounded-3xl border border-slate-200 dark:border-slate-800 space-y-6 shadow-sm">
            <div class="flex items-center gap-4">
                <div class="w-12 h-12 rounded-xl bg-sky-100 dark:bg-sky-950 text-sky-500 flex items-center justify-center font-extrabold text-xl shrink-0">
                    <i class="fa-solid fa-circle-play"></i>
                </div>
                <div>
                    <h3 class="font-extrabold text-lg sm:text-xl text-slate-900 dark:text-white">${L('Our Videos', 'فيديوهاتنا')}</h3>
                    <p class="text-xs sm:text-sm font-semibold text-slate-400 mt-0.5">${L('See how Cooling Art works', 'شاهد كيف تعمل كولينج آرت')}</p>
                </div>
            </div>
            ${videoFocusId ? `
            <div class="flex flex-wrap items-center justify-between gap-3 bg-sky-50 dark:bg-slate-800 border border-sky-200 dark:border-slate-700 rounded-2xl px-5 py-3">
                <span class="text-xs font-bold text-slate-700 dark:text-slate-200">${videos.length ? L('Showing one video only', 'عرض فيديو واحد فقط') : L('This video is not available.', 'هذا الفيديو غير متاح.')}</span>
                <button type="button" onclick="navigateTo('reviews')" class="bg-sky-500 hover:bg-sky-600 text-white font-bold px-4 py-2 rounded-xl text-xs transition">${L('Show all videos', 'عرض كل الفيديوهات')}</button>
            </div>` : ''}
            ${adminForm}
            ${videos.length === 0
            ? (videoFocusId ? '' : `<p class="text-xs text-slate-400 text-center py-6">${L('No videos yet — add the first one above.', 'لا توجد فيديوهات بعد — أضف أول فيديو من الأعلى.')}</p>`)
            : `<div class="grid grid-cols-1 ${videoFocusId ? '' : 'md:grid-cols-2'} gap-5">${cards}</div>`}
        </div>
    `;
    hydrateLocalVideos(box);

}

// ---- Local video files ----
// The picked file is kept as a Blob in IndexedDB (no 5 MB localStorage limit). When the cloud is
// connected it is uploaded to Supabase Storage instead, so every device can play it.
const VIDEO_DB_NAME = 'ca_media';
const VIDEO_STORE = 'videos';
const VIDEO_MAX_BYTES = 500 * 1024 * 1024;
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|ogg|ogv|mov|mkv)$/i;
let pendingAboutVideoFile = null;

function videoDbOpen() {
    return new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error('IndexedDB unavailable')); return; }
        const req = indexedDB.open(VIDEO_DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(VIDEO_STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}
async function videoDbRun(mode, fn) {
    const db = await videoDbOpen();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(VIDEO_STORE, mode);
        const req = fn(tx.objectStore(VIDEO_STORE));
        tx.oncomplete = () => { db.close(); resolve(req ? req.result : undefined); };
        tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    });
}
const videoDbPut = (id, blob) => videoDbRun('readwrite', st => st.put(blob, id));
const videoDbGet = id => videoDbRun('readonly', st => st.get(id));
const videoDbDelete = id => videoDbRun('readwrite', st => st.delete(id));

// Points every locally stored <video data-idb-id> at its Blob.
function hydrateLocalVideos(root) {
    (root || document).querySelectorAll('video[data-idb-id]').forEach(el => {
        const id = el.getAttribute('data-idb-id');
        videoDbGet(id).then(blob => {
            if (blob) { el.src = URL.createObjectURL(blob); return; }
            const msg = L('This video is stored on another device.', 'هذا الفيديو محفوظ على جهاز آخر.');
            el.outerHTML = `<div class="w-full h-full flex items-center justify-center text-xs text-slate-400 p-4 text-center">${msg}</div>`;
        }).catch(() => { /* leave the empty player */ });
    });
}

function previewAboutVideoFile(event) {
    const file = event.target.files && event.target.files[0];
    const nameBox = document.getElementById('aboutVideoFileName');
    if (!file) return;
    const looksLikeVideo = (file.type && file.type.startsWith('video/')) || VIDEO_EXT_RE.test(file.name);
    if (!looksLikeVideo) {
        event.target.value = '';
        showToast(L('Please choose a video file.', 'يرجى اختيار ملف فيديو.'), 'error');
        return;
    }
    if (file.size > VIDEO_MAX_BYTES) {
        event.target.value = '';
        showToast(L('That video is too large (max 500 MB).', 'هذا الفيديو كبير جداً (الحد الأقصى 500 ميجابايت).'), 'error');
        return;
    }
    pendingAboutVideoFile = file;
    if (nameBox) nameBox.textContent = `${L('Selected', 'تم اختيار')}: ${file.name} (${(file.size / 1048576).toFixed(1)} MB)`;
}

async function handleAddVideoSubmit(e) {
    e.preventDefault();
    if (!canEditAbout()) {
        showToast(L('Only admins can edit this section.', 'هذا القسم للمسؤولين فقط.'), 'error');
        return;
    }
    const title = document.getElementById('aboutVideoTitle').value.trim();
    const file = pendingAboutVideoFile;
    if (!title || !file) {
        showToast(L('Please add a title and choose a video file.', 'يرجى إضافة عنوان واختيار ملف فيديو.'), 'error');
        return;
    }
    const btn = e.target.querySelector('button[type="submit"]');
    if (btn) { btn.disabled = true; btn.classList.add('opacity-60'); }

    const id = createDateBasedId('VID');
    let url = null;

    // 1) Cloud upload (visible on every device)
    try {
        if (typeof supabaseClient !== 'undefined' && supabaseClient && cloud && cloud.ready && file.size <= 50 * 1024 * 1024) {
            const ext = ((file.name.match(/\.(\w+)$/) || [])[1] || 'mp4').toLowerCase();
            const path = `videos/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
            const { error } = await supabaseClient.storage.from(CLOUD_BUCKET).upload(path, file, { contentType: file.type || 'video/mp4', upsert: true });
            if (!error) url = supabaseClient.storage.from(CLOUD_BUCKET).getPublicUrl(path).data.publicUrl;
        }
    } catch (err) { /* fall back to this device */ }

    // 2) Local copy on this device
    if (!url) {
        try {
            await videoDbPut(id, file);
            url = 'idb:' + id;
        } catch (err) {
            showToast(L('Could not save the video on this device.', 'تعذر حفظ الفيديو على هذا الجهاز.'), 'error');
            if (btn) { btn.disabled = false; btn.classList.remove('opacity-60'); }
            return;
        }
    }

    state.aboutVideos = loadAboutVideos();
    state.aboutVideos.push({ id, title, url, addedBy: state.currentUser.username, addedAt: new Date().toISOString() });
    let saved = false;
    try { saveState(); saved = true; } catch (err) { /* browser storage is full */ }
    if (!saved) {
        // Not the video's fault (it is only a link): other photos fill the browser. Move them to the cloud and retry.
        showToast(L('Browser storage is full -- moving images to the cloud...', 'ذاكرة المتصفح ممتلئة -- جارٍ نقل الصور إلى السحابة...'), 'info', 5000);
        try { await freeBrowserStorage(); saveState(); saved = true; } catch (err) { /* still full */ }
    }
    if (!saved) {
        state.aboutVideos.pop();
        const u = describeStorageUsage();
        showToast(L(`Browser storage is full (${(u.total / 1048576).toFixed(1)} MB used: ${u.top}). The video itself is not the problem -- large images are. Check the cloud connection and try again.`,
            `ذاكرة المتصفح ممتلئة (${(u.total / 1048576).toFixed(1)} ميجابايت: ${u.top}). المشكلة ليست في الفيديو بل في الصور الكبيرة. تأكد من اتصال السحابة وحاول مرة أخرى.`), 'error', 10000);
        if (btn) { btn.disabled = false; btn.classList.remove('opacity-60'); }
        return;
    }
    pendingAboutVideoFile = null;
    showToast(url.startsWith('idb:')
        ? L('Video added (saved on this device).', 'تمت إضافة الفيديو (محفوظ على هذا الجهاز).')
        : L('Video added.', 'تمت إضافة الفيديو.'), 'success');
    renderAboutVideos();
}

function removeAboutVideo(videoId) {
    if (!canEditAbout()) {
        showToast(L('Only admins can edit this section.', 'هذا القسم للمسؤولين فقط.'), 'error');
        return;
    }
    if (!confirm(L('Remove this video?', 'حذف هذا الفيديو؟'))) return;
    const gone = loadAboutVideos().find(v => v.id === videoId);
    if (gone && String(gone.url).startsWith('idb:')) videoDbDelete(gone.url.slice(4)).catch(() => {});
    state.aboutVideos = loadAboutVideos().filter(v => v.id !== videoId);
    saveState();
    showToast(L('Video removed.', 'تم حذف الفيديو.'), 'success');
    renderAboutVideos();
}

// ================= CONTACT PAGE (editable by head admin & admin) =================
const DEFAULT_CONTACT = { email: 'support@coolingart.com', phone: '+20 100 123 4567', whatsapp: '+20 100 123 4567' };

function loadContactInfo() {
    try {
        const stored = JSON.parse(localStorage.getItem('ca_contact'));
        if (stored && typeof stored === 'object') return { ...DEFAULT_CONTACT, ...stored };
    } catch (e) { /* use defaults */ }
    return { ...DEFAULT_CONTACT };
}

// "010 0123 4567" / "+20 100..." -> international digits for tel: and wa.me links.
function toInternationalDigits(value) {
    let digits = String(value || '').replace(/\D/g, '');
    if (digits.startsWith('00')) digits = digits.slice(2);
    else if (digits.startsWith('0')) digits = '20' + digits.slice(1);
    return digits;
}

function renderContactPage() {
    const box = document.getElementById('contactCards');
    if (!box) return;
    const info = loadContactInfo();
    const cardCls = 'p-4 rounded-2xl bg-slate-50 dark:bg-slate-800 hover:bg-sky-50 dark:hover:bg-slate-700 transition flex flex-col items-center text-center space-y-2 border border-slate-200 dark:border-slate-700';
    box.innerHTML = `
        <a href="mailto:${escapeHtml(info.email)}" class="${cardCls}">
            <i class="fa-solid fa-envelope text-sky-500 text-2xl"></i>
            <span class="text-xs font-bold">${escapeHtml(t('email_us', 'Email Us'))}</span>
            <span class="text-[10px] text-slate-400 break-all">${escapeHtml(info.email)}</span>
        </a>
        <a href="tel:+${toInternationalDigits(info.phone)}" class="${cardCls}">
            <i class="fa-solid fa-phone text-sky-500 text-2xl"></i>
            <span class="text-xs font-bold">${escapeHtml(t('call_hotline', 'Call Hotline'))}</span>
            <span class="text-[10px] text-slate-400" dir="ltr">${escapeHtml(info.phone)}</span>
        </a>
        <a href="https://wa.me/${toInternationalDigits(info.whatsapp)}" target="_blank" rel="noopener noreferrer"
            class="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 transition flex flex-col items-center text-center space-y-2 border border-emerald-200 dark:border-emerald-800">
            <i class="fa-brands fa-whatsapp text-emerald-500 text-2xl"></i>
            <span class="text-xs font-bold text-emerald-700 dark:text-emerald-400">${escapeHtml(t('whatsapp_live', 'WhatsApp Live'))}</span>
            <span class="text-[10px] text-emerald-600 dark:text-emerald-500" dir="ltr">${escapeHtml(info.whatsapp)}</span>
        </a>`;

    const form = document.getElementById('contactEditBox');
    if (!form) return;
    const canEdit = canEditAbout();
    form.classList.toggle('hidden', !canEdit);
    if (!canEdit) return;
    const setText = (id, en, ar) => { const el = document.getElementById(id); if (el) el.textContent = L(en, ar); };
    setText('contactEditTitle', 'Edit contact details', 'تعديل بيانات التواصل');
    setText('contactEditEmailLabel', 'Email', 'البريد الإلكتروني');
    setText('contactEditPhoneLabel', 'Hotline', 'الخط الساخن');
    setText('contactEditWhatsappLabel', 'WhatsApp', 'واتساب');
    const saveLabel = document.querySelector('#contactEditSave span');
    if (saveLabel) saveLabel.textContent = L('Save', 'حفظ');
    // Don't overwrite what the admin is typing while the form is focused.
    if (!form.contains(document.activeElement)) {
        document.getElementById('contactEditEmail').value = info.email;
        document.getElementById('contactEditPhone').value = info.phone;
        document.getElementById('contactEditWhatsapp').value = info.whatsapp;
    }
}

function handleContactEditSubmit(e) {
    e.preventDefault();
    if (!canEditAbout()) {
        showToast(L('Only admins can edit this section.', 'هذا القسم للمسؤولين فقط.'), 'error');
        return;
    }
    const email = document.getElementById('contactEditEmail').value.trim();
    const phone = document.getElementById('contactEditPhone').value.trim();
    const whatsapp = document.getElementById('contactEditWhatsapp').value.trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) {
        showToast(L('Please enter a valid email address.', 'يرجى إدخال بريد إلكتروني صحيح.'), 'error');
        return;
    }
    if (toInternationalDigits(phone).length < 8 || toInternationalDigits(whatsapp).length < 8) {
        showToast(L('Please enter valid phone numbers.', 'يرجى إدخال أرقام هاتف صحيحة.'), 'error');
        return;
    }
    localStorage.setItem('ca_contact', JSON.stringify({ email, phone, whatsapp }));
    showToast(L('Contact details updated.', 'تم تحديث بيانات التواصل.'), 'success');
    document.activeElement && document.activeElement.blur();
    renderContactPage();
}

// ================= CUSTOMER DASHBOARD =================
function renderCustomerDashboard() {
    if (!state.currentUser) return;
    const u = state.currentUser;

    const setText = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.textContent = value;
    };

    setText('custDashName', u.name || u.username);
    setText('custDashUsername', `@${u.username}`);
    setText('custDashId', u.id || 'N/A');
    setText('custDashJoined', u.joinedDate || 'N/A');
    setText('custDashWhatsApp', u.whatsapp || 'N/A');
    setText('custDashPhone', u.contactPhone || 'N/A');
    setText('custDashRole', getRoleLabel(u.role));

    const myOrders = state.orders.filter(o => o.username.toLowerCase() === u.username.toLowerCase());
    setText('custDashOrderCount', myOrders.length);

    const ordersTable = document.getElementById('custDashOrdersTable');
    if (ordersTable) {
        if (myOrders.length === 0) {
            ordersTable.innerHTML = `<tr><td colspan="6" class="text-center p-6 text-slate-400 font-bold">No orders placed yet.</td></tr>`;
        } else {
            ordersTable.innerHTML = myOrders.map(o => `
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td data-label="${L('Date','التاريخ')}" class="p-4 text-slate-400 font-mono">${escapeHtml(o.date)}</td>
                    <td data-label="${L('Order','الطلب')}" class="p-4 font-bold text-sky-500">${escapeHtml(acId(o.id))}</td>
                    <td data-label="${L('Service','الخدمة')}" class="p-4 font-semibold">${escapeHtml(o.itemTitle)}</td>
                    <td data-label="${L('Amount','المبلغ')}" class="p-4 font-extrabold">${getOrderRevenue(o).toLocaleString()} EGP</td>
                    <td data-label="${L('Status','الحالة')}" class="p-4">${getStatusBadge(o.status)}${renderCustomerPaymentLine(o)}${renderCustomerStageLine(o)}</td>
                    <td data-label="${L('Feedback','التقييم')}" class="p-4">${renderCustomerFeedbackCell(o)}</td>
                </tr>
            `).join('');
        }
    }
}

// Payment state shown to the customer: Pending until the admin approves it, then Approved (or Rejected).
function renderCustomerPaymentLine(o) {
    let st = '', method = '';
    if (o.type === 'Insurance') {
        st = o.status === 'Approved' ? 'approved' : o.status === 'Rejected' ? 'rejected' : 'pending'; method = o.gateway;
    } else if (o.type === 'Tech Fix Service') {
        const t = getLinkedTaskForOrder(o.id);
        if (!t || !(Number(t.amountReceived) > 0) || !t.paymentStatus || t.paymentStatus === 'none') return '';
        st = t.paymentStatus; method = t.paymentMethod;
    } else {
        if (!o.paymentStatus || o.paymentStatus === 'none') return '';
        st = o.paymentStatus; method = String(o.gateway || '').replace(/\s*\(Ref:.*\)\s*$/i, '');
    }
    const map = {
        pending: ['bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400', 'fa-hourglass-half', L('Payment pending', 'الدفع بانتظار الموافقة')],
        approved: ['bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400', 'fa-circle-check', L('Payment approved', 'تمت الموافقة على الدفع')],
        rejected: ['bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400', 'fa-circle-xmark', L('Payment rejected', 'تم رفض الدفع')]
    };
    const m = map[st] || map.pending;
    return `<span class="mt-1.5 inline-flex items-center gap-1.5 text-xs font-extrabold px-2.5 py-1 rounded-full ${m[0]}"><i class="fa-solid ${m[1]}"></i>${m[2]}${method ? ' · ' + escapeHtml(String(method)) : ''}</span>`;
}

// Small line under the status telling the customer which step of the repair they're at.
function renderCustomerStageLine(order) {
    if (order.type !== 'Tech Fix Service') return '';
    const task = getLinkedTaskForOrder(order.id);
    if (!task || task.status === 'Done') return '';
    const lines = {
        replace: L('Replacing a part', 'جاري استبدال قطعة'),
        withdraw: L('On the way to the workshop', 'وحدتك في الطريق إلى الورشة'),
        workshop: L('In the workshop — repair in progress', 'وحدتك في الورشة — جاري الإصلاح'),
        return: L('Arriving soon!', 'وحدتك في الطريق إليك — وصل قريباً!')
    };
    const text = lines[getTaskPhase(task)];
    return text ? `<span class="block mt-1 text-[10px] font-semibold text-slate-400">${text}</span>` : '';
}

// Cell shown in "My Orders & Bookings": prompts the customer to leave
// feedback once a unit/repair job's linked task has been marked Done by the
// technician, or shows what they already submitted.
function renderCustomerFeedbackCell(order) {
    if (order.type !== 'Product' && order.type !== 'Tech Fix Service') {
        return `<span class="text-slate-300 dark:text-slate-600">—</span>`;
    }
    const task = getLinkedTaskForOrder(order.id);
    if (!task || task.status !== 'Done') {
        return `<span class="text-[10px] font-bold text-slate-400 uppercase">Awaiting Completion</span>`;
    }
    const doneAt = task.completedAt || task.completedDate;
    const doneLine = doneAt
        ? `<span class="block text-[10px] text-slate-400 mt-1">${L('Job done', 'تم الإنجاز')}: ${escapeHtml(formatDateTime(doneAt))}</span>`
        : '';
    if (order.customerFeedback) {
        const isIssue = order.customerFeedback.status === 'Done - Issue Remains';
        const sentAt = order.customerFeedback.submittedAt || order.customerFeedback.submittedDate;
        const ratingLine = typeof order.customerFeedback.rating === 'number'
            ? `<span class="block mt-1">${renderStarRow(order.customerFeedback.rating, 'text-xs')}</span>`
            : '';
        return `<span class="text-[10px] font-extrabold uppercase px-2.5 py-1 rounded-full ${isIssue ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400' : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400'}">${isIssue ? 'Issue Reported' : 'Satisfied'}</span>`
            + ratingLine
            + doneLine
            + (sentAt ? `<span class="block text-[10px] text-slate-400 mt-0.5">${L('Feedback sent', 'تم إرسال التقييم')}: ${escapeHtml(formatDateTime(sentAt))}</span>` : '');
    }
    return `<button onclick="openFeedbackModal('${order.id}')" class="text-[11px] font-bold text-white bg-sky-500 hover:bg-sky-600 px-3 py-1.5 rounded-lg transition">Leave Feedback</button>${doneLine}`;
}

// ================= CUSTOMER FEEDBACK MODAL =================
let feedbackOrderId = null;
let feedbackRating = null; // null = not chosen yet, 0-5 = chosen

// The 0-5 star picker inside the feedback modal.
function renderFeedbackStars() {
    const box = document.getElementById('feedbackStars');
    if (!box) return;
    const stars = [1, 2, 3, 4, 5].map(n => {
        const filled = feedbackRating !== null && n <= feedbackRating;
        return `<button type="button" onclick="setFeedbackRating(${n})" aria-label="${n}" class="text-3xl leading-none transition ${filled ? 'text-amber-400' : 'text-slate-300 dark:text-slate-600 hover:text-amber-300'}"><i class="fa-solid fa-star"></i></button>`;
    }).join('');
    const zeroActive = feedbackRating === 0;
    const zeroBtn = `<button type="button" onclick="setFeedbackRating(0)" aria-label="0" class="ms-2 text-xs font-bold px-2.5 py-1 rounded-lg border transition ${zeroActive ? 'bg-slate-800 text-white border-slate-800 dark:bg-slate-200 dark:text-slate-900 dark:border-slate-200' : 'border-slate-200 dark:border-slate-700 text-slate-400 hover:text-slate-600'}">0</button>`;
    const valueText = feedbackRating === null ? '' : `<span class="ms-2 text-xs font-bold text-slate-500">${feedbackRating} / 5</span>`;
    box.innerHTML = stars + zeroBtn + valueText;
}

function setFeedbackRating(value) {
    feedbackRating = value;
    const err = document.getElementById('feedbackRatingError');
    if (err) err.classList.add('hidden');
    renderFeedbackStars();
}

function openFeedbackModal(orderId) {
    feedbackOrderId = orderId;
    const statusInput = document.getElementById('feedbackStatusInput');
    const messageInput = document.getElementById('feedbackMessageInput');
    if (statusInput) statusInput.value = 'Done - Satisfied';
    if (messageInput) messageInput.value = '';
    feedbackRating = null;
    const ratingLabel = document.getElementById('feedbackRatingLabel');
    if (ratingLabel) ratingLabel.textContent = L('Rating (0 – 5 stars)', 'التقييم (من 0 إلى 5 نجوم)');
    const ratingError = document.getElementById('feedbackRatingError');
    if (ratingError) ratingError.classList.add('hidden');
    renderFeedbackStars();
    const modal = document.getElementById('feedbackModal');
    if (modal) modal.classList.remove('hidden');
}

function closeFeedbackModal() {
    feedbackOrderId = null;
    const modal = document.getElementById('feedbackModal');
    if (modal) modal.classList.add('hidden');
}

function submitCustomerFeedback() {
    if (!feedbackOrderId) return;
    const order = state.orders.find(o => o.id === feedbackOrderId);
    if (!order) return;

    const status = document.getElementById('feedbackStatusInput').value;
    const message = document.getElementById('feedbackMessageInput').value.trim();

    if (feedbackRating === null) {
        const ratingError = document.getElementById('feedbackRatingError');
        if (ratingError) {
            ratingError.textContent = L('Please choose a rating from 0 to 5.', 'يرجى اختيار تقييم من 0 إلى 5.');
            ratingError.classList.remove('hidden');
        }
        return;
    }

    const submittedNow = new Date();
    order.customerFeedback = {
        status,
        rating: feedbackRating,
        message: message || '',
        submittedAt: submittedNow.toISOString(),
        submittedDate: getLocalDateString(submittedNow)
    };
    saveState();
    closeFeedbackModal();
    showToast('Thanks for your feedback!', 'success');
    renderCustomerDashboard();
}

// Order references are not shown on the admin Task Board.
function stripOrderRef(text) {
    return String(text || '').replace(/\s*Order Ref:\s*[^\s.]+\.?/gi, '');
}

// Task description in the current language (Arabi tasks are built from their own fields).
// Description paragraph (+ a Call button when the customer came from the sheet and the job is still open)
function renderTaskDescription(task) {
    const call = (task.source === 'sheet' && task.phone && task.status !== 'Done')
        ? `<a href="tel:+${toInternationalDigits(task.phone)}" class="mt-2 inline-flex items-center gap-1.5 text-[11px] font-extrabold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 rounded-lg px-3 py-1.5 transition"><i class="fa-solid fa-phone"></i>${L('Call customer', 'اتصل بالعميل')} <span dir="ltr" class="font-mono">${escapeHtml(task.phone)}</span></a>`
        : '';
    return `<p dir="auto" class="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">${escapeHtml(getTaskDescription(task))}</p>${call}`;
}

function getTaskDescription(task) {
    if (task.source === 'sheet') {
        const parts = [`${L('Customer', 'العميل')} ${task.customerName || '—'}`];
        if (task.phone) parts.push(`${L('Phone:', 'الهاتف:')} ${task.phone}`);
        parts.push(`${L('Address:', 'العنوان:')} ${task.address || '—'}.`);
        const notes = task.notes ? ` ${L('Call center notes:', 'ملاحظات الكول سنتر:')} ${task.notes}` : '';
        return parts.join(' — ') + notes;
    }
    if (task.source !== 'arabi') return task.description;
    const prefix = `Customer ${task.customerName || 'N/A'} — Address: ${task.address || 'N/A'}.`;
    const rest = String(task.description || '').startsWith(prefix) ? String(task.description).slice(prefix.length) : '';
    return `${L('Customer', 'العميل')} ${task.customerName || '—'} — ${L('Address:', 'العنوان:')} ${task.address || '—'}.${rest}`;
}

// Wrap Latin/digit runs (AC34, CAS2026..., 450) so they don't scramble Arabic text order
// Repairs imported Arabic: strips invisible bidi/format marks that break word order and spacing,
// converts legacy "presentation form" letters (visual-order text from PDF/old systems) to normal letters.
function cleanArabicText(v) {
    let t = String(v == null ? '' : v);
    if (!t) return t;
    t = t.replace(/[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\u061C\uFEFF\u00AD]/g, '')
         .replace(/[\u00A0\u2007\u202F\u3000]/g, ' ');
    if (/[\uFB50-\uFDFF\uFE70-\uFEFF]/.test(t)) {
        t = t.split('\n').map(line => /[\uFB50-\uFDFF\uFE70-\uFEFF]/.test(line)
            ? Array.from(line.normalize('NFKC')).reverse().join('') : line).join('\n');
    }
    return t.replace(/[ \t]+/g, ' ').trim();
}

function isolateLatin(html) {
    return String(html).replace(/([A-Za-z][A-Za-z0-9_\-\/\.]*|\d[\d\/\.,:\-]*)/g, '<bdi dir="ltr">$1</bdi>');
}

// Address for display: building number split off, empty / "0" parts removed, parts joined cleanly.
function formatAddressForCard(buildingNumber, rawAddress) {
    const [building, rest] = splitBuildingAddress(buildingNumber || '', rawAddress || '');
    const parts = String(rest || '').split(/[,،]+/).map(p => p.replace(/\s+/g, ' ').trim()).filter(p => p && !/^[0٠]+$/.test(p));
    return { building, text: parts.join(state.currentLang === 'ar' ? '، ' : ', ') };
}

// Splits a task title into: what kind of job it is, the fault code (e.g. AC03) and the plain problem text.
// "سحب الوحدة – استلامها: AC03 - (التبريد منعدم)"  ->  job: withdraw, code: AC03, problem: التبريد منعدم
function parseTaskTitle(task) {
    let base = cleanArabicText(task.fix || '') || cleanArabicText(task.title || '');
    if (!cleanArabicText(task.fix || '')) {
        // the title starts with the job type; that part is shown as its own tag instead
        Object.values(PHASE_LABELS).flat().forEach(label => {
            if (base.startsWith(label)) base = base.slice(label.length).replace(/^[\s:：\-–—]+/, '');
        });
    }
    let code = '', problem = base;
    const m = base.match(/^\s*([A-Za-z]{1,4}[\s-]?\d{1,4})\s*[-–—:]\s*([\s\S]*)$/);
    if (m) { code = m[1].replace(/\s+/g, ''); problem = m[2]; }
    problem = problem.replace(/^[\s(（]+|[\s)）]+$/g, '').replace(/\s+/g, ' ').trim();
    return { code, problem: problem || base };
}
const PHASE_ICONS = { repair: 'fa-screwdriver-wrench', replace: 'fa-gears', withdraw: 'fa-truck-ramp-box', workshop: 'fa-industry', return: 'fa-rotate-left', unit: 'fa-box' };

function buildTaskRow(task, technicianUsers, canManageTasks) {
    const needsAssignment = isTaskUnassigned(task);
    const isLate = isTaskLate(task);
    const phase = getTaskPhase(task);
    const loc = getTaskLocation(task);
    const waitingSince = getTaskWaitingSince(task);
    // Two lists: Assign Technician and Assign Assistant (both get the task).
    const techOptions = technicianUsers.filter(u => isPlainTechnician(u) || u.username === task.assignedTo);
    const assistantOptions = technicianUsers.filter(u => isAssistantUser(u) || u.username === task.assistantTo);
    const assignSelect = (kind, list, current, placeholder, warn) => `
        <select onchange="reassignTask('${task.id}', this.value, '${kind}')" style="text-align-last:center" class="block w-full text-center bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-1.5 text-xs ${warn}">
            ${current ? '' : `<option value="" disabled selected>-- ${placeholder} --</option>`}
            ${kind === 'assistant' && current ? `<option value="">-- ${L('No assistant', 'بدون مساعد')} --</option>` : ''}
            ${list.map(tech => `<option value="${tech.username}" ${tech.username === current ? 'selected' : ''}>${escapeHtml(tech.name || tech.username)} · ${escapeHtml(getPositionLabel(tech))}</option>`).join('')}
        </select>`;
    const techWarn = isLate ? 'border-red-500 text-red-600 font-bold' : needsAssignment ? 'border-yellow-400 text-yellow-600 font-bold' : '';
    const roleLabel = (icon, text) => `<span class="block text-center text-[9px] font-extrabold uppercase tracking-wide text-slate-400 mb-0.5"><i class="fa-solid ${icon} me-1"></i>${text}</span>`;
    const assignedCell = (canManageTasks && task.status !== 'Done') ? `
        <div class="space-y-2 min-w-[190px]">
            <div>${roleLabel('fa-screwdriver-wrench', L('Technician', 'الفني'))}${assignSelect('technician', techOptions, task.assignedTo, L('Assign Technician', 'تعيين فني'), techWarn)}</div>
            ${(task.assignedTo || task.assistantTo) ? `<div>${roleLabel('fa-user-group', L('Assistant', 'المساعد'))}${assignSelect('assistant', assistantOptions, task.assistantTo, L('Assign Assistant', 'تعيين مساعد'), '')}</div>` : ''}
        </div>
    ` : `<span class="font-bold">${formatTaskAssignees(task) || '—'}</span>`;
    const linkedOrder = task.orderId ? state.orders.find(o => o.id === task.orderId) : null;
    const isArabi = task.source === 'arabi';
    const hasOwnCustomer = isArabi || task.source === 'sheet';
    const folderLink = (task.folderId && canManageTasks)
        ? `<button type="button" onclick="openCustomerFolder('${task.folderId}')" class="mt-1 inline-flex items-center gap-1 text-[10px] font-extrabold text-amber-600 hover:text-amber-700"><i class="fa-solid fa-folder-open"></i>${L('Customer folder', 'ملف العميل')}</button>`
        : '';
    const customerCell = hasOwnCustomer
        ? `<span dir="auto" class="font-bold text-slate-700 dark:text-slate-200">${escapeHtml(cleanArabicText(task.customerName || ''))}</span>${task.phone ? `<span class="block text-[10px] text-slate-400 font-mono">${escapeHtml(task.phone)}</span>` : ''}`
        : linkedOrder
        ? `<span class="font-bold text-slate-700 dark:text-slate-200">@${linkedOrder.username}</span><span class="block text-[10px] text-slate-400">${escapeHtml(linkedOrder.customerName || '')}</span>`
        : `<span class="text-slate-300 dark:text-slate-600 text-[11px]">N/A</span>`;
    // Every task says whose customer it is, so Arabi and our own tasks can share one table.
    const sourceChip = isArabi
        ? `<span class="inline-flex items-center px-2 py-0.5 mb-1 rounded-full text-[10px] font-extrabold bg-purple-100 text-purple-700 dark:bg-purple-950 dark:text-purple-400">${L('ARABI Customer', 'عميل عربي')}</span>`
        : `<span class="inline-flex items-center px-2 py-0.5 mb-1 rounded-full text-[10px] font-extrabold bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-400">${L('Our Customer', 'عميلنا')}</span>`;

    const delayState = getDelayState(task);
    const delayChip = delayState
        ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-extrabold uppercase ${delayState === 'returned' ? 'bg-teal-100 text-teal-700 dark:bg-teal-950 dark:text-teal-400' : 'bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-950 dark:text-fuchsia-400'}"><i class="fa-solid ${delayState === 'returned' ? 'fa-calendar-check' : 'fa-calendar-xmark'}"></i> ${delayState === 'returned' ? L('Back from delay', 'عاد من التأجيل') : L('Delayed until', 'مؤجل حتى')} ${escapeHtml(task.delay.until)}</span>`
        : '';
    const delayNote = delayState
        ? `<span class="block text-[10px] text-slate-500 dark:text-slate-400 mt-1">${L('Delay reason', 'سبب التأجيل')}: ${escapeHtml(task.delay.reason)}${task.delay.by ? ` · @${escapeHtml(task.delay.by)}` : ''}</span>
           ${canManageTasks ? `<button type="button" onclick="resumeDelayedTask('${task.id}')" class="mt-1.5 text-[10px] font-extrabold bg-slate-100 dark:bg-slate-800 hover:bg-sky-100 dark:hover:bg-sky-950 rounded-lg px-2.5 py-1 transition"><i class="fa-solid fa-play me-1"></i>${L('Resume now', 'استئناف الآن')}</button>` : ''}`
        : '';
    const phaseChip = phase !== 'unit'
        ? `<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[9px] font-extrabold bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 uppercase">${escapeHtml(getPhaseLabel(phase))}</span>`
        : '';
    const stateChip = isLate
        ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-extrabold bg-red-600 text-white uppercase"><i class="fa-solid fa-triangle-exclamation"></i> ${L('Late', 'متأخر')}</span>`
        : needsAssignment
            ? `<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[9px] font-extrabold bg-yellow-100 text-yellow-700 dark:bg-yellow-950 dark:text-yellow-400 uppercase">${L('Needs Assignment', 'بحاجة لتعيين')}</span>`
            : '';

    // ---- tidy layout: Task | Customer + address | Assigned | Details (collapsed) ----
    const rawAddressText = hasOwnCustomer ? cleanArabicText(task.address || '') : cleanArabicText(stripOrderRef(task.description || ''));
    const addr = hasOwnCustomer ? formatAddressForCard(task.buildingNumber, rawAddressText) : { building: '', text: rawAddressText };
    const clamp = 'display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;';
    const areaControl = canManageTasks
        ? `<label class="inline-flex items-center gap-1.5 rounded-lg bg-sky-50 dark:bg-sky-950/30 border border-sky-100 dark:border-sky-900 ps-2 pe-1 py-0.5 text-[10px] font-extrabold text-sky-600 dark:text-sky-400 uppercase"><i class="fa-solid fa-hashtag"></i>${L('Area code', 'كود المنطقة')}
            <input type="text" dir="ltr" value="${escapeHtml(task.areaCode || '')}" placeholder="—" title="${L('Edit area code', 'تعديل كود المنطقة')}"
                onchange="updateTaskAreaCode('${task.id}', this.value)" onkeydown="if(event.key==='Enter'){this.blur();}"
                class="w-16 px-1.5 py-0.5 text-[11px] font-extrabold text-center normal-case text-slate-800 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:ring-2 focus:ring-sky-500"></label>`
        : (task.areaCode ? `<span class="inline-flex items-center gap-1.5 rounded-lg bg-sky-50 dark:bg-sky-950/30 border border-sky-100 dark:border-sky-900 px-2 py-0.5 text-[10px] font-extrabold text-sky-600 dark:text-sky-400 uppercase"><i class="fa-solid fa-hashtag"></i>${L('Area code', 'كود المنطقة')} <span dir="ltr" class="text-[11px] normal-case text-slate-800 dark:text-slate-100">${escapeHtml(task.areaCode)}</span></span>` : '');
    const nameBlock = hasOwnCustomer
        ? `<span dir="auto" class="block font-extrabold text-[13px] text-slate-800 dark:text-slate-100 leading-snug">${escapeHtml(cleanArabicText(task.customerName || ''))}</span>${task.phone ? `<a href="tel:+${toInternationalDigits(task.phone)}" dir="ltr" class="inline-flex items-center gap-1.5 mt-0.5 text-[11px] font-mono text-slate-500 dark:text-slate-400 hover:text-emerald-600"><i class="fa-solid fa-phone text-emerald-500 text-[9px]"></i>${escapeHtml(task.phone)}</a>` : ''}`
        : customerCell;
    const addressCard = (addr.text || addr.building) ? `
        <div class="w-full rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-700/60 px-2.5 py-2 flex flex-col items-center gap-1.5 text-center">
            <i class="fa-solid fa-location-dot text-sky-500 text-xs shrink-0"></i>
            <div class="min-w-0 w-full space-y-1 text-center">
                ${addr.building ? `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[10px] font-extrabold text-slate-600 dark:text-slate-300"><i class="fa-regular fa-building text-[9px]"></i>${L('Bldg', 'مبنى')} <span dir="ltr">${escapeHtml(addr.building)}</span></span>` : ''}
                ${addr.text ? `<span dir="auto" title="${escapeHtml(rawAddressText)}" class="block text-[11px] leading-relaxed text-slate-600 dark:text-slate-300" style="${clamp}">${escapeHtml(addr.text)}</span>` : ''}
            </div>
        </div>` : '';
    const hasNote = techNoteHasContent(task);
    const createdLine = `${L('Created', 'أُنشئت')}: ${escapeHtml(formatDateTime(task.createdAt || task.createdDate))}${task.createdBy && task.createdBy !== 'Customer Sheet' && !/^@?technician/i.test(task.createdBy) ? ` · ${escapeHtml(task.createdBy === 'Arabi Sheet' ? L('Arabi Sheet', 'ملف عربي') : task.createdBy)}` : ''}`;
    const priorityLine = task.priority && task.priority !== 'Normal' ? `<span class="block"><i class="fa-solid fa-flag text-red-400 me-1"></i>${L('Priority', 'الأولوية')}: ${escapeHtml(task.priority)}</span>` : '';
    const dueLine = task.dueDate ? `<span class="block"><i class="fa-solid fa-calendar-day text-slate-400 me-1"></i>${L('Due Date', 'تاريخ الاستحقاق')}: ${escapeHtml(formatDateTime(task.dueDate))}</span>` : '';
    const doneLine = (task.status === 'Done' && (task.completedAt || task.completedDate)) ? `<span class="block"><i class="fa-solid fa-circle-check text-emerald-500 me-1"></i>${L('Done', 'تم الإنجاز')}: ${escapeHtml(formatDateTime(task.completedAt || task.completedDate))}</span>` : '';
    const moreCell = `
        <details class="group text-center">
            <summary class="cursor-pointer select-none inline-flex items-center gap-1.5 text-[11px] font-bold text-sky-600 dark:text-sky-400 hover:text-sky-700 list-none">
                <i class="fa-solid fa-circle-info"></i>${L('Report', 'التقرير')}${hasNote ? '<span class="inline-block w-2 h-2 rounded-full bg-amber-400" title="' + L('Technician notes', 'ملاحظات الفني') + '"></span>' : ''}
            </summary>
            <div class="mt-2 space-y-1.5 text-[11px] text-center text-slate-500 dark:text-slate-400 min-w-[200px]">
                <span class="block">${createdLine}</span>
                ${doneLine}${priorityLine}${dueLine}
                ${task.source === 'sheet' && task.notes ? `<span dir="auto" class="block"><i class="fa-regular fa-note-sticky text-amber-400 me-1"></i>${escapeHtml(task.notes)}</span>` : ''}
                ${loc.label ? `<span class="block"><i class="fa-solid fa-location-dot text-sky-400 me-1"></i>${escapeHtml(getLocationLabel(loc.label))}</span>` : ''}
                ${loc.coords ? `<span class="block">${renderMapLink(loc.coords)}</span>` : ''}
                ${renderReceivedLine(task)}
                ${getRepairPhotoCount(task) ? `<span class="block">${renderRepairPhotosIcon(task)}</span>` : ''}
                ${renderAssignedByDetails(task)}
                ${renderTechNoteView(task)}
            </div>
        </details>`;

    const titleInfo = parseTaskTitle(task);
    return `
    <tr class="align-top hover:bg-slate-50 dark:hover:bg-slate-800/40 ${isLate ? 'bg-red-50 dark:bg-red-950/30 border-l-4 border-l-red-500' : needsAssignment ? 'bg-yellow-50/50 dark:bg-yellow-950/10' : delayState === 'returned' ? 'bg-teal-50/60 dark:bg-teal-950/20' : ''}">
        <td class="p-4 max-w-[280px] text-center" data-label="${L('Job & Problem', 'المهمة والمشكلة')}">
            <div class="flex flex-col items-center gap-2">
                <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-sky-50 dark:bg-sky-950/40 border border-sky-100 dark:border-sky-900 text-[11px] font-extrabold text-sky-700 dark:text-sky-300"><i class="fa-solid ${PHASE_ICONS[phase] || 'fa-wrench'}"></i>${escapeHtml(getPhaseLabel(phase))}</span>
                ${applianceBadge(task)}
                <span dir="auto" class="block font-bold text-[13px] leading-snug text-slate-800 dark:text-slate-100" style="unicode-bidi:plaintext">${isolateLatin(escapeHtml(titleInfo.problem))}</span>
                ${titleInfo.code ? `<span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/30 border border-amber-100 dark:border-amber-900 text-[10px] font-extrabold text-amber-700 dark:text-amber-400"><i class="fa-solid fa-barcode"></i>${L('Fault code', 'كود العطل')} <span dir="ltr" class="text-[11px]">${escapeHtml(titleInfo.code)}</span></span>` : ''}
                <span class="flex flex-wrap items-center justify-center gap-1">${stateChip}${delayChip}</span>
                ${delayNote}
                ${isLate ? `<span class="block text-[10px] text-red-600 dark:text-red-400"><i class="fa-regular fa-clock me-1"></i>${L('Waiting since', 'بانتظار فني منذ')} ${escapeHtml(formatDateTime(waitingSince))}</span>` : ''}
            </div>
        </td>
        <td class="p-4 max-w-[340px] text-center" data-label="${L('Customer','العميل')}">
            <div class="flex flex-col items-center gap-2">
                <div class="flex items-center justify-center gap-2 flex-wrap">${sourceChip}</div>
                <div class="text-center">${nameBlock}</div>
                ${addressCard}
                <div class="flex items-center justify-center gap-2 flex-wrap">${areaControl}${folderLink}</div>
            </div>
        </td>
        <td class="p-4 text-center" data-label="${L('Assigned To','المسند إليه')}">${assignedCell}</td>
        <td class="p-4 text-center" data-label="${L('Report','التقرير')}">${moreCell}</td>
    </tr>
    `;
}

// ================= ADMIN DASHBOARD RENDER =================
// ---- Global Orders: customer "folders" that drop down to show all details ----
const expandedOrderFolders = new Set();
const expandedOrderRows = new Set();

function toggleOrderFolder(key) {
    if (expandedOrderFolders.has(key)) expandedOrderFolders.delete(key);
    else expandedOrderFolders.add(key);
    renderAdminDashboard();
}

function toggleOrderHistory(orderId) {
    if (expandedOrderRows.has(orderId)) expandedOrderRows.delete(orderId);
    else expandedOrderRows.add(orderId);
    renderAdminDashboard();
}

// Every task that belongs to one job (the job itself + each hand-off: replace piece, withdraw, workshop, return).
// Each technician may have written their own note, so the report shows the notes of the whole chain.
function getJobChainTasks(order, task) {
    const seen = new Map();
    const add = t => { if (t && !seen.has(t.id)) seen.set(t.id, t); };
    add(task);
    if (order && order.id && order.source !== 'arabi') state.tasks.filter(t => t.orderId === order.id).forEach(add);
    let grew = true;
    while (grew) {
        grew = false;
        state.tasks.forEach(t => { if (t.parentTaskId && seen.has(t.parentTaskId) && !seen.has(t.id)) { seen.set(t.id, t); grew = true; } });
    }
    return [...seen.values()].sort((a, b) => String(a.createdAt || a.createdDate || '').localeCompare(String(b.createdAt || b.createdDate || '')));
}

// Technician notes (text + photos) of the whole job, for the report
function renderJobTechNotes(order, task) {
    return getJobChainTasks(order, task).filter(techNoteHasContent).map(t => renderTechNoteView(t)).join('');
}

// Full details of one order: timeline on one side, info on the other
function buildOrderHistoryHtml(order) {
    const task = getLinkedTaskForOrder(order.id);
    if (order.source === 'arabi') return buildArabiHistoryHtml(order, task);
    const tech = task && task.assignedTo ? state.users.find(u => u.username === task.assignedTo) : null;

    const events = [];
    events.push({ icon: 'fa-cart-shopping', label: L('Order placed', 'تم إنشاء الطلب'), when: order.createdAt || order.date });
    if (task && task.assignedTo && task.assignedAt) {
        events.push({ icon: 'fa-user-gear', label: `${L('Assigned to', 'تم التكليف إلى')} ${tech ? tech.name : '@' + task.assignedTo}${task.assignedBy ? ` ${L('by', 'بواسطة')} ${assignerText(task.assignedBy)}` : ''}`, when: task.assignedAt });
    }
    if (task && task.assistantTo) {
        const assistant = state.users.find(u => u.username === task.assistantTo);
        events.push({ icon: 'fa-user-group', label: `${L('Assistant', 'المساعد')}: ${assistant ? assistant.name : '@' + task.assistantTo}${task.assistantBy ? ` ${L('by', 'بواسطة')} ${assignerText(task.assistantBy)}` : ''}`, when: (task.assistantBy && task.assistantBy.at) || task.assignedAt });
    }
    if (task && task.acceptedAt) events.push({ icon: 'fa-hand', label: L('Technician accepted', 'قبل الفني المهمة'), when: task.acceptedAt });
    const doneAt = task && (task.completedAt || task.completedDate);
    if (task && task.status === 'Done' && doneAt) events.push({ icon: 'fa-circle-check', label: L('Job done', 'تم الإنجاز'), when: doneAt });
    const collected = getCollectedAmount(order);
    if (collected > 0) events.push({ icon: 'fa-money-bill-wave', label: `${L('Collected on site', 'تم التحصيل')}: ${collected.toLocaleString()} ${t('egp_symbol', 'EGP')}`, when: doneAt });

    const timeline = events.map(e => `
        <li class="flex items-start gap-2.5">
            <span class="mt-0.5 w-6 h-6 shrink-0 rounded-full bg-sky-100 dark:bg-sky-950 text-sky-600 dark:text-sky-400 flex items-center justify-center text-[10px]"><i class="fa-solid ${e.icon}"></i></span>
            <span class="text-xs"><strong class="text-slate-800 dark:text-slate-100">${escapeHtml(e.label)}</strong>${e.when ? `<span class="block text-[10px] text-slate-400">${escapeHtml(formatDateTime(e.when))}</span>` : ''}</span>
        </li>`).join('');

    const info = (label, value) => value ? `<p class="text-xs"><strong class="text-slate-500 dark:text-slate-400">${label}</strong> <span class="text-slate-800 dark:text-slate-100">${value}</span></p>` : '';

    return `
        <div class="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div>
                <p class="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider mb-2">${L('Timeline', 'سجل الطلب')}</p>
                <ul class="space-y-2.5">${timeline}</ul>
            </div>
            <div class="space-y-1.5">
                <p class="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider mb-2">${L('Details', 'التفاصيل')}</p>
                ${info(L('Payment:', 'الدفع:'), escapeHtml(order.gateway || 'N/A'))}
                ${info(L('Amount:', 'المبلغ:'), order.amount > 0 ? `${order.amount.toLocaleString()} ${t('egp_symbol', 'EGP')}` : L('On-Site Quote', 'فحص ميداني'))}
                ${info(L('Location:', 'الموقع:'), escapeHtml(getLocationLabel(order.location) || ''))}
                ${info(L('Address:', 'العنوان:'), escapeHtml(order.customerAddress || ''))}
                ${info(L('Specs:', 'المواصفات:'), escapeHtml(order.specs || ''))}
                ${info(L('Notes:', 'ملاحظات:'), escapeHtml(order.notes || ''))}
                ${renderJobTechNotes(order, task)}
                <div class="pt-1">${renderOrderFeedbackCell(order)}</div>
            </div>
        </div>`;
}

// Arabi requests use the same folder/timeline controls without inventing a customer account.
function buildArabiHistoryHtml(order, task) {
    const d = (label, value) => `<div class="min-w-0"><span class="block text-[10px] uppercase font-bold text-slate-400">${escapeHtml(label)}</span><span class="text-xs font-semibold break-words">${escapeHtml(value || '—')}</span></div>`;
    const current = task && getArabiCurrentTask(task);
    const assigned = current && current.assignedTo ? ((state.users.find(u => u.username === current.assignedTo) || {}).name || current.assignedTo) : (task && task.importedTechnicianAssigned) || '';
    return `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/40">
        ${d(L('Order ID','رقم الطلب'), order.arabiOrderId || order.id)}
        ${d(L('Customer name','اسم العميل'), order.customerName)}
        ${d(L('Building number','رقم العقار'), order.buildingNumber)}
        ${d(L('Address','العنوان'), order.arabiAddress || order.customerAddress)}
        ${d(L('Area code','كود المنطقة'), order.areaCode)}
        ${d(L('Product type','نوع المنتج'), order.productType)}
        ${d(L('Customer complain','شكوى العميل'), order.customerComplain)}
        ${d(L('Date','التاريخ'), order.arabiDate || order.date)}
        ${d(L('Office notes','ملاحظات المكتب'), order.officeNotes)}
        ${d(L('Call center notes','ملاحظات الكول سنتر'), order.callCenterNotes)}
        ${d(L('Services type','نوع الخدمة'), order.arabiServiceType)}
        ${d(L('Has issue','هل توجد مشكلة'), order.hasIssue)}
        ${d('SAP Number', order.sapNumber)}
        ${d(L('Reporting entity','الجهة المبلغة'), order.reportingEntity)}
        ${d(L('Technician assigned','الفني المكلف'), assigned)}
        ${current && current.assignedTo && current.assignedBy ? d(L('Assigned by','أسندها'), assignerText(current.assignedBy)) : ''}
        ${current && current.assistantTo ? d(L('Assistant','المساعد'), ((state.users.find(u => u.username === current.assistantTo) || {}).name || current.assistantTo) + (current.assistantBy ? ` — ${L('assigned by','أسندها')} ${assignerText(current.assistantBy)}` : '')) : ''}
        <div class="sm:col-span-2 lg:col-span-3 flex gap-3 items-center flex-wrap">
            ${current ? renderTaskStatusBadge(current.status) : ''}
            ${current && current.status === 'Done' ? renderRepairPhotosIcon(current, true) : ''}
            ${current && current.completedAt ? `<span class="text-[11px] text-slate-400">${escapeHtml(formatDateTime(current.completedAt))}</span>` : ''}
        </div>
        ${(() => { const notes = renderJobTechNotes(order, task); return notes ? `<div class="sm:col-span-2 lg:col-span-3">${notes}</div>` : ''; })()}
    </div>`;
}

// One customer folder: header (name / phone / count) + orders inside when opened
function buildCustomerFolderHtml(key, list, isHeadAdmin) {
    const cust = state.users.find(u => u.username && u.username.toLowerCase() === key);
    const first = list[0];
    const name = (cust && cust.name) || first.customerName || first.username;
    const phone = (cust && (cust.contactPhone || cust.whatsapp)) || first.customerContactPhone || first.customerWhatsApp || '';
    const open = expandedOrderFolders.has(key);

    const orderCards = list.map(o => o.source === 'arabi' ? `
        <div class="rounded-xl bg-white dark:bg-slate-900 border border-purple-200 dark:border-purple-900/50">
            <div class="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                <button type="button" onclick="toggleOrderHistory('${o.id}')" class="w-7 h-7 shrink-0 rounded-lg text-slate-400 hover:text-sky-500" title="${L('Show details','عرض التفاصيل')}">
                    <i class="fa-solid fa-chevron-down text-xs ${expandedOrderRows.has(o.id) ? 'rotate-180' : ''}"></i>
                </button>
                <span class="text-[10px] px-2 py-1 bg-purple-100 dark:bg-purple-950 text-purple-700 dark:text-purple-300 rounded-full font-extrabold">${L('ARABI Customer','عميل عربي')}</span>
                <span class="font-mono text-xs text-slate-400">${escapeHtml(o.date)}</span>
                <span class="font-bold text-sky-500 text-xs">${escapeHtml(o.arabiOrderId || acId(o.id))}</span>
                <span class="min-w-0 flex-1 basis-48 font-bold text-xs text-slate-800 dark:text-slate-100">${escapeHtml(o.itemTitle)}</span>
                ${renderOrderTaskBadge(o.id)}
                <button type="button" onclick="openArabiRequestDetailsModal('${o.id}')" class="inline-flex items-center gap-1 px-3 py-1.5 bg-sky-500 hover:bg-sky-600 text-white font-bold rounded-lg text-[11px]"><i class="fa-solid fa-eye"></i> ${L('Details','التفاصيل')}</button>
                ${isHeadAdmin ? `<button type="button" onclick="deleteArabiRow('${o.id}')" class="px-2 py-1.5 text-red-500 hover:bg-red-50 dark:hover:bg-slate-800 rounded-lg" title="${L('Delete row','حذف الصف')}"><i class="fa-solid fa-trash-can"></i></button>` : ''}
            </div>
            ${expandedOrderRows.has(o.id) ? `<div class="p-4 border-t border-slate-200 dark:border-slate-700">${buildOrderHistoryHtml(o)}</div>` : ''}
        </div>` : `
        <div class="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <div class="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                <button type="button" onclick="toggleOrderHistory('${o.id}')"
                    class="w-7 h-7 shrink-0 rounded-lg text-slate-400 hover:text-sky-500 hover:bg-sky-50 dark:hover:bg-slate-800 transition"
                    title="${L('Show details', 'عرض التفاصيل')}">
                    <i class="fa-solid fa-chevron-down text-xs transition-transform ${expandedOrderRows.has(o.id) ? 'rotate-180' : ''}"></i>
                </button>
                <span class="text-slate-400 font-mono text-xs">${escapeHtml(o.date || '')}</span>
                <span class="font-bold text-sky-500 text-xs">${escapeHtml(acId(o.id))}</span>
                <span class="min-w-0 flex-1 basis-48 font-bold text-xs text-slate-800 dark:text-slate-100">${escapeHtml(o.itemTitle)}</span>
                <span class="whitespace-nowrap">
                    ${getStatusBadge(o.status)}
                    ${(o.type === 'Product' || o.type === 'Tech Fix Service') ? `<div class="mt-1">${renderOrderTaskBadge(o.id)}</div>` : ''}
                </span>
                <span class="inline-flex items-center gap-2 whitespace-nowrap">
                    <button type="button" onclick="openOrderDetailsModal('${o.id}')"
                        class="inline-flex items-center gap-1.5 px-3 py-1.5 bg-sky-500 hover:bg-sky-600 text-white font-extrabold rounded-lg text-[11px] transition"
                        title="${L('View Full Details', 'عرض التفاصيل الكاملة')}">
                        <i class="fa-solid fa-eye"></i> ${L('Details', 'التفاصيل')}
                    </button>
                    ${isHeadAdmin ? `<button type="button" data-order-title="${escapeHtml(o.itemTitle)}" onclick="openDeleteOrderModal('${o.id}', this.dataset.orderTitle)"
                        class="inline-flex items-center gap-1.5 px-3 py-1.5 bg-red-500 hover:bg-red-600 text-white font-extrabold rounded-lg text-[11px] transition"
                        title="${L('Delete Order', 'حذف الطلب')}">
                        <i class="fa-solid fa-trash-can"></i> ${L('Delete', 'حذف')}
                    </button>` : ''}
                </span>
            </div>
            ${expandedOrderRows.has(o.id) ? `<div class="px-4 pb-4 pt-3 border-t border-slate-100 dark:border-slate-800">${buildOrderHistoryHtml(o)}</div>` : ''}
        </div>`).join('');

    return `
        <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 overflow-hidden">
            <div data-user="${escapeHtml(key)}" onclick="toggleOrderFolder(this.dataset.user)"
                class="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 cursor-pointer hover:bg-sky-50 dark:hover:bg-slate-800 transition select-none">
                <i class="fa-solid ${open ? 'fa-folder-open' : 'fa-folder'} text-amber-400 text-lg"></i>
                <span class="font-extrabold text-sm text-slate-800 dark:text-slate-100">${escapeHtml(name)}</span>
                ${first.source === 'arabi' ? `<span class="text-[10px] text-purple-600 font-extrabold">${L('ARABI Customer','عميل عربي')}</span>` : `<span class="text-xs text-sky-500 font-bold">@${escapeHtml(first.username)}</span>`}
                ${phone ? `<span class="text-xs text-slate-500 font-mono"><i class="fa-solid fa-phone me-1 text-[10px]"></i>${escapeHtml(phone)}</span>` : ''}
                <span class="ms-auto inline-flex items-center gap-3">
                    <span class="text-[11px] font-bold px-2.5 py-1 rounded-full bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-400">${list.length} ${list.length === 1 ? L('order', 'طلب') : L('orders', 'طلبات')}</span>
                    <i class="fa-solid fa-chevron-down text-xs text-slate-400 transition-transform ${open ? 'rotate-180' : ''}"></i>
                </span>
            </div>
            ${open ? `<div class="px-3 pb-3 pt-1 space-y-2">${orderCards}</div>` : ''}
        </div>`;
}

// Dashboard KPIs are real navigation controls, including their icons.
function dashboardNavigate(page, counter) {
    if (page === 'tasks') {
        activeTaskCounter = counter || null;
        dashPanel = 'tasks';
        try { sessionStorage.setItem('ca_dash_panel', 'tasks'); } catch (e) { /* ignore */ }
        if (getCurrentViewId() === 'admin-dashboard') renderAdminDashboard();
        else navigateTo('admin-dashboard');
    } else {
        navigateTo(page);
    }
}
window.dashboardNavigate = dashboardNavigate;

// Hero numbers + the section headings that give the dashboard its hierarchy
// (Today at a glance -> Business overview -> Task board).
function renderDashboardChrome(canManageTasks, isTechnician, isHeadAdmin) {
    const mine = canManageTasks ? state.tasks : state.tasks.filter(t => state.currentUser && isTaskAssignedTo(t, state.currentUser.username));
    const today = getLocalDateString();
    const open = mine.filter(t => t.status !== 'Done');
    const stat = (icon, n, label, page, counter, tone) => `
        <button type="button" onclick="dashboardNavigate('${page}'${counter ? ",'" + counter + "'" : ''})"
            title="${label}" aria-label="${label}" class="dash-hero-chip text-start w-full cursor-pointer ${tone ? 'is-' + tone : ''}">
            <i class="fa-solid ${icon}"></i>
            <span><span class="block text-2xl font-extrabold leading-none">${n}</span><span class="block text-xs font-bold opacity-90 mt-1">${label}</span></span>
        </button>`;
    const hero = document.getElementById('adminHeroStats');
    if (hero) {
        hero.innerHTML =
            stat('fa-list-check', open.length, L('Open tasks', 'مهام مفتوحة'), 'tasks') +
            stat('fa-triangle-exclamation', open.filter(isTaskLate).length, L('Late', 'متأخرة'), 'tasks', 'late', open.some(isTaskLate) ? 'alert' : '') +
            stat('fa-user-clock', open.filter(isTaskUnassigned).length, L('Not assigned', 'غير معينة'), 'tasks', 'unassigned') +
            stat('fa-circle-check', mine.filter(t => t.status === 'Done' && (t.completedDate || '') === today).length, L('Done today', 'منجزة اليوم'), 'customer-log');
    }
    const dateEl = document.getElementById('adminHeroDate');
    if (dateEl) dateEl.textContent = [
        state.currentUser?.name || state.currentUser?.username,
        new Date().toLocaleDateString(state.currentLang === 'ar' ? 'ar-EG' : 'en-US', { weekday: 'long', month: 'long', day: 'numeric' })
    ].join(' · ');
    const head = (id, icon, en, ar, subEn, subAr) => {
        const el = document.getElementById(id);
        if (el) el.innerHTML = whoSectionTitle(icon, L(en, ar), L(subEn, subAr));
    };
    head('dashHeadOverview', 'fa-chart-line', 'Business overview', 'نظرة عامة على العمل', 'Revenue, customers and service quality', 'الإيرادات والعملاء وجودة الخدمة');
    head('dashHeadTasks', 'fa-list-check', 'Task board', 'لوحة المهام', 'What needs action now, and where every job stands', 'ما يحتاج إجراءً الآن وأين وصلت كل مهمة');
    const ov = document.getElementById('dashOverviewSection');
    if (ov) ov.classList.toggle('hidden', !(isHeadAdmin || canManageTasks));
}

// ---- Who assigned the task (shown in the task details for admin / Customer Services) ----
function makeAssignerInfo() {
    const u = state.currentUser;
    if (!u) return null;
    return { username: u.username, name: u.name || u.username, role: u.role, at: new Date().toISOString() };
}

function renderAssignedByCompact(task) {
    const one = (meta, who) => (who && meta)
        ? `<span class="block text-[10px] text-slate-400 mt-1" dir="auto">${L('By', 'بواسطة')} <b>${escapeHtml(meta.name || meta.username || '')}</b>${meta.at ? ` · ${escapeHtml(formatDateTime(meta.at))}` : ''}</span>` : '';
    const out = one(task.assignedBy, task.assignedTo) + one(task.assistantBy, task.assistantTo);
    if (out) return out;
    return (task.assignedTo && task.assignedAt)
        ? `<span class="block text-[10px] text-slate-400 mt-1">${L('By', 'بواسطة')} —</span>` : '';
}

// Task Details column: who assigned the task to the technician (Admin / Customer Services), shown to everyone
function renderAssignedByDetails(task) {
    const roleName = r => isTopAdmin(r) ? L('Admin', 'الأدمن') : r === 'hr' ? L('Customer Services', 'خدمة العملاء') : '';
    const line = (meta, who, label) => (who && meta)
        ? `<span class="block"><i class="fa-solid fa-user-check text-emerald-400 me-1"></i>${label} ${L('assigned by', 'أسندها')} <span class="font-bold text-slate-600 dark:text-slate-300">${escapeHtml(meta.name || meta.username || '')}</span>${roleName(meta.role) ? ` (${escapeHtml(roleName(meta.role))})` : ''}${meta.at ? ` · ${escapeHtml(formatDateTime(meta.at))}` : ''}</span>`
        : '';
    return line(task.assignedBy, task.assignedTo, L('Technician', 'الفني')) + line(task.assistantBy, task.assistantTo, L('Assistant', 'المساعد'));
}

function renderAssignedByLines(task) {
    if (!state.currentUser || !(isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr')) return '';
    const roleLabel = r => isTopAdmin(r) ? L('Admin', 'الأدمن') : r === 'hr' ? L('Customer Services', 'خدمة العملاء') : String(r || '');
    const line = (meta, assignee, label) => (assignee && meta)
        ? `<span class="block"><i class="fa-solid fa-user-check text-emerald-400 me-1"></i>${label} @${escapeHtml(assignee)} ${L('assigned by', 'أسندها')} <span class="font-bold">${escapeHtml(meta.name || meta.username || '')}</span> (${escapeHtml(roleLabel(meta.role))})${meta.at ? ` · ${escapeHtml(formatDateTime(meta.at))}` : ''}</span>`
        : '';
    return line(task.assignedBy, task.assignedTo, L('Technician', 'الفني')) + line(task.assistantBy, task.assistantTo, L('Assistant', 'المساعد'));
}

// ---- Search by name / phone / area code (Task Board + Global Orders) ----
function searchFieldMatches(values, by, rawTerm) {
    const term = String(rawTerm || '').trim();
    if (!term) return true;
    const list = (values || []).filter(v => v !== null && v !== undefined && String(v).trim() !== '');
    if (by === 'name') {
        const t = normalizeIntakeText(term);
        return list.some(v => normalizeIntakeText(v).includes(t));
    }
    if (by === 'phone') {
        const digits = toAsciiDigits(term).replace(/\D/g, '');
        return list.some(v => digits
            ? toAsciiDigits(v).replace(/\D/g, '').includes(digits)
            : String(v).toLowerCase().includes(term.toLowerCase()));
    }
    const t = toAsciiDigits(term).toLowerCase().replace(/\s+/g, '');
    return list.some(v => toAsciiDigits(v).toLowerCase().replace(/\s+/g, '').includes(t));
}

function getTaskSearchFields(task) {
    const order = task.orderId ? state.orders.find(o => o.id === task.orderId) : null;
    const cust = order ? state.users.find(u => String(u.username || '').toLowerCase() === String(order.username || '').toLowerCase()) : null;
    return {
        name: [task.customerName, order && order.customerName, order && order.username, cust && cust.name, cust && cust.username],
        phone: [task.phone, order && order.customerContactPhone, order && order.customerWhatsApp, cust && cust.contactPhone, cust && cust.whatsapp],
        area: [task.areaCode, order && order.areaCode]
    };
}

function getOrderSearchFields(o) {
    const cust = state.users.find(u => String(u.username || '').toLowerCase() === String(o.username || '').toLowerCase());
    return {
        name: [o.customerName, o.username, cust && cust.name, cust && cust.username],
        phone: [o.customerContactPhone, o.customerWhatsApp, cust && cust.contactPhone, cust && cust.whatsapp],
        area: [o.areaCode]
    };
}

// Fills the "Search by" drop-downs in the current language
function refreshSearchByLabels() {
    const names = { all: L('All', 'الكل'), name: L('Name', 'الاسم'), phone: L('Phone', 'الهاتف'), area: L('Area code', 'كود المنطقة') };
    ['adminTaskSearchBy', 'adminOrderSearchBy'].forEach(id => {
        const sel = document.getElementById(id);
        if (sel) Array.from(sel.options).forEach(opt => { opt.textContent = names[opt.value] || opt.value; });
    });
    const lbl = document.getElementById('adminTaskSearchLabel');
    if (lbl) lbl.textContent = L('Search by', 'ابحث بـ');
}

function getTaskSearchState() {
    const by = (document.getElementById('adminTaskSearchBy') || {}).value || 'name';
    const term = ((document.getElementById('adminTaskSearch') || {}).value || '').trim();
    return { by, term };
}


// Revenue calendar: actual accepted receipts, independent of the lifetime counter reset.
var revenueCalendarSelected;
function revenueCalendarEntries() {
    const entries = [];
    const add = (amount, at) => {
        amount = Math.max(0, Number(amount) || 0);
        if (!amount) return;
        const raw = String(at || '');
        const parsed = new Date(raw);
        const day = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : Number.isFinite(parsed.getTime()) ? getLocalDateString(parsed) : '';
        entries.push({ amount, day });
    };
    state.orders.forEach(o => {
        if (o.type === 'Insurance') { if (o.status === 'Approved') add(o.amount, o.approvedAt || o.date); }
        else if (o.paymentStatus === 'approved') add(o.amount, o.paymentDecidedAt || o.date);
    });
    const repairOrders = new Set(state.orders.filter(o => o.type === 'Tech Fix Service').map(o => o.id));
    state.tasks.forEach(t => {
        if (repairOrders.has(t.orderId) || t.source === 'arabi' || t.source === 'sheet') add(getApprovedRepairAmount(t), t.paymentDecidedAt || t.completedDate);
    });
    getManualInsurancePayments().forEach(p => add(p.amount, p.paidAt));
    return entries;
}
function selectRevenueCalendarDay(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    revenueCalendarSelected = day;
    renderRevenueCalendar();
}
function shiftRevenueCalendarMonth(delta) {
    const d = new Date(revenueCalendarSelected + 'T12:00:00');
    d.setDate(1); d.setMonth(d.getMonth() + delta);
    selectRevenueCalendarDay(getLocalDateString(d));
}
function renderRevenueCalendar() {
    const box = document.getElementById('revenueCalendar');
    if (!box) return;
    if (!state.currentUser || !isTopAdmin(state.currentUser.role)) { box.innerHTML = ''; box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    revenueCalendarSelected = revenueCalendarSelected || getLocalDateString();
    const selected = new Date(revenueCalendarSelected + 'T12:00:00');
    const year = selected.getFullYear(), month = selected.getMonth();
    const first = new Date(year, month, 1, 12), last = new Date(year, month + 1, 0, 12);
    const weekStart = new Date(selected); weekStart.setDate(selected.getDate() - (selected.getDay() + 1) % 7);
    const weekEnd = new Date(weekStart); weekEnd.setDate(weekStart.getDate() + 6);
    const start = getLocalDateString(weekStart), end = getLocalDateString(weekEnd);
    const totals = new Map(); let undated = 0;
    revenueCalendarEntries().forEach(p => { if (p.day) totals.set(p.day, (totals.get(p.day) || 0) + p.amount); else undated += p.amount; });
    const sum = (a,b) => Array.from(totals).reduce((n,[k,v]) => n + (k >= a && k <= b ? v : 0), 0);
    const locale = state.currentLang === 'ar' ? 'ar-EG' : 'en-GB';
    const money = n => n.toLocaleString(locale, {maximumFractionDigits:2}) + ' ' + L('EGP','جنيه');
    const today = getLocalDateString();
    const monthLabel = first.toLocaleDateString(locale,{month:'long',year:'numeric'});
    const dateLabel = d => d.toLocaleDateString(locale,{day:'numeric',month:'short',year:'numeric'});
    const tile = (kind,icon,label,value,detail) => `<div class="rev-stat rev-${kind}"><div><div class="rev-label">${label}</div><div class="rev-value">${money(value)}</div><div class="rev-detail">${detail}</div></div><span class="rev-stat-icon"><i class="fa-solid ${icon}"></i></span></div>`;
    let cells = '';
    const offset = (first.getDay()+1)%7;
    for (let i=0;i<offset;i++) cells += '<div class="rev-empty" aria-hidden="true"></div>';
    for (let i=1;i<=last.getDate();i++) {
        const key = getLocalDateString(new Date(year,month,i,12)), amount = totals.get(key)||0;
        const active = key===revenueCalendarSelected;
        cells += `<button type="button" onclick="selectRevenueCalendarDay('${key}')" aria-pressed="${active}" aria-label="${key}: ${money(amount)}" class="revenue-day ${amount>0?'rev-earned':''} ${active?'revenue-selected':''}"><span class="rev-day-top"><b>${i}</b>${key===today?`<small>${L('Today','اليوم')}</small>`:''}</span><strong><span class="rev-dot"></span>${money(amount)}</strong></button>`;
    }
    for(let i=(offset+last.getDate())%7;i>0 && i<7;i++) cells += '<div class="rev-empty" aria-hidden="true"></div>';
    const weekdays = Array.from({length:7},(_,i)=>new Date(2026,0,3+i,12).toLocaleDateString(locale,{weekday:'short'}));
    const rtl = state.currentLang === 'ar';
    box.innerHTML = `<div class="rev-heading"><div class="rev-heading-main"><span class="rev-heading-icon"><i class="fa-solid fa-calendar-days"></i></span><div><h3>${L('Revenue calendar','تقويم الإيرادات')}</h3><p>${L('Track approved payments by day, week and month. Historical totals are not reset.','تابع المدفوعات المعتمدة حسب اليوم والأسبوع والشهر. الإجماليات التاريخية لا تُصفّر.')}</p></div></div><button type="button" class="revenue-nav" onclick="selectRevenueCalendarDay(getLocalDateString())"><i class="fa-solid fa-calendar-day"></i> ${L('Today','اليوم')}</button></div>
    <div class="rev-stats">${tile('daily','fa-calendar-day',L('Selected day','اليوم المحدد'),totals.get(revenueCalendarSelected)||0,dateLabel(selected))}${tile('weekly','fa-calendar-week',L('Selected week','الأسبوع المحدد'),sum(start,end),dateLabel(weekStart)+' – '+dateLabel(weekEnd))}${tile('monthly','fa-chart-simple',L('Monthly revenue','إيرادات الشهر'),sum(getLocalDateString(first),getLocalDateString(last)),monthLabel)}</div>
    <div class="rev-panel"><div class="rev-month-bar"><button type="button" class="revenue-nav" onclick="shiftRevenueCalendarMonth(-1)" aria-label="${L('Previous month','الشهر السابق')}"><i class="fa-solid fa-chevron-${rtl?'right':'left'}"></i></button><strong class="rev-month"><i class="fa-solid fa-calendar"></i> ${monthLabel}</strong><button type="button" class="revenue-nav" onclick="shiftRevenueCalendarMonth(1)" aria-label="${L('Next month','الشهر التالي')}"><i class="fa-solid fa-chevron-${rtl?'left':'right'}"></i></button></div>
    <div class="rev-scroll"><div class="revenue-grid">${weekdays.map(d=>`<div class="rev-weekday">${d}</div>`).join('')}${cells}</div></div><div class="rev-legend"><b>${L('Legend','دليل الألوان')}</b><span><i class="rev-key earned"></i>${L('Revenue received','يوجد إيراد')}</span><span><i class="rev-key zero"></i>${L('No revenue','لا يوجد إيراد')}</span><span><i class="rev-key selected"></i>${L('Selected day','اليوم المحدد')}</span></div></div>${undated?`<p class="text-xs text-amber-600">${L('Undated approved receipts excluded from calendar','مدفوعات معتمدة بلا تاريخ مستبعدة من التقويم')}: ${money(undated)}</p>`:''}`;
}

function renderAdminDashboard() {
    state.users = JSON.parse(localStorage.getItem('ca_users')) || state.users;
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;

    if (!state.currentUser || !isStaffRole(state.currentUser.role)) return;
    refreshApplianceFilter('taskAppliance');
    refreshApplianceFilter('orderAppliance');

    const isHeadAdmin = isTopAdmin(state.currentUser.role);
    const isRealHead = isTopAdmin(state.currentUser.role);
    const isHR = state.currentUser.role === 'hr';
    const isTechnician = state.currentUser.role === 'technician';
    if (isHeadAdmin && !nonAcView() && purgeOrphans()) saveState();
    const canManageTasks = isHeadAdmin || isHR;
    const technicianUsers = state.users.filter(user => user.role === 'technician');
    renderDashboardChrome(canManageTasks, isTechnician, isHeadAdmin);

    // ---- Analytics Grid: full business stats for head admin, task stats for
    // technicians, hidden entirely for Customer Services (they only need tasks + customers) ----
    const grid = document.getElementById('adminAnalyticsGrid');
    if (isHeadAdmin) {
        grid.classList.remove('hidden');
        const totalRev = Math.max(0, getAllRevenue() - (nonAcView() ? 0 : state.revenueResetBaseline));

        grid.innerHTML = `
            <div role="link" tabindex="0" aria-label="${L('View approved payments', 'عرض المدفوعات المعتمدة')}"
                onclick="dashboardNavigate('payments')" onkeydown="if(event.target===this && (event.key==='Enter'||event.key===' ')){event.preventDefault();dashboardNavigate('payments')}"
                class="dash-card dash-accent-sky p-6 space-y-3 xl:col-span-2 cursor-pointer dashboard-kpi-link">
                <div class="flex items-start justify-between gap-3">
                    <div class="flex items-center gap-3">
                        <span class="dash-icon bg-sky-100 dark:bg-sky-950 text-sky-500"><i class="fa-solid fa-sack-dollar"></i></span>
                        <span class="text-xs font-bold text-slate-400 uppercase tracking-wide">${L('Approved Revenue', 'الإيرادات المعتمدة')}</span>
                    </div>
                    <button type="button" ${nonAcView() ? 'hidden' : ''} onclick="event.stopPropagation();confirmResetTotalRevenue()" class="text-[10px] font-extrabold uppercase tracking-wider px-2.5 py-1 rounded-lg bg-amber-100 text-amber-700 hover:bg-amber-200 transition">Reset</button>
                </div>
                <h3 class="text-3xl font-extrabold text-sky-600 dark:text-sky-400">${totalRev.toLocaleString()} <span class="text-sm font-bold text-slate-400">EGP</span></h3>
                <div class="flex flex-wrap gap-2 pt-1">
                    <span class="text-[10px] font-bold px-2.5 py-1 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">${L('Arabi customers', 'عملاء عربي')}: ${getArabiCollectedAmount().toLocaleString()} EGP</span>
                    <span class="text-[10px] font-bold px-2.5 py-1 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">${L('Imported customers', 'العملاء المستوردين')}: ${getSheetCollectedAmount().toLocaleString()} EGP</span>
                </div>
                ${!nonAcView() && state.revenueResetBaseline ? `<p class="text-[10px] text-slate-400">${L('Revenue counted since the last reset.', 'الإيرادات محسوبة منذ آخر إعادة ضبط.')}</p>` : ''}
                <p class="text-[10px] font-bold text-slate-400"><i class="fa-solid fa-arrow-up-right-from-square me-1"></i>${L('Approved payments only · Open Payments', 'المدفوعات المعتمدة فقط · فتح المدفوعات')}</p>
            </div>
            <div role="link" tabindex="0" aria-label="${L('Open customer files', 'فتح ملفات العملاء')}"
                onclick="dashboardNavigate('customer-log')" onkeydown="if(event.target===this && (event.key==='Enter'||event.key===' ')){event.preventDefault();dashboardNavigate('customer-log')}"
                class="dash-card dash-accent-emerald p-6 flex items-center gap-4 cursor-pointer dashboard-kpi-link">
                <span class="dash-icon dash-icon-lg bg-emerald-100 dark:bg-emerald-950 text-emerald-500"><i class="fa-solid fa-users"></i></span>
                <div>
                    <span class="text-xs font-bold text-slate-400 uppercase tracking-wide">${t('customers', 'Customers')}</span>
                    <h3 class="text-3xl font-extrabold mt-0.5">${state.users.filter(u => u.role === 'customer').length}</h3>
                </div>
            </div>
            <div role="link" tabindex="0" aria-label="${L('Open payments accepted by Customer Service', 'فتح المدفوعات المقبولة بواسطة خدمة العملاء')}"
                onclick="dashboardNavigate('payments')" onkeydown="if(event.target===this && (event.key==='Enter'||event.key===' ')){event.preventDefault();dashboardNavigate('payments')}"
                class="dash-card dash-accent-emerald p-6 flex items-center gap-4 cursor-pointer dashboard-kpi-link">
                <span class="dash-icon dash-icon-lg bg-teal-100 dark:bg-teal-950 text-teal-600"><i class="fa-solid fa-hand-holding-dollar"></i></span>
                <div>
                    <span class="text-xs font-bold text-slate-400 uppercase tracking-wide">${L('Accepted Money by CS', 'المبالغ المسجلة بواسطة خدمة العملاء')}</span>
                    <h3 class="text-2xl font-extrabold mt-0.5 text-emerald-600">${getCSAcceptedMoney().toLocaleString()} <span class="text-xs text-slate-400">EGP</span></h3>
                    <span class="text-[10px] font-bold text-slate-400">${L('Approved receipts handled by CS', 'المدفوعات المعتمدة بواسطة خدمة العملاء')}</span>
                </div>
            </div>
        `;
    } else {
        grid.classList.add('hidden');
        grid.innerHTML = '';
    }

    renderRevenueCalendar();

    // ---- Standalone top counters: Total Tasks & Negative Ratings (head admin & Customer Services) ----
    const topCounters = document.getElementById('adminTopCountersGrid');
    if (topCounters) {
        if (canManageTasks) {
            topCounters.classList.remove('hidden');
            // Open tasks only — matches what the Task Board below is actually counting.
            const totalTasksCount = state.tasks.filter(t => t.status !== 'Done').length;
            const negativeRatingsCount = state.orders.filter(o =>
                o.customerFeedback && typeof o.customerFeedback.rating === 'number' && o.customerFeedback.rating <= 2
            ).length;
            topCounters.innerHTML = `
                <button type="button" onclick="dashboardNavigate('tasks')" title="${L('Open task board', 'فتح لوحة المهام')}" class="dash-card dash-accent-sky p-6 flex items-center gap-4 text-start w-full cursor-pointer dashboard-kpi-link">
                    <div class="dash-icon dash-icon-lg bg-sky-100 dark:bg-sky-950 text-sky-500"><i class="fa-solid fa-list-check"></i></div>
                    <div>
                        <span class="text-xs font-bold text-slate-400 uppercase">${t('total_tasks')}</span>
                        <h3 class="text-2xl font-extrabold mt-0.5">${totalTasksCount}</h3>
                    </div>
                </button>
                <button type="button" onclick="dashboardNavigate('reviews')" title="${L('Open ratings', 'فتح التقييمات')}" class="dash-card dash-accent-red p-6 flex items-center gap-4 text-start w-full cursor-pointer dashboard-kpi-link">
                    <div class="dash-icon dash-icon-lg bg-red-100 dark:bg-red-950 text-red-500"><i class="fa-solid fa-star-half-stroke"></i></div>
                    <div>
                        <span class="text-xs font-bold text-slate-400 uppercase">${t('negative_ratings')}</span>
                        <h3 class="text-2xl font-extrabold text-red-500 mt-0.5">${negativeRatingsCount}</h3>
                    </div>
                </button>
                ${isHR ? `<button type="button" onclick="dashboardNavigate('payments')" title="${L('Open Payments', 'فتح المدفوعات')}" class="dash-card dash-accent-emerald p-6 flex items-center gap-4 text-start w-full cursor-pointer dashboard-kpi-link">
                    <div class="dash-icon dash-icon-lg bg-emerald-100 dark:bg-emerald-950 text-emerald-600"><i class="fa-solid fa-hand-holding-dollar"></i></div>
                    <div><span class="text-xs font-bold text-slate-400 uppercase">${L('Accepted Money by CS', 'المدفوعات المقبولة بواسطة خدمة العملاء')}</span>
                        <h3 class="text-2xl font-extrabold mt-0.5 text-emerald-600">${getCSAcceptedMoney().toLocaleString()} EGP</h3>
                        <span class="text-[10px] text-slate-400 font-bold">${L('Open payments / accept new payments', 'عرض المدفوعات / قبول دفعات جديدة')}</span>
                    </div>
                </button>` : ''}`;
        } else {
            topCounters.classList.add('hidden');
            topCounters.innerHTML = '';
        }
    }

    // ---- Task Board section: visible to task managers (head admin/Customer Services) and to
    // technicians (their own assigned tasks) ----
    const tasksSection = document.getElementById('adminTasksSection');
    if (tasksSection) {
        tasksSection.classList.toggle('hidden', !canManageTasks && !isTechnician);
    }

    // ---- Global Orders & Repairs section: head admin only ----
    const ordersSection = document.getElementById('adminOrdersSection');
    const canSeeOrders = isHeadAdmin || isHR;
    if (ordersSection) ordersSection.classList.toggle('hidden', !canSeeOrders);
    const excelBar = document.getElementById('excelExportBar');
    if (excelBar) excelBar.classList.toggle('hidden', !isHeadAdmin);

    if (canSeeOrders) {
        // Only customers ever place orders — staff accounts (admin/Customer Services/
        // technician) shouldn't show up here at all, even under "All Users".
        const selectedAppliance = document.getElementById('orderAppliance')?.value;
        const customerOrders = getAllGlobalOrders().filter(o => !selectedAppliance || applianceOf(o) === selectedAppliance);

        // Populates and preserves the User Filter Dropdown Selection
        const filterSelect = document.getElementById('adminOrderUserFilter');
        const selectedUser = filterSelect ? filterSelect.value : 'all';

        if (filterSelect) {
            const visibleCustomers = nonAcView() ? new Set(customerOrders.map(o => o.username)) : null;
            const userList = state.users.filter(u => !isStaffRole(u.role) && (!visibleCustomers || visibleCustomers.has(u.username))).map(u => u.username);

            let optionsHtml = `<option value="all" ${selectedUser === 'all' ? 'selected' : ''}>${L('All Customers','كل العملاء')}</option>`;
            userList.forEach(uname => {
                const uObj = state.users.find(u => u.username.toLowerCase() === uname.toLowerCase());
                const label = uObj && uObj.name ? `@${uname} (${uObj.name})` : `@${uname}`;
                const isSelected = (uname.toLowerCase() === selectedUser.toLowerCase()) ? 'selected' : '';
                optionsHtml += `<option value="${uname}" ${isSelected}>${label}</option>`;
            });
            filterSelect.innerHTML = optionsHtml;
        }

        // Source tabs: All / Our customers / Arabi (works together with the search box below)
        const isArabiOrder = o => o.source === 'arabi';
        const sourceTabs = document.getElementById('finishedSourceTabs');
        if (sourceTabs) {
            const countOf = k => customerOrders.filter(o => k === 'all' || (k === 'arabi' ? isArabiOrder(o) : !isArabiOrder(o))).length;
            sourceTabs.innerHTML = [['all', L('All', 'الكل')], ['ours', L('Our customers', 'عملاؤنا')], ['arabi', L('Arabi', 'عربي')]]
                .map(([k, label]) => `<button type="button" onclick="setFinishedSource('${k}')" class="cs-tab ${finishedSourceFilter === k ? 'active' : ''}">${label}<span class="cs-tab-count">${countOf(k)}</span></button>`).join('');
        }
        const userFilterWrap = document.getElementById('adminOrderUserFilterWrap');
        if (userFilterWrap) userFilterWrap.classList.toggle('hidden', finishedSourceFilter === 'arabi'); // the customer list only applies to our own customers

        const currentFilter = filterSelect ? filterSelect.value : 'all';
        const bySource = finishedSourceFilter === 'arabi' ? customerOrders.filter(isArabiOrder)
            : finishedSourceFilter === 'ours' ? customerOrders.filter(o => !isArabiOrder(o))
            : customerOrders;
        const byUser = (currentFilter === 'all' || finishedSourceFilter === 'arabi')
            ? bySource
            : bySource.filter(o => !isArabiOrder(o) && String(o.username || '').toLowerCase() === currentFilter.toLowerCase());

        // Search by customer name, username, phone / WhatsApp number or order ref
        const orderSearchInput = document.getElementById('adminOrderSearch');
        const orderSearchTerm = orderSearchInput ? orderSearchInput.value.trim().toLowerCase() : '';
        const orderSearchDigits = orderSearchTerm.replace(/\D/g, '');
        const orderSearchBy = (document.getElementById('adminOrderSearchBy') || {}).value || 'all';
        const filteredOrders = !orderSearchTerm ? byUser : byUser.filter(o => {
            if (orderSearchBy !== 'all') return searchFieldMatches(getOrderSearchFields(o)[orderSearchBy], orderSearchBy, orderSearchTerm);
            const cust = state.users.find(u => u.username.toLowerCase() === String(o.username || '').toLowerCase());
            const texts = [o.id, o.arabiOrderId, o.username, o.customerName, o.customerAddress, o.areaCode, o.sapNumber, o.customerComplain, cust && cust.name, cust && cust.username];
            const phones = [o.customerWhatsApp, o.customerContactPhone, cust && cust.whatsapp, cust && cust.contactPhone];
            if (texts.filter(Boolean).some(t => String(t).toLowerCase().includes(orderSearchTerm))) return true;
            return phones.filter(Boolean).some(p => {
                const raw = String(p).toLowerCase();
                const digits = raw.replace(/\D/g, '');
                return raw.includes(orderSearchTerm) || (orderSearchDigits.length > 0 && digits.includes(orderSearchDigits));
            });
        });

        // Customer folders (grouped by customer, newest activity first)
        if (orderSearchInput) orderSearchInput.placeholder = L('Search by name, order ID, SAP, phone or area code...', 'ابحث بالاسم أو رقم الطلب أو SAP أو الهاتف أو كود المنطقة...');
        const foldersBox = document.getElementById('adminOrdersFolders');
        const orderTime = o => new Date(o.createdAt || o.date || 0).getTime();
        const groups = new Map();
        filteredOrders.forEach(o => {
            const key = String(o.username || '').toLowerCase();
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(o);
        });
        groups.forEach(list => list.sort((a, b) => orderTime(b) - orderTime(a)));
        const sortedGroups = [...groups.entries()].sort((a, b) => orderTime(b[1][0]) - orderTime(a[1][0]));

        if (foldersBox) {
            foldersBox.innerHTML = sortedGroups.length
                ? sortedGroups.map(([key, list]) => buildCustomerFolderHtml(key, list, isHeadAdmin)).join('')
                : `<p class="text-center p-8 text-slate-400 font-bold text-sm">${L('No customers or orders found.', 'لا يوجد عملاء أو طلبات.')}</p>`;
        }
    }

    // Admin-only: the reset-data card
    renderDataResetSection(isHeadAdmin && !nonAcView());

    // Team Accounts + Labor Dashboard now live on the Who Are We page (kept up to date from here too)
    renderManagePanel();
    renderCustomerFolders();

    taskBoardSignature = getTaskBoardSignature();

    const countersBox = document.getElementById('adminTaskCounters');
    if (countersBox) {
        countersBox.classList.toggle('hidden', !canManageTasks);
        if (canManageTasks) countersBox.innerHTML = renderTaskCounters();
    }
    const workloadBox = document.getElementById('technicianWorkloadBox');
    if (workloadBox) workloadBox.innerHTML = (isHeadAdmin || canManageTasks) ? renderTechnicianWorkload() : '';

    // Search the Task Board by name / phone / area code
    refreshSearchByLabels();
    const taskSearch = getTaskSearchState();
    const taskSearchInput = document.getElementById('adminTaskSearch');
    if (taskSearchInput) taskSearchInput.placeholder = taskSearch.by === 'phone' ? L('Type a phone number...', 'اكتب رقم الهاتف...')
        : taskSearch.by === 'area' ? L('Type an area code...', 'اكتب كود المنطقة...') : L('Type a customer name...', 'اكتب اسم العميل...');
    const taskSearchBar = document.getElementById('adminTaskSearchBar');
    if (taskSearchBar) taskSearchBar.classList.toggle('hidden', !canManageTasks);
    const taskMatches = task => !canManageTasks || !taskSearch.term || searchFieldMatches(getTaskSearchFields(task)[taskSearch.by], taskSearch.by, taskSearch.term);

    // List of the clicked counter, shown right under the counters.
    const filterPanel = document.getElementById('adminTaskFilterPanel');
    if (filterPanel) {
        const def = TASK_COUNTERS.find(d => d.key === activeTaskCounter);
        const showPanel = canManageTasks && !!def;
        filterPanel.classList.toggle('hidden', !showPanel);
        if (showPanel) {
            const list = getTasksForCounter(def.key).filter(taskMatches);
            document.getElementById('adminTaskFilterTitle').textContent = `${L(def.en, def.ar)} (${list.length})`;
            const mainHead = document.getElementById('adminTasksTable').parentElement.querySelector('thead');
            document.getElementById('adminTaskFilterHead').innerHTML = mainHead ? mainHead.innerHTML : '';
            document.getElementById('adminTaskFilterBody').innerHTML = list.length
                ? list.map(task => buildTaskRow(task, technicianUsers, canManageTasks)).join('')
                : `<tr><td colspan="4" class="text-center p-6 text-slate-400 font-bold">No tasks in this category.</td></tr>`;
        }
    }

    // When a counter is selected, only that counter's list is shown (the full board is hidden).
    const mainWrap = document.getElementById('adminTaskMainWrap');
    if (mainWrap) mainWrap.classList.toggle('hidden', canManageTasks && TASK_COUNTERS.some(d => d.key === activeTaskCounter));

    const taskTable = document.getElementById('adminTasksTable');
    if (taskTable) {
        // Done tasks leave the board — they live on the customer's row in the Global Orders list.
        const activeTasks = state.tasks.filter(task => (!canManageTasks || matchesTaskAppliance(task)) && task.status !== 'Done');
        const visibleTasks = (canManageTasks ? activeTasks : activeTasks.filter(task => isTaskAssignedTo(task, state.currentUser.username) && getDelayState(task) !== 'delayed')).filter(taskMatches);
        if (visibleTasks.length === 0) {
            taskTable.innerHTML = `<tr><td colspan="4" class="text-center p-6 text-slate-400 font-bold">${canManageTasks && taskSearch.term ? L('No tasks match your search.', 'لا توجد مهام مطابقة للبحث.') : 'No active tasks.'}</td></tr>`;
        } else {
            taskTable.innerHTML = visibleTasks.map(task => buildTaskRow(task, technicianUsers, canManageTasks)).join('');
        }
    }

    renderDashSide(isHeadAdmin, canManageTasks);

    renderAdminChats();
    applyRoleBasedNav();
}

// ================= CUSTOMER INTAKE (Excel sheet -> customer folders + tasks) =================
// Sheet columns: Customer Name, Building Number, Address, Issue, Call Center Notes, Bridge Number.
//  - address = building number + address, and the bridge number is the customer's phone
//  - every customer gets ONE folder (profile + history log); every new row becomes a task in that folder
//  - uploading the same sheet again only adds the rows that are not in a folder's history yet
function loadCustomerFolders() {
    try {
        const stored = JSON.parse(localStorage.getItem('ca_customer_folders'));
        if (Array.isArray(stored)) return stored.filter(f => f && f.id);
    } catch (e) { /* start empty */ }
    return [];
}

// ---- Customer Log sources: our customers (registered accounts + call-center sheet) and Arabi customers ----
function stableHash(text) {
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
}

// Same customer -> same folder id on every device, so two devices never create duplicates.
function folderIdForKey(key) {
    return 'CF-' + stableHash(key) + stableHash(key.split('').reverse().join(''));
}

// Every folder has exactly ONE category. A folder that is a registered account or came from the
// Customer Files Excel is "ours"; a folder that exists only because of the Arabi sheet is "arabi".
function folderCategory(f) {
    const tags = Array.isArray(f.tags) ? f.tags : [];
    if (f.source === 'excel' || f.source === 'account' || tags.includes('ours')) return 'ours';
    if (f.source === 'arabi' || tags.includes('arabi')) return 'arabi';
    return 'ours';
}

function folderOrigins(f) {
    const cat = folderCategory(f);
    return { ours: cat === 'ours', arabi: cat === 'arabi' };
}

// Customer Services never sees folders that exist only because of the Arabi sheet.
function folderVisibleToViewer(f) {
    return true; // Arabi customers are our customers too: same history for everyone
}

// Copies Arabi customers (from the Arabi extraction tasks) and registered customers into the folders.
// Safe to run again and again: only missing folders / history lines are added.
function syncCustomerLogSources() {
    const folders = loadCustomerFolders();
    const tasks = Array.isArray(state.tasks) ? state.tasks : [];
    const byKey = new Map(folders.map(f => [f.key, f]));
    let foldersChanged = false, tasksChanged = false;

    const ensureFolder = (row, source, tag, createdAt, altPhones) => {
        const keys = [intakeFolderKey(row)].concat((altPhones || []).map(p => intakeFolderKey({ name: row.name, phone: p, address: row.address })));
        let f = keys.map(k => byKey.get(k)).find(Boolean);
        if (!f && intakePhoneDigits(row.phone).length >= 7) {
            const nm = normalizeIntakeText(row.name), ad = normalizeIntakeText(row.address);
            f = folders.find(x => intakePhoneDigits(x.phone).length < 7 && normalizeIntakeText(x.name) === nm && normalizeIntakeText(x.address) === ad);
            if (f) { byKey.delete(f.key); f.key = keys[0]; f.phone = row.phone; byKey.set(f.key, f); foldersChanged = true; }
        }
        if (!f) {
            f = { id: folderIdForKey(keys[0]), key: keys[0], name: row.name, phone: row.phone, address: row.address, areaCode: row.areaCode || '', source, createdAt: createdAt || new Date().toISOString(), history: [], tags: [tag] };
            folders.push(f);
            byKey.set(keys[0], f);
            foldersChanged = true;
        } else {
            f.tags = Array.isArray(f.tags) ? f.tags : [];
            if (!f.tags.includes(tag)) { f.tags.push(tag); foldersChanged = true; }
            if (!f.name && row.name) { f.name = row.name; foldersChanged = true; }
            if (!f.phone && row.phone) { f.phone = row.phone; foldersChanged = true; }
            if (!f.address && row.address) { f.address = row.address; foldersChanged = true; }
            if (!f.areaCode && row.areaCode) { f.areaCode = row.areaCode; foldersChanged = true; }
        }
        return f;
    };

    tasks.forEach(t => {
        if (t.source !== 'arabi' || t.parentTaskId) return;
        const f = ensureFolder({ name: t.customerName || '', phone: t.phone || '', address: t.address || '', areaCode: t.areaCode || '' }, 'arabi', 'arabi', t.createdAt);
        if (t.folderId !== f.id) { t.folderId = f.id; tasksChanged = true; }
        f.history = f.history || [];
        const issueText = normalizeIntakeText(t.fix || t.title);
        if (!f.history.some(h => h.taskId === t.id || (h.file === 'Arabi Sheet' && normalizeIntakeText(h.issue) === issueText))) {
            f.history.push({ id: 'H-' + t.id, type: 'issue', at: t.createdAt || new Date().toISOString(), issue: t.fix || t.title, notes: '', address: t.address || '', rowKey: 'arabi:' + t.id, taskId: t.id, file: 'Arabi Sheet' });
            foldersChanged = true;
        }
    });

    (state.users || []).forEach(u => {
        if (u.role !== 'customer') return;
        const phones = [u.contactPhone, u.whatsapp].filter(p => intakePhoneDigits(p).length >= 7);
        const joined = u.joinedDate ? new Date(u.joinedDate) : null;
        ensureFolder({ name: u.name || u.username, phone: phones[0] || '', address: '' }, 'account', 'ours',
            joined && !isNaN(joined) ? joined.toISOString() : undefined, phones.slice(1));
    });

    // Live numbers: a folder is "ours" through an account only while that account still exists.
    const livePhones = new Set();
    (state.users || []).forEach(u => {
        if (u.role !== 'customer') return;
        [u.contactPhone, u.whatsapp].forEach(p => { const d = intakePhoneDigits(p); if (d.length >= 7) livePhones.add(d); });
    });
    const liveNames = new Set((state.users || []).filter(u => u.role === 'customer').map(u => normalizeIntakeText(u.name || u.username)));
    const accountAlive = f => livePhones.has(intakePhoneDigits(f.phone)) || (intakePhoneDigits(f.phone).length < 7 && liveNames.has(normalizeIntakeText(f.name)));
    for (let i = folders.length - 1; i >= 0; i--) {
        const f = folders[i];
        if (f.source === 'excel' || accountAlive(f)) continue;
        if (Array.isArray(f.tags) && f.tags.includes('ours')) { f.tags = f.tags.filter(x => x !== 'ours'); foldersChanged = true; }
        if (f.source === 'account') {
            if (Array.isArray(f.tags) && f.tags.includes('arabi')) { f.source = 'arabi'; foldersChanged = true; }
            else { folders.splice(i, 1); foldersChanged = true; }
        }
    }

    state.customerFolders = folders;
    if (foldersChanged || tasksChanged) saveState();
    return foldersChanged || tasksChanged;
}

let folderSourceFilter = 'all'; // all | ours | arabi
function setFolderSource(key) {
    folderSourceFilter = key;
    renderCustomerFolders();
}

// Arabic-Indic and Persian digits -> 0-9
function toAsciiDigits(text) {
    return String(text === null || text === undefined ? '' : text)
        .replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660))
        .replace(/[\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) - 0x06F0));
}

// For comparing Arabic text: ignores diacritics, tatweel, alef / ya / ta-marbuta spellings, case and extra spaces
function normalizeIntakeText(text) {
    return toAsciiDigits(text)
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
        .replace(/\u0649/g, '\u064A')
        .replace(/\u0629/g, '\u0647')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function intakePhoneDigits(phone) {
    const digits = toAsciiDigits(phone).replace(/\D/g, '');
    return digits.length > 10 ? digits.slice(-10) : digits;
}

function cleanIntakePhone(value) {
    const raw = toAsciiDigits(value).replace(/[\s\-()]/g, '');
    const digits = raw.replace(/\D/g, '');
    if (digits.length === 10 && digits[0] === '1') return '0' + digits; // Excel dropped the leading 0
    return raw;
}

// First match wins, and one column is used for one field only (so "Building Number" is not mistaken for the phone)
const INTAKE_HEADERS = [
    ['areaCode', /area\s*code|\u0643\u0648\u062F\s*(\u0627\u0644)?\u0645\u0646\u0637\u0642\u0629|\u0631\u0645\u0632\s*(\u0627\u0644)?\u0645\u0646\u0637\u0642\u0629/i],
    ['bridge', /bridge|\u0628\u0631\u064A\u062F\u062C|\u0627\u0644\u062C\u0633\u0631|\u062C\u0633\u0631/i],
    ['building', /building|bldg|\u0628\u0646\u0627\u064A\u0629|\u0639\u0645\u0627\u0631\u0629|\u0645\u0628\u0646\u0649|\u0631\u0642\u0645 \u0627\u0644\u0639\u0645\u0627\u0631|\u0631\u0642\u0645 \u0627\u0644\u0645\u0628\u0646/i],
    ['notes', /note|remark|comment|\u0645\u0644\u0627\u062D\u0638|\u0643\u0648\u0644 \u0633\u0646\u062A\u0631/i],
    ['issue', /issue|problem|fault|fix|complaint|\u0639\u0637\u0644|\u0645\u0634\u0643\u0644|\u0634\u0643\u0648/i],
    ['address', /address|street|area|\u0639\u0646\u0648\u0627\u0646|\u0634\u0627\u0631\u0639|\u0645\u0646\u0637\u0642/i],
    ['phone', /phone|mobile|tel|whats|\u0647\u0627\u062A\u0641|\u0645\u0648\u0628\u0627\u064A\u0644|\u062A\u0644\u064A\u0641\u0648\u0646|\u0645\u062D\u0645\u0648\u0644|\u0631\u0642\u0645/i],
    ['name', /name|customer|client|\u0627\u0633\u0645|\u0627\u0644\u0639\u0645\u064A\u0644|\u0639\u0645\u064A\u0644/i]
];

// Sheet (array of rows) -> [{ name, phone, address, issue, notes }]
function parseIntakeRows(matrix) {
    // The common 13-column template (14 with the old Building Number column) is accepted by both Customer Log and Arabi.
    // Old Customer Log (6 columns) and old Arabi (4 columns) are still supported.
    const header = ((matrix && matrix[0]) || []).map(v => String(v || '').trim().toLowerCase());
    const isEnglishTemplate = header.includes('order id') && header.includes('customer complain');
    const isArabicTemplate = header.includes('رقم الطلب') && header.includes('شكوى العميل');
    if (isEnglishTemplate || isArabicTemplate) {
        return parseArabiRows(matrix).map(r => ({
            orderId: r.orderId, name: r.name, phone: r.phone,
            building: r.building, rawAddress: r.address, areaCode: r.areaCode,
            address: [r.building, r.address].filter(Boolean).join(' '),
            issue: r.fix, notes: r.callCenterNotes, productType: r.productType,
            date: r.date, officeNotes: r.officeNotes, servicesType: r.servicesType,
            hasIssue: r.hasIssue, sapNumber: r.sapNumber,
            reportingEntity: r.reportingEntity, assigned: r.assigned
        }));
    }
    const rows = matrix
        .map(r => r.map(c => String(c === null || c === undefined ? '' : c).trim()))
        .filter(r => r.some(Boolean));
    if (!rows.length) return [];

    const map = {};
    const usedColumns = new Set();
    rows[0].forEach((cell, i) => {
        for (const [key, pattern] of INTAKE_HEADERS) {
            if (map[key] === undefined && !usedColumns.has(i) && pattern.test(cell)) {
                map[key] = i;
                usedColumns.add(i);
                break;
            }
        }
    });

    let body = rows;
    if (Object.keys(map).length >= 3) {
        body = rows.slice(1);
    } else {
        // No recognisable header row: use the column order of the sheet
        Object.keys(map).forEach(k => delete map[k]);
        const order = rows[0].length >= 6
            ? ['name', 'building', 'address', 'issue', 'notes', 'bridge']
            : ['name', 'address', 'issue', 'notes', 'bridge'];
        order.forEach((key, i) => { map[key] = i; });
    }

    const pick = (r, key) => (map[key] === undefined ? '' : cleanArabicText(r[map[key]] || ''));
    return body.map(r => ({
        name: pick(r, 'name'),
        phone: cleanIntakePhone(pick(r, 'bridge') || pick(r, 'phone')),
        address: [pick(r, 'building'), pick(r, 'address')].filter(Boolean).join(' '),
        areaCode: pick(r, 'areaCode'),
        issue: pick(r, 'issue'),
        notes: pick(r, 'notes')
    }));
}

// Same customer + same issue = same row, however it is typed (spaces, Arabic spellings, 0 in front of the number)
// Preserve the original keys for AC sheets and distinguish otherwise identical jobs.
function applianceKeySuffix(row) {
    const key = applianceOf(row);
    return key === 'ac' ? '' : '|' + key;
}

function intakeRowKey(r) {
    return r.orderId ? 'id:' + normalizeIntakeText(r.orderId)
        : [r.name, intakePhoneDigits(r.phone), r.address, r.issue].map(normalizeIntakeText).join('|') + applianceKeySuffix(r);
}

// Same phone (or, without a phone, same name + address) = same customer = same folder
function intakeFolderKey(r) {
    const digits = intakePhoneDigits(r.phone);
    return digits.length >= 7 ? 'tel:' + digits : 'name:' + normalizeIntakeText(r.name) + '|' + normalizeIntakeText(r.address);
}

// ---- Memory of rows already read from sheets ----
// A row that was read once is never read again, even if its task / row was deleted or finished later.
// Uploading the same file (or an updated copy of it) only picks up rows that are really new.
const IMPORT_LEDGER_KEY = 'ca_import_ledger';
function loadImportLedger() {
    try {
        const stored = JSON.parse(localStorage.getItem(IMPORT_LEDGER_KEY));
        if (Array.isArray(stored)) return stored.filter(i => i && typeof i.id === 'string');
    } catch (e) { /* nothing saved yet */ }
    return [];
}
function saveImportLedger(items) {
    localStorage.setItem(IMPORT_LEDGER_KEY, JSON.stringify(items));
}

// ---- One shared "already known" check for BOTH Excel imports (Arabi page + Customer Log) ----
// A row is known only if it exists RIGHT NOW: on this page, in the dashboard tasks, or in orders.
// A row that was deleted is NOT remembered, so it can be uploaded again.
function importContentKey(name, address, issue, row) {
    return [name, address, issue].map(normalizeIntakeText).join('|') + applianceKeySuffix(row);
}
function buildKnownImportRows() {
    const ids = new Set();
    const content = new Set();
    const addId = v => { const n = normalizeIntakeText(v || ''); if (n) ids.add(n); };
    state.allOrders.forEach(o => { addId(o.id); addId(o.arabiOrderId); });
    state.allTasks.forEach(t => {
        addId(t.id); addId(t.orderId); addId(t.arabiOrderId); addId(t.importedOrderId);
        if ((t.source === 'arabi' || t.source === 'sheet') && !t.parentTaskId) {
            content.add(importContentKey(t.customerName, t.arabiAddress !== undefined ? t.arabiAddress : t.address, t.fix, t));
        }
    });
    return {
        isKnown(r) {
            if (r.orderId) return ids.has(normalizeIntakeText(r.orderId));
            return content.has(importContentKey(r.name, r.address, r.fix || r.issue, r));
        },
        add(r) {
            if (r.orderId) ids.add(normalizeIntakeText(r.orderId));
            else content.add(importContentKey(r.name, r.address, r.fix || r.issue, r));
        }
    };
}

// Arabi Extraction (page, Excel import, templates, delete) is for the admin AND Customer Services.
function canUseArabi() {
    return !!state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr');
}

function canImportCustomers() {
    return !!state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr');
}

// Reads .xlsx / .xls / .csv. Arabic CSV files are UTF-8 or Windows-1256; reading them the default way turns the text into garbage.
function readSheetMatrix(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = reject;
        reader.onload = e => {
            try {
                const bytes = new Uint8Array(e.target.result);
                let wb;
                if (/\.csv$/i.test(file.name)) {
                    let text;
                    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
                    catch (err) { text = new TextDecoder('windows-1256').decode(bytes); }
                    wb = XLSX.read(text, { type: 'string' });
                } else {
                    wb = XLSX.read(bytes, { type: 'array' });
                }
                const ws = wb.Sheets[wb.SheetNames[0]];
                resolve(XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false }));
            } catch (err) {
                reject(err);
            }
        };
        reader.readAsArrayBuffer(file);
    });
}

let intakeLastResult = null;

function handleCustomerSheet(input) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file || !canImportCustomers()) return;
    if (typeof XLSX === 'undefined') {
        showToast(L('Excel reader could not load. Check your internet connection and refresh.', 'تعذر تحميل قارئ الإكسل. تأكد من الاتصال بالإنترنت وأعد تحميل الصفحة.'), 'error');
        return;
    }
    readSheetMatrix(file).then(matrix => {
        intakeLastResult = importCustomerRows(parseIntakeRows(matrix), file.name);
        renderCustomerFolders();
        const r = intakeLastResult;
        showToast(r.added
            ? L(`${r.added} new row(s) imported.`, `تم استيراد ${r.added} صف جديد.`)
            : L('No new rows were found in that file.', 'لم يتم العثور على صفوف جديدة في الملف.'),
            r.added ? 'success' : 'error');
    }).catch(() => {
        showToast(L('That file is not a valid Excel sheet.', 'هذا الملف ليس ملف إكسل صالحاً.'), 'error');
    });
}

function importCustomerRows(rows, fileName) {
    // Work on the latest data: another device may have imported a moment ago
    state.customerFolders = loadCustomerFolders();
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;

    const knownRows = new Set();
    state.customerFolders.forEach(f => (f.history || []).forEach(h => { if (h.rowKey) knownRows.add(h.rowKey); }));
    const ledger = loadImportLedger();
    ledger.forEach(i => { if (i.id.startsWith('intake:')) knownRows.add(i.id.slice(7)); });
    const newLedger = [];
    const known = buildKnownImportRows();
    const usedIds = new Set(state.allTasks.map(t => t.id));
    const knownOrderIds = new Set(state.orders.map(o => normalizeIntakeText(o.id)));
    state.tasks.filter(t => t.source === 'arabi' && t.arabiOrderId).forEach(t => knownOrderIds.add(normalizeIntakeText(t.arabiOrderId)));
    const now = new Date();
    const result = { file: fileName, added: 0, repeated: 0, invalid: 0, newCustomers: 0 };
    const newTasks = [];

    rows.forEach(r => {
        if (nonAcView() && !isNonAcAppliance(r)) return;
        if (!r.issue || !(r.name || r.phone)) { result.invalid++; return; }
        const rowKey = intakeRowKey(r);
        const asRow = { orderId: r.orderId, name: r.name, address: r.address, fix: r.issue, appliance: applianceOf(r) };
        if (knownRows.has(rowKey) || known.isKnown(asRow) || (r.orderId && knownOrderIds.has(normalizeIntakeText(r.orderId)))) { result.repeated++; return; } // already imported before
        knownRows.add(rowKey);
        known.add(asRow);
        newLedger.push({ id: 'intake:' + rowKey });

        const key = intakeFolderKey(r);
        let folder = state.customerFolders.find(f => f.key === key);
        if (!folder) {
            folder = { id: createDateBasedId('CF'), key, name: r.name, phone: r.phone, address: r.address, areaCode: r.areaCode || '', source: 'excel', createdAt: now.toISOString(), history: [] };
            state.customerFolders.push(folder);
            result.newCustomers++;
        } else {
            // fill in what the first row left empty
            if (!folder.name && r.name) folder.name = r.name;
            if (!folder.phone && r.phone) folder.phone = r.phone;
            if (!folder.address && r.address) folder.address = r.address;
            if (!folder.areaCode && r.areaCode) folder.areaCode = r.areaCode;
        }

        let id = createDateBasedId('TSK');
        while (usedIds.has(id)) id = createDateBasedId('TSK');
        usedIds.add(id);

        newTasks.push({
            id,
            title: r.issue,
            description: `Customer ${r.name || 'N/A'} — Address: ${r.address || 'N/A'}.${r.notes ? ' Call center notes: ' + r.notes : ''}`,
            assignedTo: '',
            createdBy: 'Customer Sheet',
            createdDate: getLocalDateString(now),
            createdAt: now.toISOString(),
            unassignedSince: now.toISOString(),
            dueDate: '',
            priority: 'Normal',
            status: 'Open',
            orderId: '',
            orderType: 'Tech Fix Service',
            appliance: applianceOf(r),
            phase: 'repair',
            source: 'sheet',
            folderId: folder.id,
            customerName: r.name,
            phone: r.phone,
            address: r.address,
            areaCode: r.areaCode || '',
            fix: r.issue,
            notes: r.notes,
            importedOrderId: r.orderId || '', buildingNumber: r.building || '',
            rawAddress: r.rawAddress || '', productType: r.productType || '',
            officeNotes: r.officeNotes || '', callCenterNotes: r.notes || '',
            sheetDate: r.date || '', servicesType: r.servicesType || '',
            hasIssue: r.hasIssue || '', sapNumber: r.sapNumber || '',
            reportingEntity: r.reportingEntity || '', importedTechnicianAssigned: r.assigned || ''
        });
        folder.history = folder.history || [];
        folder.history.push({ id: `${createDateBasedId('H')}-${result.added}`, type: 'issue', at: now.toISOString(), issue: r.issue, notes: r.notes, address: r.address, areaCode: r.areaCode || '', rowKey, taskId: id, file: fileName });
        result.added++;
    });

    if (result.added) {
        state.allTasks = newTasks.concat(state.allTasks);
        saveState();
        saveImportLedger(ledger.concat(newLedger));
    }
    return result;
}

function downloadCustomerSheetTemplate() {
    if (!canImportCustomers()) return;
    makeSystemOrdersWorkbook([], 'customer-sheet-template-ar.xlsx');
}
window.downloadCustomerSheetTemplate = downloadCustomerSheetTemplate;
window.handleCustomerSheet = handleCustomerSheet;

// ---- Customer folders ----
const expandedCustomerFolders = new Set();

function toggleCustomerFolder(id) {
    if (expandedCustomerFolders.has(id)) expandedCustomerFolders.delete(id);
    else expandedCustomerFolders.add(id);
    renderCustomerFolders();
}

// From a task row: jump to that customer's folder
function openCustomerFolder(id) {
    expandedCustomerFolders.add(id);
    const search = document.getElementById('folderSearch');
    if (search) search.value = '';
    navigateTo('customer-log');
    const folderDirectory = document.getElementById('customerIntakeSection');
    if (folderDirectory) folderDirectory.open = true;
    setTimeout(() => {
        const el = document.getElementById('folder-' + id);
        if (el) { el.scrollIntoView({ behavior: calmMotion.matches ? 'instant' : 'smooth', block: 'center' }); el.classList.add('bg-amber-50', 'dark:bg-amber-950/30'); setTimeout(() => el.classList.remove('bg-amber-50', 'dark:bg-amber-950/30'), 2500); }
    }, 200);
}

function deleteCustomerFolder(id) {
    if (nonAcView()) return;
    if (!state.currentUser || !isTopAdmin(state.currentUser.role)) return;
    if (!confirm(L('Delete this customer folder, its history and its tasks?', 'حذف ملف العميل وسجله ومهامه؟'))) return;
    state.customerFolders = loadCustomerFolders().filter(f => f.id !== id);
    state.allTasks = (JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks).filter(t => t.folderId !== id);
    expandedCustomerFolders.delete(id);
    saveState();
    renderCustomerFolders();
}

// A registered customer account with the same phone is this folder's profile
function findProfileForFolder(folder) {
    const digits = intakePhoneDigits(folder.phone);
    if (digits.length < 7) return null;
    return state.users.find(u => u.role === 'customer' && [u.whatsapp, u.contactPhone].some(p => intakePhoneDigits(p) === digits)) || null;
}

// The history log: what was imported, plus everything that happened to the folder's tasks and orders
function buildFolderEvents(folder, tasks, profile) {
    const events = [];
    const person = username => {
        const u = state.users.find(x => x.username === username);
        return u ? (u.name || u.username) : '@' + username;
    };
    (folder.history || []).forEach(h => {
        if (nonAcView() && !tasks.some(t => t.id === h.taskId)) return;
        events.push({
            icon: 'fa-circle-exclamation', tone: 'bg-amber-100 text-amber-600 dark:bg-amber-950 dark:text-amber-400',
            label: `${L('Issue', 'العطل')}: ${cleanArabicText(h.issue)}`,
            detail: h.notes ? `${L('Call center notes', 'ملاحظات الكول سنتر')}: ${h.notes}` : '',
            sub: [h.address, h.areaCode ? `${L('Area code', 'كود المنطقة')} ${h.areaCode}` : '', h.file].filter(Boolean).join(' · '),
            when: h.at
        });
    });
    const roleName = r => isTopAdmin(r) ? L('Admin', 'الأدمن') : r === 'hr' ? L('Customer Services', 'خدمة العملاء') : '';
    const byLine = meta => meta ? `${L('by', 'بواسطة')} ${meta.name || meta.username || ''}${roleName(meta.role) ? ' (' + roleName(meta.role) + ')' : ''}` : '';
    // Task title only shown when the folder has several tasks (otherwise it repeats the issue above)
    tasks.forEach(t => {
        const sub = tasks.length > 1 ? t.title : '';
        if (t.parentTaskId) events.push({ icon: 'fa-arrow-right', label: `${L('Next step', 'المرحلة التالية')}: ${getPhaseLabel(getTaskPhase(t))}`, sub, when: t.createdAt });
        if (t.assignedTo && t.assignedAt) events.push({ icon: 'fa-user-gear', label: `${L('Assigned to', 'تم التكليف إلى')} ${person(t.assignedTo)}`, detail: byLine(t.assignedBy), sub, when: t.assignedAt });
        if (t.assistantTo) events.push({ icon: 'fa-user-group', label: `${L('Assistant', 'المساعد')}: ${person(t.assistantTo)}`, detail: byLine(t.assistantBy), sub, when: (t.assistantBy && t.assistantBy.at) || t.assignedAt });
        if (t.acceptedAt) events.push({ icon: 'fa-hand', label: L('Technician accepted', 'قبل الفني المهمة'), sub, when: t.acceptedAt });
        if (t.delay && t.delay.at) events.push({ icon: 'fa-calendar-xmark', label: `${L('Delayed until', 'مؤجل حتى')} ${t.delay.until}`, detail: t.delay.reason, sub, when: t.delay.at });
        const doneAt = t.completedAt || t.completedDate;
        if (t.status === 'Done' && doneAt) {
            events.push({ icon: 'fa-circle-check', label: L('Job done', 'تم الإنجاز'), sub, when: doneAt });
            if (Number(t.amountReceived) > 0) events.push({ icon: 'fa-money-bill-wave', label: `${L('Collected on site', 'تم التحصيل')}: ${Number(t.amountReceived).toLocaleString()} EGP`, sub, when: doneAt });
        }
    });
    if (profile) {
        state.orders.filter(o => String(o.username).toLowerCase() === profile.username.toLowerCase()).forEach(o => {
            events.push({ icon: 'fa-cart-shopping', label: `${L('Order placed', 'تم إنشاء الطلب')}: ${o.itemTitle}`, sub: o.id, when: o.createdAt || o.date });
        });
    }
    return events.sort((a, b) => new Date(b.when || 0) - new Date(a.when || 0));
}

// ================= INSURANCE WIDGET (monthly payment tracking inside each customer folder) =================
// Stored on the folder:  folder.insurance = { startMonth:'YYYY-MM', amount:100, updatedAt, payments:{ 'YYYY-MM': {...} } }
//  - every payment lives under the month it COVERS (the "paid on" date is stored separately)
//  - coverage runs INSURANCE_TERM_MONTHS months from the start month (the plan is 2 years)
//  - a month before today that is not paid = "missed"; the current month unpaid = "due"
//  - unpaid is stored as { paid:false, updatedAt } (not deleted) so cloud merging keeps the newest change
const INSURANCE_FEE = 100;
const INSURANCE_TERM_MONTHS = 24;
const INSURANCE_METHODS = ['InstaPay', 'Vodafone Cash', 'Cash'];
const insuranceUi = {};          // folderId -> { year, sel, missedOnly }

function insUi(folderId) {
    if (!insuranceUi[folderId]) insuranceUi[folderId] = { year: new Date().getFullYear(), sel: null, missedOnly: false };
    return insuranceUi[folderId];
}
const insMonthKey = (date = new Date()) => getLocalDateString(date).slice(0, 7);
const insIdx = key => { const [y, m] = key.split('-').map(Number); return y * 12 + (m - 1); };
const insKey = idx => `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
function insLabel(key, month = 'long') {
    const [y, m] = key.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString(state.currentLang === 'ar' ? 'ar-EG' : 'en-GB', { month, year: 'numeric' });
}
function insMonthName(m) { // m = 0..11
    return new Date(2000, m, 1).toLocaleDateString(state.currentLang === 'ar' ? 'ar-EG' : 'en-GB', { month: 'short' });
}

// Everything the widget and the folder header need, or null when the customer has no plan.
function insuranceInfo(folder) {
    const ins = folder && folder.insurance;
    if (!ins || !/^\d{4}-\d{2}$/.test(ins.startMonth || '')) return null;
    const payments = ins.payments || {};
    const isPaid = k => !!(payments[k] && payments[k].paid);
    const start = insIdx(ins.startMonth);
    const end = start + INSURANCE_TERM_MONTHS - 1;
    const nowIdx = insIdx(insMonthKey());
    const fee = Number(ins.amount) || INSURANCE_FEE;
    const paidIdx = Object.keys(payments).filter(k => /^\d{4}-\d{2}$/.test(k) && isPaid(k)).map(insIdx).filter(i => i >= start && i <= end);
    const lastShown = Math.min(end, Math.max(nowIdx, ...paidIdx));
    const months = [];
    for (let i = start; i <= lastShown; i++) {
        const key = insKey(i);
        months.push({ key, idx: i, paid: isPaid(key), p: payments[key] || null, isNow: i === nowIdx });
    }
    const missed = months.filter(m => !m.paid && m.idx < nowIdx);
    const currentKey = insMonthKey();
    const currentCovered = nowIdx >= start && nowIdx <= end;
    const currentPaid = isPaid(currentKey);
    return {
        ins, payments, start, end, nowIdx, fee, months, missed, currentKey, currentCovered, currentPaid,
        notStarted: nowIdx < start, expired: nowIdx > end,
        paidCount: months.filter(m => m.paid).length,
        outstanding: (missed.length + (currentCovered && !currentPaid ? 1 : 0)) * fee
    };
}

function insNeedsPayment(folder) {
    const i = insuranceInfo(folder);
    return !!i && (i.missed.length > 0 || (i.currentCovered && !i.currentPaid));
}

// State of one calendar cell: paid | missed | due | future | out
function insCellState(info, key) {
    const idx = insIdx(key);
    if (idx < info.start || idx > info.end) return 'out';
    if (info.payments[key] && info.payments[key].paid) return 'paid';
    if (idx > info.nowIdx) return 'future';
    return idx === info.nowIdx ? 'due' : 'missed';
}

// Small chip for the folder header, so unpaid customers are visible without opening the folder.
function insuranceChipHtml(folder) {
    const info = insuranceInfo(folder);
    if (!info || info.notStarted) return '';
    let cls, icon, text;
    if (info.missed.length) {
        cls = 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400'; icon = 'fa-triangle-exclamation';
        text = `${L('Insurance', 'التأمين')}: ${info.missed.length} ${L('missed', 'متأخر')}`;
    } else if (info.currentCovered && !info.currentPaid) {
        cls = 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400'; icon = 'fa-clock';
        text = `${L('Insurance', 'التأمين')}: ${L('unpaid', 'غير مدفوع')}`;
    } else if (info.currentCovered) {
        cls = 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400'; icon = 'fa-shield-heart';
        text = `${L('Insurance', 'التأمين')}: ${L('paid', 'مدفوع')}`;
    } else {
        cls = 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300'; icon = 'fa-shield-halved';
        text = `${L('Insurance', 'التأمين')}: ${L('ended', 'انتهى')}`;
    }
    return `<span class="text-[11px] font-bold px-2.5 py-1 rounded-full ${cls}"><i class="fa-solid ${icon} me-1"></i>${text}</span>`;
}

// ---- Actions ----
// Always works on the latest saved folders (another device may have just changed them).
function insMutate(folderId, fn) {
    if (nonAcView()) return;
    if (!canImportCustomers()) return false;
    state.customerFolders = loadCustomerFolders();
    const f = state.customerFolders.find(x => x.id === folderId);
    if (!f || fn(f) === false) return false;
    if (f.insurance) f.insurance.updatedAt = new Date().toISOString();
    try { saveState(); } catch (e) { showToast(L('Could not save. Browser storage may be full.', 'تعذر الحفظ. قد تكون مساحة المتصفح ممتلئة.'), 'error'); return false; }
    return true;
}
function insSelectMonth(folderId, key) {
    const ui = insUi(folderId);
    ui.sel = key;
    if (key) ui.year = Number(key.slice(0, 4));
    insRerender();
}
function insShiftYear(folderId, delta) {
    const ui = insUi(folderId);
    ui.year = Math.min(2100, Math.max(2000, ui.year + delta));
    insPage.animate = true;
    insRerender();
}
function insToggleMissed(folderId) {
    const ui = insUi(folderId);
    ui.missedOnly = !ui.missedOnly;
    insRerender();
}
function insStartPlan(folderId) {
    const input = document.getElementById('ins-start-' + folderId);
    const month = input ? input.value : '';
    if (!/^\d{4}-\d{2}$/.test(month)) { showToast(L('Choose a start month.', 'اختر شهر البداية.'), 'error'); return; }
    let blocked = false;
    const ok = insMutate(folderId, f => {
        const old = f.insurance || {};
        const early = Object.keys(old.payments || {}).some(k => old.payments[k].paid && insIdx(k) < insIdx(month));
        if (early) { blocked = true; return false; }
        f.insurance = { startMonth: month, amount: old.amount || INSURANCE_FEE, payments: old.payments || {} };
    });
    if (blocked) { showToast(L('There are payments recorded before that month. Mark them unpaid first, or pick an earlier month.', 'توجد مدفوعات مسجلة قبل هذا الشهر. سجلها كغير مدفوعة أولاً أو اختر شهراً أبكر.'), 'error', 6000); return; }
    if (ok) { insUi(folderId).year = Number(month.slice(0, 4)); showToast(L('Insurance plan saved.', 'تم حفظ خطة التأمين.'), 'success'); insRerender(); }
}
function insSavePayment(folderId, paid) {
    const ui = insUi(folderId);
    const key = ui.sel;
    if (!key) return;
    const date = (document.getElementById('ins-date-' + folderId) || {}).value || '';
    const method = (document.getElementById('ins-method-' + folderId) || {}).value || INSURANCE_METHODS[0];
    const ref = ((document.getElementById('ins-ref-' + folderId) || {}).value || '').trim();
    if (paid && !/^\d{4}-\d{2}-\d{2}$/.test(date)) { showToast(L('Choose the date the payment was made.', 'اختر تاريخ السداد.'), 'error'); return; }
    const nowIso = new Date().toISOString();
    const by = state.currentUser ? state.currentUser.username : '';
    const ok = insMutate(folderId, f => {
        const info = insuranceInfo(f);
        if (!info) return false;
        const idx = insIdx(key);
        if (idx < info.start || idx > info.end) return false;
        f.insurance.payments = f.insurance.payments || {};
        f.insurance.payments[key] = paid
            ? { paid: true, amount: info.fee, paidAt: date, method, ref, by, updatedAt: nowIso }
            : { paid: false, by, updatedAt: nowIso };
    });
    if (ok) {
        ui.sel = null;
        if (paid) ui.stamp = key;
        showToast(paid ? L(`${insLabel(key)} marked as paid.`, `تم تسجيل ${insLabel(key)} كمدفوع.`) : L(`${insLabel(key)} marked as unpaid.`, `تم تسجيل ${insLabel(key)} كغير مدفوع.`), 'success');
        insRerender();
    }
}
function insRemovePlan(folderId) {
    if (!confirm(L('Remove this customer\'s insurance plan and its payment history?', 'إزالة خطة التأمين لهذا العميل وسجل مدفوعاتها؟'))) return;
    const nowIso = new Date().toISOString();
    const ok = insMutate(folderId, f => {
        // keep "unpaid" markers instead of deleting, so another device cannot bring the old payments back
        const payments = {};
        Object.keys((f.insurance && f.insurance.payments) || {}).forEach(k => { payments[k] = { paid: false, updatedAt: nowIso }; });
        f.insurance = { startMonth: '', amount: INSURANCE_FEE, payments };
    });
    if (ok) { insUi(folderId).sel = null; insRerender(); }
}


// ---- The Insurance page (top-bar widget) ----
const insPage = { q: '', filter: 'all', selId: null, lang: null, kpiSig: '', animate: true };
const insLocale = () => (state.currentLang === 'ar' ? 'ar-EG' : 'en-GB');
const insMoney = n => `${Number(n).toLocaleString()} EGP`;
const INS_INPUT = 'bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2.5 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500';

function insStatusOf(f) {
    const i = insuranceInfo(f);
    if (!i) return 'none';
    if (i.missed.length) return 'missed';
    if (i.currentCovered) return i.currentPaid ? 'paid' : 'unpaid';
    return 'idle';
}
function insStatusPill(f) {
    const i = insuranceInfo(f);
    const s = insStatusOf(f);
    const map = {
        missed: ['ins-pill-red', 'fa-triangle-exclamation', `${i ? i.missed.length : 0} ${L('missed', 'متأخر')}`],
        unpaid: ['ins-pill-amber', 'fa-clock', L('Unpaid', 'غير مدفوع')],
        paid: ['ins-pill-green', 'fa-circle-check', L('Paid', 'مدفوع')],
        idle: ['ins-pill-slate', 'fa-shield-halved', L('Not active', 'غير نشط')],
        none: ['ins-pill-slate', 'fa-minus', L('No plan', 'بدون خطة')]
    }[s];
    return `<span class="ins-pill ${map[0]}"><i class="fa-solid ${map[1]}"></i>${map[2]}</span>`;
}
function insShortDate(v) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString(insLocale(), { day: 'numeric', month: 'short' }) : '';
}
function insFolders() {
    if (nonAcView()) return [];
    state.customerFolders = loadCustomerFolders();
    return state.customerFolders.filter(folderVisibleToViewer);
}
function insCountUp(root, animate) {
    const calm = !animate || (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
    root.querySelectorAll('[data-count]').forEach(el => {
        const to = Number(el.dataset.count) || 0, suf = el.dataset.suffix || '';
        if (calm) { el.textContent = to.toLocaleString() + suf; return; }
        const t0 = performance.now();
        const step = t => {
            const p = Math.min(1, (t - t0) / 900);
            el.textContent = Math.round(to * (1 - Math.pow(1 - p, 3))).toLocaleString() + suf;
            if (p < 1) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    });
}

function renderInsurancePage() {
    const body = document.getElementById('insurancePageBody');
    if (!body) return;
    if (!canImportCustomers()) { body.innerHTML = ''; return; }
    if (insPage.lang !== state.currentLang || !document.getElementById('insShell')) {
        // The shell (search box etc.) is built once, so typing is never interrupted by re-renders.
        insPage.lang = state.currentLang;
        const today = new Date().toLocaleDateString(insLocale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
        body.innerHTML = `
        <div id="insShell" class="space-y-6">
            <div class="ins-hero">
                <span class="ins-orb ins-orb-1"></span><span class="ins-orb ins-orb-2"></span>
                <div class="relative flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div class="flex items-center gap-4 min-w-0">
                        <span class="ins-shield"><i class="fa-solid fa-shield-heart"></i></span>
                        <div class="min-w-0">
                            <h1 class="text-2xl sm:text-3xl font-extrabold text-white">${L('Insurance Tracker', 'متابعة التأمين')}</h1>
                            <p class="text-xs sm:text-sm text-sky-100/90 mt-1">${L('Monthly payments for every customer, at a glance.', 'المدفوعات الشهرية لكل عميل في لمحة.')}</p>
                        </div>
                    </div>
                    <span class="self-start sm:self-center text-[11px] font-bold bg-white/15 border border-white/25 text-white px-3.5 py-2 rounded-xl whitespace-nowrap"><i class="fa-regular fa-calendar me-1.5"></i>${escapeHtml(today)}</span>
                </div>
                <div id="insKpis" class="relative mt-6 grid grid-cols-2 lg:grid-cols-5 gap-3"></div>
            </div>
            <div class="grid grid-cols-1 lg:grid-cols-[360px_minmax(0,1fr)] gap-6 items-start">
                <aside class="ins-card p-4 space-y-3 lg:sticky lg:top-24">
                    <div class="relative">
                        <i class="fa-solid fa-magnifying-glass absolute start-3.5 top-1/2 -translate-y-1/2 text-slate-400 text-xs"></i>
                        <input id="insSearch" type="search" value="${escapeHtml(insPage.q)}" oninput="insSearchInput(this.value)" placeholder="${L('Search customer, phone or address...', 'ابحث بالاسم أو الهاتف أو العنوان...')}"
                            class="w-full ${INS_INPUT} ps-9">
                    </div>
                    <div id="insChips" class="flex flex-wrap gap-1.5"></div>
                    <div id="insList" class="max-h-[620px] overflow-y-auto custom-scrollbar -mx-1 px-1 space-y-1.5"></div>
                </aside>
                <section id="insDetail" class="min-w-0"></section>
            </div>
        </div>`;
    }
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    state.users = JSON.parse(localStorage.getItem('ca_users')) || state.users;
    syncCustomerLogSources();
    insRenderAll();
}

function insRenderAll() {
    if (!document.getElementById('insShell')) return;
    const folders = insFolders();
    insRenderKpis(folders);
    insRenderList(folders);
    insRenderDetail(folders);
}
function insRerender() { insRenderAll(); }
function insSearchInput(v) { insPage.q = v; insRenderList(insFolders()); }
function insSetFilter(k) { insPage.filter = k; insRenderList(insFolders()); }

function insRenderKpis(folders) {
    const box = document.getElementById('insKpis');
    if (!box) return;
    let enrolled = 0, paid = 0, unpaid = 0, missedC = 0, owed = 0;
    folders.forEach(f => {
        const i = insuranceInfo(f);
        if (!i) return;
        enrolled++;
        if (i.currentCovered) { if (i.currentPaid) paid++; else unpaid++; }
        if (i.missed.length) missedC++;
        owed += i.outstanding;
    });
    const sig = [enrolled, paid, unpaid, missedC, owed].join('|');
    const animate = sig !== insPage.kpiSig;
    insPage.kpiSig = sig;
    const card = (icon, label, n, tone, suffix) => `
        <div class="ins-kpi">
            <span class="ins-kpi-icon ${tone}"><i class="fa-solid ${icon}"></i></span>
            <b class="ins-kpi-num" data-count="${n}" data-suffix="${suffix || ''}">${Number(n).toLocaleString()}${suffix || ''}</b>
            <span class="ins-kpi-label">${label}</span>
        </div>`;
    box.innerHTML =
        card('fa-users', L('Enrolled', 'مشتركون'), enrolled, 'text-sky-200') +
        card('fa-circle-check', L('Paid this month', 'دفعوا هذا الشهر'), paid, 'text-emerald-300') +
        card('fa-clock', L('Unpaid this month', 'لم يدفعوا هذا الشهر'), unpaid, 'text-amber-300') +
        card('fa-triangle-exclamation', L('Missed payments', 'متأخرون'), missedC, 'text-red-300') +
        card('fa-coins', L('Outstanding', 'المستحق'), owed, 'text-yellow-200', ' EGP');
    insCountUp(box, animate);
}

function insRenderList(folders) {
    const list = document.getElementById('insList');
    const chips = document.getElementById('insChips');
    if (!list || !chips) return;
    const preds = {
        all: () => true,
        paid: i => i && i.currentCovered && i.currentPaid,
        unpaid: i => i && i.currentCovered && !i.currentPaid,
        missed: i => i && i.missed.length > 0,
        none: i => !i
    };
    const rows = folders.map(f => ({ f, i: insuranceInfo(f) }));
    const labels = { all: L('All', 'الكل'), paid: L('Paid', 'مدفوع'), unpaid: L('Unpaid', 'غير مدفوع'), missed: L('Missed', 'متأخر'), none: L('No plan', 'بدون خطة') };
    chips.innerHTML = Object.keys(labels).map(k => {
        const n = rows.filter(r => preds[k](r.i)).length;
        return `<button type="button" onclick="insSetFilter('${k}')" class="ins-chip ${insPage.filter === k ? 'active' : ''}">${labels[k]}<span>${n}</span></button>`;
    }).join('');

    const q = normalizeIntakeText(insPage.q);
    const qd = toAsciiDigits(insPage.q).replace(/\D/g, '');
    const rank = { missed: 0, unpaid: 1, paid: 2, idle: 3, none: 4 };
    const shown = rows
        .filter(r => preds[insPage.filter](r.i))
        .filter(r => {
            if (!q) return true;
            if (normalizeIntakeText([r.f.name, r.f.address].join(' ')).includes(q)) return true;
            return qd.length >= 3 && toAsciiDigits(r.f.phone).replace(/\D/g, '').includes(qd);
        })
        .sort((a, b) => (rank[insStatusOf(a.f)] - rank[insStatusOf(b.f)]) || ((b.i ? b.i.missed.length : 0) - (a.i ? a.i.missed.length : 0)) || String(a.f.name || '').localeCompare(String(b.f.name || '')));

    if (!insPage.selId || !folders.some(f => f.id === insPage.selId)) {
        const first = shown.find(r => r.i) || shown[0];
        insPage.selId = first ? first.f.id : null;
    }
    const top = list.scrollTop;
    const LIMIT = 80;
    list.innerHTML = shown.length ? shown.slice(0, LIMIT).map((r, n) => {
        const dots = r.i ? Array.from({ length: 6 }, (_, k) => {
            const st = insCellState(r.i, insKey(r.i.nowIdx - 5 + k));
            return `<span class="ins-dot ins-d-${st}"></span>`;
        }).join('') : '';
        return `
        <button type="button" onclick="insSelectCustomer('${r.f.id}')" style="--i:${Math.min(n, 12)}" class="ins-row ${insPage.selId === r.f.id ? 'active' : ''}">
            <span class="ins-avatar ins-av-${insStatusOf(r.f)}">${escapeHtml((String(r.f.name || r.f.phone || '?').trim()[0] || '?').toUpperCase())}</span>
            <span class="min-w-0 flex-1 text-start">
                <b dir="auto" class="block text-xs truncate text-slate-800 dark:text-slate-100">${escapeHtml(r.f.name || r.f.phone || '—')}</b>
                <span dir="ltr" class="block text-[10px] text-slate-400 font-mono truncate">${escapeHtml(r.f.phone || '')}</span>
            </span>
            <span class="flex flex-col items-end gap-1.5 shrink-0">${insStatusPill(r.f)}<span class="flex gap-1" dir="ltr">${dots}</span></span>
        </button>`;
    }).join('') + (shown.length > LIMIT ? `<p class="text-center text-[11px] text-slate-400 py-2">${L(`Showing ${LIMIT} of ${shown.length}. Use search to narrow down.`, `عرض ${LIMIT} من ${shown.length}. استخدم البحث للتضييق.`)}</p>` : '')
        : `<p class="text-center text-xs text-slate-400 font-bold py-8">${L('No customers match.', 'لا يوجد عملاء مطابقون.')}</p>`;
    list.scrollTop = top;
}

function insSelectCustomer(id) {
    insPage.selId = id;
    insPage.animate = true;
    insRenderAll();
    if (window.innerWidth < 1024) {
        const d = document.getElementById('insDetail');
        if (d) d.scrollIntoView({ behavior: calmMotion.matches ? 'instant' : 'smooth', block: 'start' });
    }
}
// From a customer folder in the Customer Log
function insOpenCustomer(id) {
    insPage.selId = id;
    insPage.animate = true;
    insPage.filter = 'all';
    insPage.q = '';
    navigateTo('insurance');
}
function buildInsuranceLinkHtml(folder) {
    return `
    <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-3">
        <span class="flex items-center gap-2 text-xs font-bold"><i class="fa-solid fa-shield-heart text-sky-500"></i>${L('Insurance', 'التأمين')}
            ${insuranceChipHtml(folder) || `<span class="text-[11px] font-bold text-slate-400">${L('No plan yet', 'لا توجد خطة بعد')}</span>`}</span>
        <button type="button" onclick="insOpenCustomer('${folder.id}')" class="inline-flex items-center gap-1.5 bg-sky-500 hover:bg-sky-600 text-white font-bold px-3.5 py-2 rounded-xl text-xs transition">
            <i class="fa-regular fa-calendar-days"></i>${L('Open insurance calendar', 'فتح تقويم التأمين')}
        </button>
    </div>`;
}

function insRenderDetail(folders) {
    const box = document.getElementById('insDetail');
    if (!box) return;
    const ae = document.activeElement;
    if (ae && box.contains(ae) && /^(INPUT|SELECT|TEXTAREA)$/.test(ae.tagName) && ae.type !== 'checkbox') return; // never wipe what is being typed
    const f = folders.find(x => x.id === insPage.selId);
    if (!f) {
        box.innerHTML = `<div class="ins-card p-12 text-center space-y-3"><span class="ins-shield mx-auto !bg-sky-100 !text-sky-500 dark:!bg-sky-950"><i class="fa-solid fa-shield-heart"></i></span><p class="text-sm font-bold text-slate-500">${L('Pick a customer to see their insurance calendar.', 'اختر عميلاً لعرض تقويم التأمين الخاص به.')}</p></div>`;
        return;
    }
    const html = insDetailHtml(f);
    insPage.animate = false;
    box.innerHTML = html;
    insCountUp(box, true);
}

function insDetailHtml(f) {
    const id = f.id;
    const info = insuranceInfo(f);
    const ui = insUi(id);
    const anim = insPage.animate;
    const header = `
        <div class="ins-card p-5 flex flex-wrap items-center gap-4">
            <span class="ins-avatar ins-av-${insStatusOf(f)} !w-14 !h-14 !text-xl">${escapeHtml((String(f.name || f.phone || '?').trim()[0] || '?').toUpperCase())}</span>
            <div class="min-w-0 flex-1">
                <h2 dir="auto" class="text-lg font-extrabold truncate">${escapeHtml(f.name || f.phone || '—')}</h2>
                <p class="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap gap-x-4 gap-y-0.5 mt-0.5">
                    ${f.phone ? `<span dir="ltr" class="font-mono"><i class="fa-solid fa-phone me-1 text-[10px]"></i>${escapeHtml(f.phone)}</span>` : ''}
                    ${f.address ? `<span dir="auto" class="truncate"><i class="fa-solid fa-location-dot me-1 text-[10px]"></i>${escapeHtml(f.address)}</span>` : ''}
                    ${f.areaCode ? `<span dir="ltr" class="font-mono"><i class="fa-solid fa-hashtag me-1 text-[10px]"></i>${escapeHtml(f.areaCode)}</span>` : ''}
                </p>
            </div>
            ${info ? `<span class="ins-pill ins-pill-slate !text-[11px]"><i class="fa-regular fa-calendar"></i>${escapeHtml(insLabel(info.ins.startMonth, 'short'))} → ${escapeHtml(insLabel(insKey(info.end), 'short'))}</span>` : ''}
        </div>`;

    if (!info) {
        return `<div class="space-y-5">${header}
        <div class="ins-card p-8 text-center space-y-4">
            <span class="ins-shield mx-auto !bg-sky-100 !text-sky-500 dark:!bg-sky-950"><i class="fa-solid fa-shield-heart"></i></span>
            <div>
                <h3 class="font-extrabold text-base">${L('No insurance plan yet', 'لا توجد خطة تأمين بعد')}</h3>
                <p class="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-md mx-auto">${L(
                    `Pick the month the plan started (${INSURANCE_FEE} EGP / month for ${INSURANCE_TERM_MONTHS} months). Months since then show as missed until you mark them paid.`,
                    `اختر الشهر الذي بدأت فيه الخطة (${INSURANCE_FEE} جنيه شهرياً لمدة ${INSURANCE_TERM_MONTHS} شهراً). الأشهر منذ ذلك التاريخ تظهر كمتأخرة حتى تسجل سدادها.`)}</p>
            </div>
            <div class="flex flex-wrap items-end justify-center gap-3">
                <label class="text-[11px] font-bold text-slate-500 text-start">${L('Start month', 'شهر البداية')}
                    <input type="month" id="ins-start-${id}" value="${insMonthKey()}" class="block mt-1 ${INS_INPUT}"></label>
                <button type="button" onclick="insStartPlan('${id}')" class="inline-flex items-center gap-2 bg-sky-500 hover:bg-sky-600 text-white font-bold px-5 py-2.5 rounded-xl text-xs transition shadow-lg shadow-sky-500/30"><i class="fa-solid fa-play"></i>${L('Start tracking', 'ابدأ التتبع')}</button>
            </div>
        </div></div>`;
    }

    // keep the calendar on a year that is inside the plan the first time it is opened
    if (!ui.yearInit) {
        ui.yearInit = true;
        ui.year = Math.min(Math.max(new Date().getFullYear(), Number(info.ins.startMonth.slice(0, 4))), Number(insKey(info.end).slice(0, 4)));
    }

    // ---- Progress ring + current-month label ----
    const dueMonths = info.months.filter(m => m.idx <= info.nowIdx);
    const paidDue = dueMonths.filter(m => m.paid).length;
    const pct = dueMonths.length ? Math.round((paidDue / dueMonths.length) * 100) : 0;
    const C = 2 * Math.PI * 52;
    const to = C * (1 - pct / 100);
    const tone = info.missed.length ? 'red' : (info.currentCovered && !info.currentPaid ? 'amber' : 'green');
    const curLabel = insLabel(info.currentKey);
    const curP = info.payments[info.currentKey];
    let banner;
    if (info.notStarted) banner = { t: 'slate', icon: 'fa-hourglass-start', title: `${L('Plan starts in', 'تبدأ الخطة في')} ${insLabel(info.ins.startMonth)}`, sub: L('Nothing is due yet.', 'لا يوجد مستحق بعد.') };
    else if (info.expired) banner = { t: 'slate', icon: 'fa-shield-halved', title: `${L('Plan ended', 'انتهت الخطة')} · ${insLabel(insKey(info.end))}`, sub: info.missed.length ? L(`${info.missed.length} month(s) were never paid.`, `${info.missed.length} شهر لم يتم سداده.`) : L('All months were paid.', 'تم سداد كل الأشهر.') };
    else if (info.currentPaid) banner = { t: 'green', icon: 'fa-circle-check', title: `${L('Paid for', 'تم السداد عن شهر')} ${curLabel}`, sub: [curP && insShortDate(curP.paidAt) ? `${L('Paid on', 'بتاريخ')} ${insShortDate(curP.paidAt)}` : '', curP && curP.method].filter(Boolean).join(' · ') };
    else banner = { t: info.missed.length ? 'red' : 'amber', icon: 'fa-circle-exclamation', title: `${L('Not paid for', 'لم يتم السداد عن شهر')} ${curLabel}`, sub: `${insMoney(info.fee)} ${L('due', 'مستحق')}${info.missed.length ? ' · ' + L(`${info.missed.length} earlier month(s) missed`, `${info.missed.length} شهر سابق متأخر`) : ''}` };

    const ring = `
        <div class="ins-ring-wrap">
            <svg viewBox="0 0 120 120" class="ins-ring">
                <circle cx="60" cy="60" r="52" class="ins-ring-bg"/>
                <circle cx="60" cy="60" r="52" class="ins-ring-fg ins-ring-${tone} ${anim ? 'ins-ring-anim' : ''}" style="--full:${C.toFixed(1)};--to:${to.toFixed(1)};stroke-dasharray:${C.toFixed(1)};stroke-dashoffset:${to.toFixed(1)}"/>
            </svg>
            <span class="ins-ring-text"><b data-count="${pct}" data-suffix="%">${pct}%</b><small>${L('on time', 'التزام')}</small></span>
        </div>`;

    const statBox = (label, val, cls) => `<div class="ins-stat ${cls}"><b>${val}</b><span>${label}</span></div>`;
    const summary = `
        <div class="ins-card p-5 flex flex-col md:flex-row items-center gap-6">
            ${ring}
            <div class="flex-1 min-w-0 w-full space-y-4">
                <div class="ins-banner ins-banner-${banner.t}">
                    <span class="ins-banner-icon"><i class="fa-solid ${banner.icon}"></i></span>
                    <div class="min-w-0 flex-1">
                        <p class="font-extrabold text-sm sm:text-base leading-tight">${escapeHtml(banner.title)}</p>
                        ${banner.sub ? `<p class="text-[11px] opacity-80 mt-0.5">${escapeHtml(banner.sub)}</p>` : ''}
                    </div>
                    ${info.currentCovered && !info.currentPaid ? `<button type="button" onclick="insSelectMonth('${id}','${info.currentKey}')" class="shrink-0 bg-white/90 hover:bg-white text-slate-800 font-extrabold px-3.5 py-2 rounded-xl text-xs transition shadow"><i class="fa-solid fa-plus me-1"></i>${L('Record', 'تسجيل')}</button>` : ''}
                </div>
                <div class="grid grid-cols-3 gap-3">
                    ${statBox(L('Paid', 'مدفوع'), `${info.paidCount}<small>/${info.months.length}</small>`, 'ins-stat-green')}
                    ${statBox(L('Missed', 'متأخر'), info.missed.length, info.missed.length ? 'ins-stat-red' : 'ins-stat-slate')}
                    ${statBox(L('Outstanding', 'المستحق'), insMoney(info.outstanding), info.outstanding ? 'ins-stat-amber' : 'ins-stat-slate')}
                </div>
            </div>
        </div>`;

    // ---- Calendar: twelve tear-off month pages ----
    const stMeta = {
        paid: ['fa-check', L('Paid', 'مدفوع')], missed: ['fa-xmark', L('Missed', 'متأخر')], due: ['fa-clock', L('Due now', 'مستحق الآن')],
        future: ['fa-ellipsis', L('Upcoming', 'قادم')], out: ['fa-minus', L('Not covered', 'خارج التغطية')]
    };
    const tiles = Array.from({ length: 12 }, (_, m) => {
        const key = `${ui.year}-${String(m + 1).padStart(2, '0')}`;
        const st = insCellState(info, key);
        const p = info.payments[key] && info.payments[key].paid ? info.payments[key] : null;
        const sub = st === 'paid' ? (insShortDate(p && p.paidAt) || insMoney(info.fee)) : st === 'future' ? insMoney(info.fee) : st === 'out' ? '—' : stMeta[st][1];
        const aria = `${insLabel(key)} — ${stMeta[st][1]}`;
        return `<button type="button" ${st === 'out' ? 'disabled' : `onclick="insSelectMonth('${id}','${key}')"`} style="--i:${m}" title="${escapeHtml(aria)}" aria-label="${escapeHtml(aria)}"
            class="ins-tile ins-t-${st} ${ui.sel === key ? 'selected' : ''} ${ui.stamp === key ? 'ins-stamp' : ''}">
            <span class="ins-tile-band">${escapeHtml(insMonthName(m))}${key === info.currentKey ? '<i class="ins-now"></i>' : ''}</span>
            <span class="ins-tile-body"><i class="fa-solid ${stMeta[st][0]} ins-tile-icon"></i><small dir="auto">${escapeHtml(sub)}</small></span>
        </button>`;
    }).join('');

    const segs = Array.from({ length: INSURANCE_TERM_MONTHS }, (_, k) => {
        const key = insKey(info.start + k);
        const st = insCellState(info, key);
        return `<button type="button" onclick="insSelectMonth('${id}','${key}')" title="${escapeHtml(insLabel(key))} — ${escapeHtml(stMeta[st][1])}" aria-label="${escapeHtml(insLabel(key))} — ${escapeHtml(stMeta[st][1])}" class="ins-seg ins-s-${st} ${ui.sel === key ? 'selected' : ''}" style="--i:${k}"></button>`;
    }).join('');

    const legend = ['paid', 'missed', 'due', 'future'].map(s => `<span class="ins-legend ins-l-${s}"><i></i>${stMeta[s][1]}</span>`).join('');
    const calendar = `
        <div class="ins-card p-5 space-y-5">
            <div class="flex items-center justify-between gap-3">
                <h3 class="font-extrabold text-sm flex items-center gap-2"><i class="fa-regular fa-calendar-days text-sky-500"></i>${L('Payment calendar', 'تقويم المدفوعات')}</h3>
                <div class="flex items-center gap-1.5">
                    <button type="button" onclick="insShiftYear('${id}', -1)" class="ins-nav-btn" aria-label="${L('Previous year', 'السنة السابقة')}"><i class="fa-solid fa-chevron-left rtl:rotate-180"></i></button>
                    <span class="text-base font-extrabold w-14 text-center tabular-nums">${ui.year}</span>
                    <button type="button" onclick="insShiftYear('${id}', 1)" class="ins-nav-btn" aria-label="${L('Next year', 'السنة التالية')}"><i class="fa-solid fa-chevron-right rtl:rotate-180"></i></button>
                    <button type="button" onclick="insGoToday('${id}')" class="ml-1 px-3 h-8 rounded-lg text-[11px] font-bold bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300 hover:bg-sky-200 dark:hover:bg-sky-900 transition">${L('Today', 'اليوم')}</button>
                </div>
            </div>
            <div class="grid grid-cols-3 sm:grid-cols-4 xl:grid-cols-6 gap-3 ${anim ? 'ins-anim' : ''}">${tiles}</div>
            <div class="flex flex-wrap gap-x-4 gap-y-1.5">${legend}</div>
            <div class="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-2">
                <p class="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">${L(`Whole plan · ${INSURANCE_TERM_MONTHS} months`, `الخطة كاملة · ${INSURANCE_TERM_MONTHS} شهراً`)}</p>
                <div class="ins-seg-row ${anim ? 'ins-anim' : ''}" dir="ltr">${segs}</div>
                <div class="flex justify-between text-[10px] text-slate-400 font-bold" dir="ltr"><span>${escapeHtml(insLabel(info.ins.startMonth, 'short'))}</span><span>${escapeHtml(insLabel(insKey(info.end), 'short'))}</span></div>
            </div>
        </div>`;

    // ---- Edit panel for the selected month ----
    let panel = '';
    if (ui.sel && insCellState(info, ui.sel) !== 'out') {
        const st = insCellState(info, ui.sel);
        const p = info.payments[ui.sel] && info.payments[ui.sel].paid ? info.payments[ui.sel] : null;
        panel = `
        <div class="ins-card ins-panel p-5 space-y-4 !border-sky-300 dark:!border-sky-800">
            <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-3 min-w-0">
                    <span class="ins-banner-icon ins-t-${st} !w-10 !h-10"><i class="fa-solid ${stMeta[st][0]}"></i></span>
                    <div class="min-w-0"><p class="font-extrabold text-sm">${escapeHtml(insLabel(ui.sel))}</p><p class="text-[11px] text-slate-500">${stMeta[st][1]} · ${insMoney(info.fee)}</p></div>
                </div>
                <button type="button" onclick="insSelectMonth('${id}', null)" class="ins-nav-btn" aria-label="${L('Close', 'إغلاق')}"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label class="text-[11px] font-bold text-slate-500">${L('Paid on', 'تاريخ السداد')}
                    <input type="date" id="ins-date-${id}" value="${escapeHtml((p && p.paidAt) || getLocalDateString())}" class="block w-full mt-1 ${INS_INPUT}"></label>
                <label class="text-[11px] font-bold text-slate-500">${L('Method', 'طريقة الدفع')}
                    <select id="ins-method-${id}" class="block w-full mt-1 ${INS_INPUT}">${INSURANCE_METHODS.map(m => `<option value="${m}" ${p && p.method === m ? 'selected' : ''}>${m}</option>`).join('')}</select></label>
                <label class="text-[11px] font-bold text-slate-500">${L('Reference / sender phone', 'المرجع / رقم المرسل')}
                    <input type="text" id="ins-ref-${id}" maxlength="60" dir="auto" value="${escapeHtml((p && p.ref) || '')}" class="block w-full mt-1 ${INS_INPUT}"></label>
            </div>
            <div class="flex flex-wrap items-center gap-2">
                <button type="button" onclick="insSavePayment('${id}', true)" class="inline-flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-5 py-2.5 rounded-xl text-xs transition shadow-lg shadow-emerald-600/25"><i class="fa-solid fa-check"></i>${p ? L('Update payment', 'تحديث السداد') : L('Mark as paid', 'تسجيل كمدفوع')}</button>
                ${p ? `<button type="button" onclick="insSavePayment('${id}', false)" class="inline-flex items-center gap-2 border border-red-300 dark:border-red-900 text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 font-bold px-5 py-2.5 rounded-xl text-xs transition"><i class="fa-solid fa-rotate-left"></i>${L('Mark as unpaid', 'تسجيل كغير مدفوع')}</button>` : ''}
                ${p && p.by ? `<span class="text-[10px] text-slate-400">${p.via === 'customer' ? L('Paid online by', 'دفع أونلاين بواسطة') : L('Recorded by', 'سجّله')} @${escapeHtml(p.by)}</span>` : ''}
            </div>
        </div>`;
    }

    // ---- History timeline ----
    const rows = info.months.slice().reverse().filter(m => !ui.missedOnly || (!m.paid && m.idx < info.nowIdx));
    const history = rows.length ? rows.map((m, n) => {
        const st = insCellState(info, m.key);
        const p = m.paid ? m.p : null;
        const detail = p ? [insShortDate(p.paidAt), p.method, p.ref, insMoney(p.amount || info.fee), p.via === 'customer' ? L('Paid online', 'دفع أونلاين') : ''].filter(Boolean).join(' · ') : '';
        return `
        <li class="ins-tl-item" style="--i:${Math.min(n, 10)}">
            <span class="ins-tl-dot ins-t-${st}"><i class="fa-solid ${stMeta[st][0]}"></i></span>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 flex-1 min-w-0 ${st === 'missed' ? 'ins-tl-missed' : ''}">
                <b class="text-xs w-32">${escapeHtml(insLabel(m.key))}</b>
                <span class="ins-pill ins-pill-${st === 'paid' ? 'green' : st === 'missed' ? 'red' : st === 'due' ? 'amber' : 'slate'}">${stMeta[st][1]}</span>
                <span dir="auto" class="text-[11px] text-slate-500 dark:text-slate-400 flex-1 min-w-0 truncate">${escapeHtml(detail)}</span>
                <button type="button" onclick="insSelectMonth('${id}','${m.key}')" class="text-[11px] font-bold text-sky-600 dark:text-sky-400 hover:underline">${m.paid ? L('Edit', 'تعديل') : L('Record payment', 'تسجيل سداد')}</button>
            </div>
        </li>`;
    }).join('') : `<li class="py-6 text-center text-xs text-slate-400 font-bold">${ui.missedOnly ? L('No missed payments. 🎉', 'لا توجد مدفوعات متأخرة. 🎉') : L('No months to show yet.', 'لا توجد أشهر لعرضها بعد.')}</li>`;

    const historyCard = `
        <div class="ins-card p-5">
            <div class="flex items-center justify-between mb-3">
                <h3 class="font-extrabold text-sm flex items-center gap-2"><i class="fa-solid fa-clock-rotate-left text-sky-500"></i>${L('Payment history', 'سجل المدفوعات')}</h3>
                <label class="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-500 cursor-pointer">
                    <input type="checkbox" class="accent-red-500" ${ui.missedOnly ? 'checked' : ''} onchange="insToggleMissed('${id}')">${L('Missed only', 'المتأخر فقط')}</label>
            </div>
            <ul class="ins-tl max-h-[380px] overflow-y-auto custom-scrollbar pe-1">${history}</ul>
        </div>`;

    const settings = `
        <details class="ins-card px-5 py-3 text-xs">
            <summary class="cursor-pointer text-[11px] font-bold text-slate-400 hover:text-slate-600 dark:hover:text-slate-200">${L('Plan settings', 'إعدادات الخطة')}</summary>
            <div class="flex flex-wrap items-end gap-3 mt-3">
                <label class="text-[11px] font-bold text-slate-500">${L('Start month', 'شهر البداية')}
                    <input type="month" id="ins-start-${id}" value="${escapeHtml(info.ins.startMonth)}" class="block mt-1 ${INS_INPUT}"></label>
                <button type="button" onclick="insStartPlan('${id}')" class="px-4 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-sky-100 dark:hover:bg-slate-700 font-bold text-xs transition">${L('Update start month', 'تحديث شهر البداية')}</button>
                <button type="button" onclick="insRemovePlan('${id}')" class="px-4 py-2.5 rounded-xl text-red-500 hover:bg-red-50 dark:hover:bg-slate-800 font-bold text-xs transition"><i class="fa-solid fa-trash-can me-1"></i>${L('Remove plan', 'إزالة الخطة')}</button>
            </div>
        </details>`;

    ui.stamp = null;
    return `<div class="space-y-5">${header}${summary}${calendar}${panel}${historyCard}${settings}</div>`;
}

function insGoToday(folderId) {
    const ui = insUi(folderId);
    ui.year = new Date().getFullYear();
    insPage.animate = true;
    insRerender();
}


// ---- Customer pays online -> the payment waits for an admin to approve it, then the tracker is updated ----
// The customer's folder is found through their account phone (or created the same way the Customer Log does).
function insFolderForUser(user) {
    const folders = loadCustomerFolders();
    const digits = [user.whatsapp, user.contactPhone].map(intakePhoneDigits).filter(d => d.length >= 7);
    let f = folders.find(x => digits.includes(intakePhoneDigits(x.phone)));
    if (!f) {
        const phone = [user.contactPhone, user.whatsapp].find(p => intakePhoneDigits(p).length >= 7) || '';
        const row = { name: user.name || user.username, phone, address: '' };
        const key = intakeFolderKey(row);
        f = folders.find(x => x.key === key);
        if (!f) {
            f = { id: folderIdForKey(key), key, name: row.name, phone, address: '', source: 'account', createdAt: new Date().toISOString(), history: [], tags: ['ours'] };
            folders.push(f);
        }
    }
    return { folders, f };
}

// Months the customer can choose to pay: every unpaid month up to the current one, plus the next one.
function insPayableMonths(info) {
    if (!info) return [insMonthKey()];
    const out = [];
    for (let i = info.start; i <= Math.min(info.end, info.nowIdx + 1); i++) {
        const k = insKey(i);
        if (!(info.payments[k] && info.payments[k].paid)) out.push(k);
    }
    return out;
}

// Fills the "month you are paying for" list in the customer's Insurance modal.
function populateInsuranceMonths() {
    const box = document.getElementById('insuranceMonthBox');
    const sel = document.getElementById('insuranceMonth');
    if (!box || !sel) return;
    const u = state.currentUser;
    box.classList.toggle('hidden', !u || u.role !== 'customer');
    if (!u || u.role !== 'customer') return;
    let info = null;
    try { info = insuranceInfo(insFolderForUser(u).f); } catch (e) { /* new customer: current month */ }
    const pending = getPendingInsuranceOrders().filter(o => String(o.username || '').toLowerCase() === u.username.toLowerCase());
    const pendingMonths = new Set(pending.map(o => o.insuranceMonth).filter(Boolean));
    const months = insPayableMonths(info).filter(k => !pendingMonths.has(k));
    sel.innerHTML = months.length
        ? months.map((k, n) => `<option value="${k}">${escapeHtml(insLabel(k))}${info && insIdx(k) < info.nowIdx ? ' — ' + L('overdue', 'متأخر') : ''}${n === 0 ? '' : ''}</option>`).join('')
        : `<option value="">${pending.length ? L('Waiting for admin approval', 'بانتظار موافقة المسؤول') : L('All months are already paid', 'كل الأشهر مدفوعة بالفعل')}</option>`;
}

// Writes the payment into the customer's calendar as PAID (called when the admin approves it). Returns the month recorded, or null.
function insRecordCustomerPayment(user, monthKey, gateway, ref, approvedBy) {
    if (!user || user.role !== 'customer') return null;
    const { folders, f } = insFolderForUser(user);
    const info = insuranceInfo(f);
    const key = /^\d{4}-\d{2}$/.test(monthKey || '') ? monthKey : insPayableMonths(info)[0];
    if (!key) return null;
    const nowIso = new Date().toISOString();
    if (!info) {
        f.insurance = { startMonth: insMonthKey(), amount: INSURANCE_FEE, payments: {} }; // first payment starts the plan
    } else {
        const idx = insIdx(key);
        if (idx < info.start || idx > info.end) return null;
        const dup = ref && Object.values(info.payments).some(p => p && p.paid && p.ref && p.ref === ref);
        if (dup) return null; // same transaction reference was already recorded
    }
    const start = insIdx(f.insurance.startMonth);
    if (insIdx(key) < start) f.insurance.startMonth = key; // paying for an earlier month moves the start back
    f.insurance.payments = f.insurance.payments || {};
    f.insurance.payments[key] = { paid: true, amount: Number(f.insurance.amount) || INSURANCE_FEE, paidAt: getLocalDateString(), method: gateway, ref: ref || '', by: user.username, via: 'customer', approvedBy: approvedBy || '', updatedAt: nowIso };
    f.insurance.updatedAt = nowIso;
    state.customerFolders = folders;
    saveState();
    return key;
}

Object.assign(window, { populateInsuranceMonths, insRecordCustomerPayment, insSelectMonth, insShiftYear, insToggleMissed, insStartPlan, insSavePayment, insRemovePlan, insSelectCustomer, insOpenCustomer, insSetFilter, insSearchInput, insGoToday, renderInsurancePage });

// ================= ADMIN DASHBOARD SIDE MENU =================
// The dashboard shows one panel at a time (Tasks / Overview / Insurance approvals), picked from the side menu.
let dashPanel = (function () { try { return sessionStorage.getItem('ca_dash_panel') || 'tasks'; } catch (e) { return 'tasks'; } })();

function setDashPanel(name) {
    dashPanel = name;
    try { sessionStorage.setItem('ca_dash_panel', name); } catch (e) { /* ignore */ }
    renderAdminDashboard();
}

function renderDashSide(isHeadAdmin, canManageTasks) {
    const side = document.getElementById('adminDashSide');
    const layout = document.getElementById('adminDashLayout');
    if (!side || !layout) return;
    const me = state.currentUser;
    const openTasks = state.tasks.filter(t => t.status !== 'Done' && (canManageTasks || (me && isTaskAssignedTo(t, me.username) && getDelayState(t) !== 'delayed'))).length;
    const items = [{ key: 'tasks', icon: 'fa-list-check', en: 'Task board', ar: 'لوحة المهام', badge: openTasks }];
    if (isHeadAdmin || canManageTasks) items.push({ key: 'overview', icon: 'fa-chart-line', en: 'Overview', ar: 'نظرة عامة', badge: 0 });
    if (!items.some(i => i.key === dashPanel)) dashPanel = 'tasks';

    document.querySelectorAll('[data-dash-panel]').forEach(p => p.classList.toggle('hidden', p.id !== 'dashPanel-' + dashPanel));
    // Only one panel available (e.g. Customer Services without overview): no side menu needed.
    side.classList.toggle('hidden', items.length < 2);
    
    side.innerHTML = items.map(i => {
        const on = i.key === dashPanel;
        return `<button type="button" onclick="setDashPanel('${i.key}')" class="shrink-0 flex items-center gap-3 px-5 py-2.5 rounded-xl border text-sm font-bold transition ${on ? 'bg-sky-600 border-sky-600 text-white shadow-md shadow-sky-500/20' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:border-sky-300 dark:hover:border-sky-700'}">
            <i class="fa-solid ${i.icon} w-4 text-center"></i>
            <span class="flex-1 text-start whitespace-nowrap">${L(i.en, i.ar)}</span>
            ${i.badge ? `<span class="min-w-[22px] text-center text-[10px] font-extrabold rounded-full px-1.5 py-0.5 ${on ? 'bg-white/25 text-white' : (i.alert ? 'bg-red-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-500')}">${i.badge}</span>` : ''}
        </button>`;
    }).join('');
}
window.setDashPanel = setDashPanel;

// ================= INSURANCE APPROVAL (admin) =================
// A customer's insurance payment is saved as an order with status 'Pending'. It does not touch the
// customer's calendar or the revenue until an admin (Admin / Executive Director) approves it.
function getPendingInsuranceOrders() {
    return state.orders.filter(o => o.type === 'Insurance' && o.status === 'Pending');
}

function approveInsurance(orderId) {
    if (!canAcceptPayments()) {
        showToast(L('Only the admin or Customer Services can accept insurance payments.', 'يسمح للمسؤول أو خدمة العملاء فقط بقبول مدفوعات التأمين.'), 'error');
        return;
    }
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    const o = state.orders.find(x => x.id === orderId && x.type === 'Insurance');
    if (!o || o.status !== 'Pending') { renderAdminDashboard(); return; }
    if (state.currentUser.role === 'hr' && !window.confirm(L(
        `Confirm received / verified ${Number(o.amount || 0).toLocaleString()} EGP from @${o.username}?`,
        `تأكيد استلام / التحقق من مبلغ ${Number(o.amount || 0).toLocaleString()} جنيه من @${o.username}؟`))) return;
    const customer = state.users.find(u => String(u.username || '').toLowerCase() === String(o.username || '').toLowerCase());
    if (!customer) {
        showToast(L('The customer account no longer exists.', 'حساب العميل لم يعد موجوداً.'), 'error');
        return;
    }
    let month = null;
    try { month = insRecordCustomerPayment(customer, o.insuranceMonth, o.gateway, o.transactionRef, state.currentUser.username); }
    catch (err) { console.warn('[Insurance] could not update the tracker', err); }
    if (!month) {
        showToast(L("This payment can't be added to the customer's insurance calendar (the month is outside the plan, or the transaction reference was already used). Reject it or check the calendar.", 'لا يمكن إضافة هذه الدفعة إلى تقويم تأمين العميل (الشهر خارج الخطة أو رقم العملية مستخدم من قبل). ارفضها أو راجع التقويم.'), 'error', 7000);
        return;
    }
    o.status = 'Approved';
    o.insurancePaid = 'Paid / Active';
    o.approvedBy = state.currentUser.username;
    o.approvedAt = new Date().toISOString();
    saveState();
    showToast(L(`Approved: ${insLabel(month)} for @${o.username}.`, `تمت الموافقة: ${insLabel(month)} للعميل @${o.username}.`), 'success');
    renderAdminDashboard();
    if (getCurrentViewId() === 'payments') renderPaymentsPage();
}

function rejectInsurance(orderId) {
    if (!canAcceptPayments()) {
        showToast(L('Only the admin or Customer Services can reject insurance payments.', 'يسمح للمسؤول أو خدمة العملاء فقط برفض مدفوعات التأمين.'), 'error');
        return;
    }
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    const o = state.orders.find(x => x.id === orderId && x.type === 'Insurance');
    if (!o || o.status !== 'Pending') { renderAdminDashboard(); return; }
    if (!window.confirm(L(`Reject this insurance payment from @${o.username}?`, `رفض دفعة التأمين من @${o.username}؟`))) return;
    o.status = 'Rejected';
    o.insurancePaid = 'Rejected';
    o.rejectedBy = state.currentUser.username;
    o.rejectedAt = new Date().toISOString();
    saveState();
    showToast(L('Insurance payment rejected.', 'تم رفض دفعة التأمين.'), 'info');
    renderAdminDashboard();
    if (getCurrentViewId() === 'payments') renderPaymentsPage();
}

// ================= RESET DASHBOARD DATA (admin) =================
// Clears orders / tasks / the revenue counter. Customer accounts, team accounts, Customer Log folders
// and the insurance calendars are never touched.
function renderDataResetSection(isAdmin) {
    const box = document.getElementById('adminDataResetSection');
    if (!box) return;
    box.classList.toggle('hidden', !isAdmin);
    if (!isAdmin) { box.innerHTML = ''; return; }
    box.innerHTML = `
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-red-200 dark:border-red-900/60 shadow-sm p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div class="flex items-center gap-3">
                <span class="w-10 h-10 shrink-0 rounded-xl bg-red-100 dark:bg-red-950 text-red-500 flex items-center justify-center"><i class="fa-solid fa-triangle-exclamation"></i></span>
                <div>
                    <h3 class="font-bold text-sm">${L('Reset dashboard data', 'إعادة ضبط بيانات لوحة التحكم')}</h3>
                    <p class="text-[11px] text-slate-400">${L('Clear orders, tasks or the revenue counter. Accounts and customer folders are kept.', 'مسح الطلبات أو المهام أو عداد الإيرادات. الحسابات وملفات العملاء تبقى كما هي.')}</p>
                </div>
            </div>
            <button type="button" onclick="openDataResetModal()" class="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs transition shadow-sm">${L('Reset data', 'إعادة ضبط البيانات')}</button>
        </div>`;
}

function openDataResetModal() {
    if (nonAcView()) return;
    if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
        showToast(L('Only the admin can reset dashboard data.', 'المسؤول فقط يمكنه إعادة ضبط بيانات لوحة التحكم.'), 'error');
        return;
    }
    const modal = document.getElementById('dataResetModal');
    if (!modal) return;
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    const opt = (id, title, sub) => `
        <label class="flex items-start gap-3 p-3 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
            <input type="checkbox" id="${id}" class="mt-1 accent-red-600">
            <span class="text-start"><span class="block text-xs font-bold">${title}</span><span class="block text-[11px] text-slate-400">${sub}</span></span>
        </label>`;
    modal.innerHTML = `
        <div class="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div class="text-center">
                <div class="w-12 h-12 rounded-2xl bg-red-100 dark:bg-red-950/50 text-red-500 flex items-center justify-center text-xl mx-auto"><i class="fa-solid fa-trash-can"></i></div>
                <h3 class="font-bold text-lg mt-3">${L('Reset dashboard data', 'إعادة ضبط بيانات لوحة التحكم')}</h3>
                <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">${L('This cannot be undone. Choose what to clear:', 'لا يمكن التراجع عن هذا الإجراء. اختر ما تريد مسحه:')}</p>
            </div>
            <div class="space-y-2">
                ${opt('resetOptOrders', `${L('Orders & repair requests', 'الطلبات وطلبات الصيانة')} (${state.orders.length})`, L('Also removes the tasks that belong to these orders.', 'يحذف أيضاً المهام المرتبطة بهذه الطلبات.'))}
                ${opt('resetOptTasks', `${L('All tasks', 'كل المهام')} (${state.tasks.length})`, L('Task board, including Arabi and imported customer tasks.', 'لوحة المهام، بما فيها مهام عربي والعملاء المستوردين.'))}
                ${opt('resetOptRevenue', L('Revenue counter', 'عداد الإيرادات'), L('Restart the total from zero.', 'إعادة الإجمالي إلى الصفر.'))}
            </div>
            <div>
                <label class="block text-[11px] font-bold text-slate-500 mb-1">${L('Type RESET to confirm', 'اكتب RESET للتأكيد')}</label>
                <input type="text" id="dataResetConfirm" autocomplete="off" dir="ltr" class="w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-500">
            </div>
            <div class="grid grid-cols-2 gap-3 pt-1">
                <button type="button" onclick="closeDataResetModal()" class="py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 font-bold text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition">${L('Cancel', 'إلغاء')}</button>
                <button type="button" onclick="executeDataReset()" class="py-2.5 rounded-xl bg-red-600 hover:bg-red-700 font-bold text-xs text-white shadow-lg shadow-red-500/20 transition">${L('Reset', 'إعادة ضبط')}</button>
            </div>
        </div>`;
    modal.classList.remove('hidden');
}

function closeDataResetModal() {
    const modal = document.getElementById('dataResetModal');
    if (modal) { modal.classList.add('hidden'); modal.innerHTML = ''; }
}

function executeDataReset() {
    if (nonAcView()) return;
    if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
        showToast(L('Only the admin can reset dashboard data.', 'المسؤول فقط يمكنه إعادة ضبط بيانات لوحة التحكم.'), 'error');
        return;
    }
    const checked = id => { const el = document.getElementById(id); return !!(el && el.checked); };
    const doOrders = checked('resetOptOrders'), doTasks = checked('resetOptTasks'), doRevenue = checked('resetOptRevenue');
    if (!doOrders && !doTasks && !doRevenue) {
        showToast(L('Choose what to reset first.', 'اختر ما تريد إعادة ضبطه أولاً.'), 'error');
        return;
    }
    const typed = (document.getElementById('dataResetConfirm') || {}).value || '';
    if (typed.trim() !== 'RESET') {
        showToast(L('Type RESET to confirm.', 'اكتب RESET للتأكيد.'), 'error');
        const input = document.getElementById('dataResetConfirm');
        if (input) input.focus();
        return;
    }
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    if (doOrders) {
        state.allOrders = [];
        state.allTasks = state.allTasks.filter(t => !t.orderId);
    }
    if (doTasks) state.allTasks = [];
    // Never keep a baseline bigger than the money that is left, or new revenue would stay hidden.
    state.revenueResetBaseline = Math.min(Number(state.revenueResetBaseline) || 0, getAllRevenue());
    if (doRevenue) state.revenueResetBaseline = getAllRevenue();
    saveState();
    closeDataResetModal();
    showToast(L('Dashboard data has been reset.', 'تمت إعادة ضبط بيانات لوحة التحكم.'), 'success');
    renderAdminDashboard();
}

Object.assign(window, { getPendingInsuranceOrders, approveInsurance, rejectInsurance, renderDataResetSection, openDataResetModal, closeDataResetModal, executeDataReset });

// ================= PAYMENTS PAGE (admin) =================
// Every payment that needs an admin's approval, split into Insurance / Fix (money collected on site) / Buy (unit orders).
// Insurance uses order.status 'Pending'; buy orders and fix jobs use paymentStatus 'pending' | 'approved' | 'rejected'.
let paymentsFilter = 'today'; // 'today' | 'all'
let paymentTechPeriod = 'all'; // 'all' (history) | 'today'
let paymentTechSearch = '';
let paymentTechAssignee = '';

function paymentAcceptLabel() {
    return state.currentUser && state.currentUser.role === 'hr' ? L('Accept money', 'استلام المبلغ') : L('Approve', 'موافقة');
}

function payPhoneOf(username) {
    const c = state.users.find(x => String(x.username || '').toLowerCase() === String(username || '').toLowerCase());
    return c ? (c.contactPhone || c.whatsapp || c.phone || '') : '';
}

// Full-screen details of one payment: number / reference, method, amount, customer, with Approve / Reject.
function openPaymentDetails(kind, id) {
    const i = [].concat(...Object.values(getPaymentItems())).find(x => x.kind === kind && String(x.id) === String(id));
    if (!i) return;
    closePaymentDetails();
    const row = (k, v, mono) => `<div class="flex items-start justify-between gap-4 py-2.5 border-b border-slate-100 dark:border-slate-800"><span class="text-sm font-extrabold uppercase text-slate-500 dark:text-slate-300">${k}</span><span class="text-lg font-extrabold text-end break-all ${mono ? 'font-mono' : ''}" dir="auto">${escapeHtml(String(v || '—'))}</span></div>`;
    const stateBadge = i.state === 'approved' ? 'bg-emerald-100 text-emerald-700' : i.state === 'rejected' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700';
    const stateTxt = i.state === 'approved' ? L('Approved', 'تمت الموافقة') : i.state === 'rejected' ? L('Rejected', 'مرفوض') : L('Pending', 'بانتظار الموافقة');
    const kindTxt = { insurance: L('Insurance', 'التأمين'), fix: L('Repair', 'الصيانة'), buy: L('Order', 'طلب شراء') }[i.kind];
    const d = document.createElement('div');
    d.id = 'paymentDetailsModal';
    d.className = 'fixed inset-0 z-[70] bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4';
    d.onclick = e => { if (e.target === d) closePaymentDetails(); };
    d.innerHTML = `<div class="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 max-w-lg w-full p-6 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto">
        <div class="flex items-center justify-between gap-3">
            <h3 class="text-xl font-extrabold"><i class="fa-solid fa-wallet text-sky-500 me-2"></i>${L('Payment details', 'تفاصيل الدفعة')}</h3>
            <button type="button" onclick="closePaymentDetails()" class="w-9 h-9 rounded-full bg-slate-100 dark:bg-slate-800 flex items-center justify-center"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div class="rounded-2xl bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-900 p-4 text-center">
            <span class="block text-sm font-extrabold uppercase text-sky-700 dark:text-sky-300">${escapeHtml(i.method || '—')} ${L('payment number / reference', 'رقم / مرجع الدفع')}</span>
            <span class="block text-3xl font-extrabold font-mono mt-1 break-all" dir="ltr">${escapeHtml(i.ref || '—')}</span>
            <span class="block text-2xl font-extrabold text-emerald-600 mt-2">${(Number(i.amount) || 0).toLocaleString()} EGP</span>
        </div>
        <div>
            ${row(L('Type', 'النوع'), kindTxt)}
            ${row(L('Status', 'الحالة'), stateTxt)}
            ${i.acceptedBy ? row(L('Handled by', 'تم بواسطة'), '@' + i.acceptedBy) : ''}
            ${row(L('Customer', 'العميل'), i.customer)}
            ${row(L('Username', 'اسم المستخدم'), i.sub)}
            ${row(L('Phone', 'الهاتف'), i.phone, true)}
            ${row(L('Item / month', 'البند / الشهر'), i.what || i.title)}
            ${row(L('Order ref', 'رقم الطلب'), i.orderId, true)}
            ${row(L('Location', 'الموقع'), i.location)}
            ${row(L('Date', 'التاريخ'), i.date)}
        </div>
        <div class="text-center"><span class="inline-block px-4 py-1.5 rounded-full text-sm font-extrabold uppercase ${stateBadge}">${stateTxt}</span></div>
        ${i.state === 'pending' ? `<div class="grid grid-cols-2 gap-3">
            <button type="button" onclick="approvePayment('${i.kind}','${escapeHtml(String(i.id))}');closePaymentDetails()" class="py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-base font-extrabold uppercase"><i class="fa-solid fa-check me-1"></i>${paymentAcceptLabel()}</button>
            <button type="button" onclick="rejectPayment('${i.kind}','${escapeHtml(String(i.id))}');closePaymentDetails()" class="py-3 rounded-xl bg-red-100 hover:bg-red-200 text-red-700 text-base font-extrabold uppercase"><i class="fa-solid fa-xmark me-1"></i>${L('Reject', 'رفض')}</button>
        </div>` : ''}
    </div>`;
    document.body.appendChild(d);
}
function closePaymentDetails() { const d = document.getElementById('paymentDetailsModal'); if (d) d.remove(); }

function getPaymentItems() {
    const fixTasks = state.tasks.filter(t => t.status === 'Done' && t.orderType === 'Tech Fix Service' && Number(t.amountReceived) > 0 && t.paymentStatus && t.paymentStatus !== 'none');
    const custName = u => { const c = state.users.find(x => String(x.username || '').toLowerCase() === String(u || '').toLowerCase()); return (c && c.name) || u || ''; };
    const insurance = state.orders.filter(o => o.type === 'Insurance').map(o => ({
        kind: 'insurance', id: o.id, state: o.status === 'Pending' ? 'pending' : o.status === 'Approved' ? 'approved' : 'rejected',
        customer: custName(o.username), sub: '@' + (o.username || ''), what: (o.insuranceMonth ? insLabel(o.insuranceMonth) : '') + (o.insuranceUnitRef ? ' · ' + o.insuranceUnitRef : ''),
        method: o.gateway || '', ref: o.transactionRef || '', amount: Number(o.amount) || 0, date: o.date || '', doneAt: o.approvedAt || o.rejectedAt || '',
        orderId: o.id, phone: payPhoneOf(o.username), location: o.location || '', title: o.itemTitle || '', acceptedBy: o.paymentDecidedBy || '', acceptedBy: o.approvedBy || ''
    }));
    const buy = state.orders.filter(o => o.type !== 'Insurance' && o.type !== 'Tech Fix Service' && o.paymentStatus && o.paymentStatus !== 'none').map(o => ({
        kind: 'buy', id: o.id, state: o.paymentStatus,
        customer: o.customerName || custName(o.username), sub: '@' + (o.username || ''), what: o.itemTitle || '',
        method: String(o.gateway || '').replace(/\s*\(Ref:.*\)\s*$/i, ''), ref: o.transactionRef || ((String(o.gateway || '').match(/\(Ref:\s*(.+?)\)\s*$/i) || [])[1] || ''), amount: Number(o.amount) || 0, date: o.date || '', doneAt: o.paymentDecidedAt || '',
        orderId: o.id, phone: payPhoneOf(o.username), location: o.location || '', title: o.itemTitle || ''
    }));
    const fix = fixTasks.map(t => {
        const o = t.orderId ? state.orders.find(x => x.id === t.orderId) : null;
        return {
            kind: 'fix', id: t.id, state: t.paymentStatus,
            customer: t.customerName || (o && (o.customerName || custName(o.username))) || '', sub: t.assignedTo ? '@' + t.assignedTo : '', what: t.title || '',
            technician: t.assignedTo || t.importedTechnicianAssigned || t.acceptedBy || '',
            method: t.paymentMethod === 'Cash' || !t.paymentMethod ? L('Cash', 'نقدي') : t.paymentMethod, ref: t.paymentRef || '', amount: Number(t.amountReceived) || 0,
            date: t.completedDate || '', doneAt: t.paymentDecidedAt || '',
            orderId: t.orderId || '', phone: payPhoneOf(o && o.username), location: (o && o.location) || '', title: t.title || '', acceptedBy: t.paymentDecidedBy || ''
        };
    });
    return { insurance, buy, fix };
}

function updatePaymentsBadge() {
    const el = document.getElementById('paymentsBadge');
    if (!el) return;
    const all = getPaymentItems();
    const n = [].concat(all.insurance, all.buy, all.fix).filter(i => i.state === 'pending').length;
    el.textContent = n > 99 ? '99+' : String(n);
    el.classList.toggle('hidden', !n || !canAcceptPayments());
}

function setPaymentsFilter(f) {
    paymentsFilter = f === 'all' ? 'all' : 'today';
    renderPaymentsPage();
}

// Repair collections, grouped by the technician assigned to the finished task.
// Collected = approved + pending. Rejected payments are visible in the history but never counted.
function setPaymentTechPeriod(period) {
    paymentTechPeriod = period === 'today' ? 'today' : 'all';
    renderPaymentsPage();
}

function setPaymentTechSearch(query) {
    paymentTechSearch = String(query || '');
    renderTechCollections(); // only update the results; don't remove focus from the search box
}

function setPaymentTechAssignee(username) {
    paymentTechAssignee = String(username || '');
    renderTechCollections();
}

function renderTechCollections() {
    const stats = document.getElementById('paymentTechStats');
    const list = document.getElementById('paymentTechList');
    if (!stats || !list) return;

    const today = getLocalDateString();
    const money = n => `${(Number(n) || 0).toLocaleString()} EGP`;
    const source = getPaymentItems().fix.filter(i => paymentTechPeriod === 'all' || i.date === today);
    const q = paymentTechSearch.trim().toLowerCase();
    const staff = state.users.filter(u => isPlainTechnician(u));
    const staffByName = new Map(state.users.map(u => [String(u.username || '').toLowerCase(), u]));

    // Keep all registered technicians in the overview, even if they have collected zero.
    const keys = new Set(staff.map(u => String(u.username)));
    source.forEach(i => keys.add(i.technician || '__unassigned__'));
    const selected = paymentTechAssignee;
    const groups = Array.from(keys).map(key => {
        const u = staffByName.get(String(key).toLowerCase());
        const name = key === '__unassigned__' ? L('Unassigned technician', 'فني غير محدد') : ((u && u.name) || key);
        const username = key === '__unassigned__' ? '' : key;
        if (selected && key !== selected) return null;
        const allRows = source.filter(i => (i.technician || '__unassigned__') === key);
        const matchStaff = !q || `${name} ${username}`.toLowerCase().includes(q);
        const rows = matchStaff ? allRows : allRows.filter(i => [i.customer, i.sub, i.what, i.orderId, i.id, i.method, i.date].some(v => String(v || '').toLowerCase().includes(q)));
        // A search for a customer/order narrows both displayed records and sums.
        if (q && !matchStaff && !rows.length) return null;
        const approved = rows.filter(i => i.state === 'approved').reduce((sum, i) => sum + i.amount, 0);
        const pending = rows.filter(i => i.state === 'pending').reduce((sum, i) => sum + i.amount, 0);
        const rejected = rows.filter(i => i.state === 'rejected').length;
        return { key, name, username, rows, approved, pending, rejected, total: approved + pending };
    }).filter(Boolean).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

    const overall = groups.reduce((acc, g) => {
        acc.approved += g.approved;
        acc.pending += g.pending;
        acc.jobs += g.rows.filter(i => i.state !== 'rejected').length;
        return acc;
    }, { approved: 0, pending: 0, jobs: 0 });

    const stat = (label, value, icon, color) => `<div class="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 p-3.5 min-w-0">
        <div class="text-[11px] font-bold text-slate-500 dark:text-slate-300"><i class="fa-solid ${icon} ${color} me-1"></i>${label}</div>
        <div class="font-extrabold text-lg sm:text-xl mt-1 tabular-nums break-words">${value}</div>
    </div>`;
    stats.innerHTML = [
        stat(L('Reported collected', 'إجمالي التحصيل المسجل'), money(overall.approved + overall.pending), 'fa-money-bill-wave', 'text-sky-500'),
        stat(L('Approved collections', 'التحصيل المعتمد'), money(overall.approved), 'fa-circle-check', 'text-emerald-500'),
        stat(L('Awaiting approval', 'بانتظار الموافقة'), money(overall.pending), 'fa-clock', 'text-amber-500'),
        stat(L('Paid repair jobs', 'عمليات الصيانة المدفوعة'), overall.jobs, 'fa-screwdriver-wrench', 'text-slate-500')
    ].join('');

    // Preserve manually expanded folders as search/filters change.
    const openKeys = new Set(Array.from(list.querySelectorAll('details[open][data-tech]')).map(d => d.dataset.tech));
    const stateBadge = i => i.state === 'approved'
        ? `<span class="inline-flex rounded-lg px-2 py-1 bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold">${L('Approved', 'معتمد')}</span>`
        : i.state === 'rejected'
        ? `<span class="inline-flex rounded-lg px-2 py-1 bg-red-100 dark:bg-red-950 text-red-700 dark:text-red-300 font-bold">${L('Rejected', 'مرفوض')}</span>`
        : `<span class="inline-flex rounded-lg px-2 py-1 bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300 font-bold">${L('Pending', 'قيد المراجعة')}</span>`;

    const paymentRow = i => `<tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
        <td class="px-3 py-3"><span class="block font-bold" dir="auto">${escapeHtml(i.customer || '—')}</span>${i.orderId ? `<span class="block text-[11px] text-slate-500" dir="ltr">${escapeHtml(i.orderId)}</span>` : ''}</td>
        <td class="px-3 py-3 max-w-[220px]" dir="auto">${escapeHtml(i.what || '—')}</td>
        <td class="px-3 py-3 whitespace-nowrap">${escapeHtml(i.date || '—')}</td>
        <td class="px-3 py-3">${escapeHtml(i.method || '—')}</td>
        <td class="px-3 py-3">${stateBadge(i)}</td>
        <td class="px-3 py-3 whitespace-nowrap font-extrabold ${i.state === 'rejected' ? 'text-slate-400 line-through' : ''}">${money(i.amount)}</td>
        <td class="px-3 py-3 whitespace-nowrap">
            <div class="flex flex-wrap items-center gap-1.5">
                <button type="button" onclick="openPaymentDetails('fix','${escapeHtml(String(i.id))}')" class="px-2.5 py-1.5 rounded-lg bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300 font-bold hover:opacity-80">${L('View', 'عرض')}</button>
                ${i.state === 'pending' ? `<button type="button" onclick="approvePayment('fix','${escapeHtml(String(i.id))}')" class="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white font-bold hover:bg-emerald-700">${paymentAcceptLabel()}</button><button type="button" onclick="rejectPayment('fix','${escapeHtml(String(i.id))}')" class="px-2.5 py-1.5 rounded-lg bg-red-100 dark:bg-red-950 text-red-700 dark:text-red-300 font-bold hover:opacity-80">${L('Reject', 'رفض')}</button>` : ''}
            </div>
        </td>
    </tr>`;

    list.innerHTML = groups.length ? groups.map(g => {
        const initiallyOpen = openKeys.has(g.key) || !!q;
        return `<details data-tech="${escapeHtml(g.key)}" class="pay-tech-card rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 overflow-hidden" ${initiallyOpen ? 'open' : ''}>
            <summary class="pay-tech-summary px-4 py-3.5 flex flex-wrap items-center gap-3 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40">
                <span class="w-10 h-10 shrink-0 rounded-xl bg-sky-100 dark:bg-sky-950 flex items-center justify-center text-sky-600 dark:text-sky-300"><i class="fa-solid fa-user-gear"></i></span>
                <span class="flex-1 min-w-[140px]"><strong class="block text-sm" dir="auto">${escapeHtml(g.name)}</strong><span class="block text-[11px] text-slate-500 dark:text-slate-300" dir="ltr">${g.username ? '@' + escapeHtml(g.username) : L('No technician assigned', 'لم يتم تعيين فني')}</span></span>
                <span class="text-xs text-slate-500 dark:text-slate-300 font-bold">${g.rows.length} ${L('payments', 'دفعات')}</span>
                <span class="text-end min-w-[140px]"><strong class="block text-lg font-extrabold tabular-nums text-sky-600 dark:text-sky-400">${money(g.total)}</strong><span class="block text-[11px] font-bold text-slate-500 dark:text-slate-300">${L('Reported collected', 'التحصيل المسجل')}</span></span>
                <i class="fa-solid fa-chevron-down pay-tech-chevron text-slate-400 ms-1"></i>
            </summary>
            <div class="border-t border-slate-200 dark:border-slate-800">
                <div class="px-4 py-2.5 flex flex-wrap items-center gap-3 text-[11px] font-bold bg-slate-50 dark:bg-slate-800/40">
                    <span class="text-emerald-600 dark:text-emerald-400">${L('Approved', 'معتمد')}: ${money(g.approved)}</span>
                    <span class="text-amber-600 dark:text-amber-400">${L('Pending', 'قيد المراجعة')}: ${money(g.pending)}</span>
                    ${g.rejected ? `<span class="text-red-500">${g.rejected} ${L('rejected (excluded)', 'مرفوضة (غير محسوبة)')}</span>` : ''}
                </div>
                ${g.rows.length ? `<div class="overflow-x-auto"><table class="w-full min-w-[760px] text-xs text-start">
                    <thead class="bg-slate-50 dark:bg-slate-800/80 text-slate-600 dark:text-slate-200"><tr>
                        <th class="p-3 text-start">${L('Customer / Order', 'العميل / الطلب')}</th><th class="p-3 text-start">${L('Job', 'المهمة')}</th><th class="p-3 text-start">${L('Date', 'التاريخ')}</th><th class="p-3 text-start">${L('Method', 'الطريقة')}</th><th class="p-3 text-start">${L('Status', 'الحالة')}</th><th class="p-3 text-start">${L('Amount', 'المبلغ')}</th><th class="p-3 text-start">${L('Actions', 'الإجراءات')}</th>
                    </tr></thead><tbody class="divide-y divide-slate-100 dark:divide-slate-800">${g.rows.slice().sort((a,b) => String(b.date).localeCompare(String(a.date))).map(paymentRow).join('')}</tbody>
                </table></div>` : `<p class="p-4 text-sm text-slate-500 dark:text-slate-300">${L('No recorded repair collections for this technician in the selected period.', 'لا توجد مبالغ تحصيل مسجلة لهذا الفني في الفترة المحددة.')}</p>`}
            </div>
        </details>`;
    }).join('') : `<p class="px-4 py-6 text-center text-sm font-bold text-slate-500 dark:text-slate-300">${L('No technicians or payments match your filters.', 'لا يوجد فنيون أو دفعات مطابقة للبحث.')}</p>`;
}

function renderPaymentsPage() {
    const body = document.getElementById('paymentsPageBody');
    if (!body) return;
    if (!canAcceptPayments()) { body.innerHTML = ''; return; }
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    state.users = JSON.parse(localStorage.getItem('ca_users')) || state.users;
    const today = getLocalDateString();
    const all = getPaymentItems();
    const todayOnly = paymentsFilter === 'today';
    const money = n => `${(Number(n) || 0).toLocaleString()} EGP`;
    // Only money collected TODAY. Admin sees it split per Customer Services agent; a CS agent sees only their own.
    const receiptDay = r => {
        const at = String(r.at || '');
        if (/^\d{4}-\d{2}-\d{2}$/.test(at)) return at;
        const d = new Date(at);
        return isNaN(d.getTime()) ? at.slice(0, 10) : getLocalDateString(d);
    };
    const isAdminView = isTopAdmin(state.currentUser.role);
    const meName = String(state.currentUser.username || '').toLowerCase();
    const csReceipts = getCSAcceptedReceipts().filter(r => receiptDay(r) === today && (isAdminView || String(r.by).toLowerCase() === meName));
    const csMoney = csReceipts.reduce((sum, row) => sum + row.amount, 0);
    const csByName = new Map(state.users.map(u => [String(u.username || '').toLowerCase(), u]));
    const kindLabel = k => ({ insurance: L('Insurance','تأمين'), 'manual-insurance': L('Insurance','تأمين'), buy: L('Purchase','شراء'), fix: L('Repair','صيانة') })[k] || k;
    const receiptsTable = rows => `<div class="overflow-x-auto"><table class="w-full min-w-[520px] text-start text-xs">
        <thead><tr class="text-slate-500 dark:text-slate-300"><th class="p-3 text-start">${L('Customer', 'العميل')}</th><th class="p-3 text-start">${L('Type', 'النوع')}</th><th class="p-3 text-start">${L('Amount', 'المبلغ')}</th><th class="p-3 text-start">${L('Time', 'الوقت')}</th></tr></thead>
        <tbody class="divide-y divide-slate-100 dark:divide-slate-800">${rows.map(r => { const t = new Date(r.at); const time = /^\d{4}-\d{2}-\d{2}$/.test(String(r.at)) || isNaN(t.getTime()) ? '—' : t.toLocaleTimeString(state.currentLang === 'ar' ? 'ar-EG' : 'en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }); return `<tr><td class="p-3" dir="auto">${escapeHtml(r.customer || '—')}</td><td class="p-3">${escapeHtml(kindLabel(r.kind))}</td><td class="p-3 font-extrabold text-emerald-600 whitespace-nowrap">${money(r.amount)}</td><td class="p-3 whitespace-nowrap">${escapeHtml(time)}</td></tr>`; }).join('')}</tbody>
        </table></div>`;
    const csAgents = isAdminView
        ? state.users.filter(u => u.role === 'hr').map(u => ({ username: u.username, name: u.name || u.username }))
        : [{ username: state.currentUser.username, name: state.currentUser.name || state.currentUser.username }];
    // receipts from an agent whose account no longer exists still show up
    csReceipts.forEach(r => { if (!csAgents.some(a => String(a.username).toLowerCase() === String(r.by).toLowerCase())) csAgents.push({ username: r.by, name: r.by }); });
    const agentCards = csAgents.map(a => ({ ...a, rows: csReceipts.filter(r => String(r.by).toLowerCase() === String(a.username).toLowerCase()) }))
        .map(a => ({ ...a, sum: a.rows.reduce((n, r) => n + r.amount, 0) }))
        .sort((x, y) => y.sum - x.sum || String(x.name).localeCompare(String(y.name)));
    const csAcceptedHtml = `<details class="cs-receipts-card rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden" ${isAdminView ? 'open' : ''}>
        <summary class="flex items-center flex-wrap gap-3 p-4 sm:p-5 cursor-pointer">
            <span class="w-11 h-11 rounded-xl bg-emerald-100 dark:bg-emerald-950 text-emerald-600 flex items-center justify-center"><i class="fa-solid fa-hand-holding-dollar"></i></span>
            <div class="flex-1 min-w-[170px]"><h3 class="font-extrabold">${L('Collected today by Customer Service', 'المحصّل اليوم بواسطة خدمة العملاء')}</h3><p class="text-xs text-slate-500 dark:text-slate-300">${isAdminView ? L('Approved receipts of today, split per agent', 'مدفوعات اليوم المعتمدة، مقسمة حسب كل موظف') : L('Your approved receipts of today', 'مدفوعاتك المعتمدة اليوم')}</p></div>
            ${isAdminView ? `<span class="text-xs font-bold text-slate-500">${agentCards.length} ${L('agents', 'موظفين')}</span>` : `<strong class="text-xl font-extrabold text-emerald-600 tabular-nums">${money(csMoney)}</strong><span class="text-xs font-bold text-slate-500">${csReceipts.length} ${L('receipts', 'دفعات')}</span>`}
            <i class="fa-solid fa-chevron-down text-slate-400"></i>
        </summary>
        <div class="px-4 pb-5 pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
            ${isAdminView ? (agentCards.length ? agentCards.map(a => `<details class="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden" ${a.rows.length ? '' : ''}>
                <summary class="flex items-center flex-wrap gap-3 px-4 py-3 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <span class="flex-1 min-w-[140px]"><strong class="block text-sm" dir="auto">${escapeHtml(a.name)}</strong><span class="block text-[11px] text-slate-500" dir="ltr">@${escapeHtml(a.username)}</span></span>
                    <span class="text-xs font-bold text-slate-500">${a.rows.length} ${L('receipts', 'دفعات')}</span>
                    <strong class="text-lg font-extrabold tabular-nums ${a.sum ? 'text-emerald-600' : 'text-slate-400'}">${money(a.sum)}</strong>
                    <i class="fa-solid fa-chevron-down text-slate-400"></i>
                </summary>
                <div class="border-t border-slate-200 dark:border-slate-700 px-2">${a.rows.length ? receiptsTable(a.rows) : `<p class="p-4 text-center text-slate-500 text-xs">${L('Nothing collected today.', 'لم يتم تحصيل أي مبلغ اليوم.')}</p>`}</div>
            </details>`).join('') : `<p class="p-4 text-center text-slate-500">${L('No Customer Services accounts.', 'لا توجد حسابات خدمة عملاء.')}</p>`)
            : (csReceipts.length ? receiptsTable(csReceipts) : `<p class="p-4 text-center text-slate-500">${L('Nothing collected today.', 'لم يتم تحصيل أي مبلغ اليوم.')}</p>`)}
        </div>
    </details>`;
    const sections = [
        { key: 'insurance', icon: 'fa-shield-heart', tone: 'sky', en: 'Insurance', ar: 'التأمين', list: all.insurance },
        { key: 'buy', icon: 'fa-bag-shopping', tone: 'emerald', en: 'Buy (unit orders)', ar: 'الشراء (طلبات الوحدات)', list: all.buy }
    ];
    const pendingOf = s => s.list.filter(i => i.state === 'pending' && (!todayOnly || i.date === today));
    const approvedToday = s => s.list.filter(i => i.state === 'approved' && String(i.doneAt || '').slice(0, 10) === today).length;
    // Include repairs in the overview; their approvals live only in the
    // technician folders above, not a duplicated Fix table below.
    const approvalSections = sections.concat([{ list: all.fix }]);
    const totalPending = approvalSections.reduce((n, s) => n + pendingOf(s).length, 0);
    const totalAmount = approvalSections.reduce((n, s) => n + pendingOf(s).reduce((a, i) => a + i.amount, 0), 0);

    const chip = (key, en, ar) => `<button type="button" onclick="setPaymentsFilter('${key}')" class="px-3.5 py-1.5 rounded-xl text-xs font-bold transition ${paymentsFilter === key ? 'bg-sky-600 text-white shadow-sm' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'}">${L(en, ar)}</button>`;
    const stat = (label, value, cls) => `<div class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 shadow-sm"><span class="block text-xs font-extrabold uppercase text-slate-500 dark:text-slate-300 tracking-wide">${label}</span><span class="block text-2xl font-extrabold mt-1 ${cls || ''}">${value}</span></div>`;

    const rowHtml = i => `
        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer" onclick="openPaymentDetails('${i.kind}','${escapeHtml(String(i.id))}')">
            <td class="p-3"><span class="font-bold block" dir="auto">${escapeHtml(i.customer)}</span><span class="text-xs font-bold text-slate-400">${escapeHtml(i.sub)}</span></td>
            <td class="p-3 text-sm font-bold text-slate-700 dark:text-slate-200 max-w-[260px]" dir="auto">${escapeHtml(i.what || '—')}</td>
            <td class="p-3 text-sm"><span class="block font-extrabold">${escapeHtml(i.method || '—')}</span>${i.ref ? `<span class="font-mono text-xs font-bold text-slate-400" dir="ltr">${escapeHtml(i.ref)}</span>` : ''}</td>
            <td class="p-3 text-base font-extrabold whitespace-nowrap">${money(i.amount)}</td>
            <td class="p-3 text-xs font-bold text-slate-500 dark:text-slate-300 whitespace-nowrap">${escapeHtml(i.date)}</td>
            <td class="p-3" onclick="event.stopPropagation()">
                <div class="flex items-center gap-1.5">
                    <button type="button" onclick="openPaymentDetails('${i.kind}','${escapeHtml(String(i.id))}')" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-sky-100 hover:bg-sky-200 text-sky-700 dark:bg-sky-950 dark:text-sky-300 text-xs font-extrabold uppercase tracking-wide transition"><i class="fa-solid fa-eye"></i>${L('View', 'عرض')}</button>
                    <button type="button" onclick="approvePayment('${i.kind}','${escapeHtml(i.id)}')" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold uppercase tracking-wide transition"><i class="fa-solid fa-check"></i>${paymentAcceptLabel()}</button>
                    <button type="button" onclick="rejectPayment('${i.kind}','${escapeHtml(i.id)}')" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-100 hover:bg-red-200 text-red-700 dark:bg-red-950 dark:text-red-400 text-xs font-extrabold uppercase tracking-wide transition"><i class="fa-solid fa-xmark"></i>${L('Reject', 'رفض')}</button>
                </div>
            </td>
        </tr>`;

    const sectionHtml = s => {
        const rows = pendingOf(s);
        const sum = rows.reduce((a, i) => a + i.amount, 0);
        const done = approvedToday(s);
        return `
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
            <div class="p-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3 flex-wrap">
                <div class="flex items-center gap-3">
                    <span class="w-9 h-9 rounded-xl bg-${s.tone}-100 dark:bg-${s.tone}-950 text-${s.tone}-600 flex items-center justify-center"><i class="fa-solid ${s.icon}"></i></span>
                    <div>
                        <h3 class="font-extrabold text-base">${L(s.en, s.ar)}</h3>
                        <p class="text-xs sm:text-sm font-bold text-slate-500 dark:text-slate-300">${rows.length} ${L('waiting', 'بالانتظار')} · ${money(sum)}${done ? ` · ${done} ${L('approved today', 'تمت الموافقة اليوم')}` : ''}</p>
                    </div>
                </div>
                <span class="text-sm font-extrabold px-3 py-1 rounded-full ${rows.length ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400' : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'}">${rows.length}</span>
            </div>
            ${rows.length ? `<div class="overflow-x-auto"><table class="w-full text-sm text-start">
                <thead class="bg-slate-50 dark:bg-slate-800/60 text-xs uppercase text-slate-500 dark:text-slate-300 font-extrabold"><tr>
                    <th class="p-3 text-start">${L('Customer', 'العميل')}</th><th class="p-3 text-start">${L('Details', 'التفاصيل')}</th><th class="p-3 text-start">${L('Payment', 'الدفع')}</th>
                    <th class="p-3 text-start">${L('Amount', 'المبلغ')}</th><th class="p-3 text-start">${L('Date', 'التاريخ')}</th><th class="p-3 text-start"></th>
                </tr></thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800">${rows.map(rowHtml).join('')}</tbody></table></div>`
            : `<p class="p-6 text-center text-sm font-bold text-slate-500 dark:text-slate-300">${todayOnly ? L('No payments waiting for approval today.', 'لا توجد مدفوعات بانتظار الموافقة اليوم.') : L('No payments waiting for approval.', 'لا توجد مدفوعات بانتظار الموافقة.')}</p>`}
        </div>`;
    };

    body.innerHTML = `
        <div class="space-y-5">
            <div class="flex items-center justify-between gap-3 flex-wrap">
                <div>
                    <h2 class="text-xl font-extrabold">${L('Payments', 'المدفوعات')}</h2>
                    <p class="text-xs sm:text-sm font-bold text-slate-500 dark:text-slate-300">${L('Accept or review payments; repairs stay grouped by technician.', 'استلام المدفوعات ومراجعتها، والصيانة مجمعة حسب الفني.')}</p>
                </div>
                <div class="flex items-center gap-2">${chip('today', 'Today', 'اليوم')}${chip('all', 'All waiting', 'كل المنتظر')}</div>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
                ${stat(L('Waiting', 'بالانتظار'), totalPending, totalPending ? 'text-amber-600' : '')}
                ${stat(L('Amount waiting', 'المبلغ المنتظر'), money(totalAmount), 'text-sky-600')}
                ${stat(L('Approved today', 'تمت الموافقة اليوم'), approvalSections.reduce((n, s) => n + approvedToday(s), 0), 'text-emerald-600')}
                ${stat(L('Date', 'التاريخ'), today)}
            </div>
            ${csAcceptedHtml}
            <section class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 space-y-4 shadow-sm" id="paymentTechSection">
                <div class="flex flex-wrap items-start justify-between gap-3">
                    <div>
                        <h3 class="font-extrabold text-lg flex items-center gap-2"><i class="fa-solid fa-user-gear text-sky-500"></i>${L('Collections by Technician', 'التحصيل حسب الفني')}</h3>
                        <p class="text-xs text-slate-500 dark:text-slate-300 mt-1">${L('Completed repairs grouped by assigned technician. Reported collections include approved and pending payments; rejected payments are excluded from the totals.', 'عمليات الصيانة المنتهية مجمعة حسب الفني المكلّف. يشمل التحصيل المسجل الدفعات المعتمدة وقيد المراجعة، ولا تُحسب المدفوعات المرفوضة.')}</p>
                    </div>
                    <div class="flex gap-2">
                        <button type="button" onclick="setPaymentTechPeriod('all')" class="rounded-xl px-3.5 py-2 text-xs font-bold ${paymentTechPeriod === 'all' ? 'bg-sky-600 text-white' : 'bg-slate-100 dark:bg-slate-800'}">${L('All time', 'كل الفترات')}</button>
                        <button type="button" onclick="setPaymentTechPeriod('today')" class="rounded-xl px-3.5 py-2 text-xs font-bold ${paymentTechPeriod === 'today' ? 'bg-sky-600 text-white' : 'bg-slate-100 dark:bg-slate-800'}">${L('Today', 'اليوم')}</button>
                    </div>
                </div>
                <div class="flex flex-col sm:flex-row gap-3">
                    <div class="relative flex-1">
                        <i class="fa-solid fa-magnifying-glass absolute start-3 top-1/2 -translate-y-1/2 text-slate-400"></i>
                        <input id="paymentTechSearch" type="search" value="${escapeHtml(paymentTechSearch)}" oninput="setPaymentTechSearch(this.value)" placeholder="${L('Search technician, customer, job or order...', 'ابحث عن فني أو عميل أو مهمة أو طلب...')}" class="w-full ps-9 pe-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500">
                    </div>
                    <select id="paymentTechAssignee" onchange="setPaymentTechAssignee(this.value)" class="w-full sm:w-60 px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm font-bold">
                        <option value="">${L('All technicians', 'كل الفنيين')}</option>
                        ${Array.from(new Set([...state.users.filter(isPlainTechnician).map(u => u.username), ...all.fix.map(i => i.technician || '__unassigned__')])).sort((a,b) => String(a).localeCompare(String(b))).map(key => {
                            const u = state.users.find(x => String(x.username || '').toLowerCase() === String(key).toLowerCase());
                            const name = key === '__unassigned__' ? L('Unassigned', 'غير محدد') : ((u && u.name) || key);
                            return `<option value="${escapeHtml(key)}" ${paymentTechAssignee === key ? 'selected' : ''}>${escapeHtml(name)}${key !== '__unassigned__' && name !== key ? ' (@' + escapeHtml(key) + ')' : ''}</option>`;
                        }).join('')}
                    </select>
                </div>
                <div id="paymentTechStats" class="grid grid-cols-2 lg:grid-cols-4 gap-3"></div>
                <div id="paymentTechList" class="space-y-2.5"></div>
            </section>
            ${sections.map(sectionHtml).join('')}
        </div>`;
    renderTechCollections();
    updatePaymentsBadge();
}

function decidePayment(kind, id, decision) {
    if (!canAcceptPayments()) {
        showToast(L('Only the admin or Customer Services can accept payments.', 'يسمح للمسؤول أو خدمة العملاء فقط بقبول المدفوعات.'), 'error');
        return;
    }
    if (kind === 'insurance') { decision === 'approved' ? approveInsurance(id) : rejectInsurance(id); return; }
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    const item = kind === 'fix' ? state.tasks.find(t => t.id === id) : state.orders.find(o => o.id === id);
    if (!item || item.paymentStatus !== 'pending') { renderPaymentsPage(); return; }
    if (decision === 'approved' && state.currentUser.role === 'hr' && !window.confirm(L(
        `Confirm received / verified ${Number(kind === 'fix' ? item.amountReceived : item.amount).toLocaleString()} EGP for this payment?`,
        `تأكيد استلام / التحقق من مبلغ ${Number(kind === 'fix' ? item.amountReceived : item.amount).toLocaleString()} جنيه لهذه الدفعة؟`))) return;
    if (decision === 'rejected' && !window.confirm(L('Reject this payment? It will be taken out of the revenue.', 'رفض هذه الدفعة؟ سيتم استبعادها من الإيرادات.'))) return;
    item.paymentStatus = decision;
    item.paymentDecidedBy = state.currentUser.username;
    item.paymentDecidedAt = new Date().toISOString();
    saveState();
    showToast(decision === 'approved' ? L('Payment approved.', 'تمت الموافقة على الدفعة.') : L('Payment rejected.', 'تم رفض الدفعة.'), decision === 'approved' ? 'success' : 'info');
    if (getCurrentViewId() === 'payments') renderPaymentsPage();
    if (getCurrentViewId() === 'admin-dashboard') renderAdminDashboard();
}
function approvePayment(kind, id) { decidePayment(kind, id, 'approved'); }
function rejectPayment(kind, id) { decidePayment(kind, id, 'rejected'); }

Object.assign(window, { renderPaymentsPage, setPaymentsFilter, setPaymentTechPeriod, setPaymentTechSearch, setPaymentTechAssignee, renderTechCollections, approvePayment, rejectPayment, updatePaymentsBadge, openPaymentDetails, closePaymentDetails });

// Compact customer row: only the important customer data (jobs / orders live in "Finished Tasks" below)
function buildIntakeFolderHtml(folder) {
    const profile = findProfileForFolder(folder);
    const origins = folderOrigins(folder);
    const chip = (text, cls) => `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${cls}">${text}</span>`;
    const isAdmin = state.currentUser && isTopAdmin(state.currentUser.role) && !nonAcView();
    return `
    <tr id="folder-${folder.id}" class="hover:bg-slate-50 dark:hover:bg-slate-800/40">
        <td class="px-3 py-2"><span dir="auto" class="font-bold text-slate-800 dark:text-slate-100">${escapeHtml(folder.name || folder.phone || '—')}</span>${profile ? `<span class="block text-[10px] font-bold text-emerald-500">@${escapeHtml(profile.username)}</span>` : ''}</td>
        <td class="px-3 py-2 font-mono text-slate-500 whitespace-nowrap" dir="ltr">${escapeHtml(folder.phone || '—')}</td>
        <td class="px-3 py-2 whitespace-nowrap">${origins.ours ? chip(L('Ours', 'عملاؤنا'), 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-400') : ''}${origins.arabi && canUseArabi() ? chip(L('Arabi', 'عربي'), 'bg-purple-100 text-purple-700 dark:bg-purple-950 dark:text-purple-400') : ''}</td>
        <td class="px-3 py-2 whitespace-nowrap">${insuranceChipHtml(folder) || `<span class="text-slate-400">${L('No plan', 'لا توجد خطة')}</span>`}</td>
        <td class="px-3 py-2 text-slate-400 whitespace-nowrap">${escapeHtml(formatDateTime(folder.createdAt))}</td>
        <td class="px-3 py-2 text-center whitespace-nowrap">
            <button type="button" onclick="insOpenCustomer('${folder.id}')" title="${L('Open insurance calendar', 'فتح تقويم التأمين')}" class="text-sky-500 hover:bg-sky-50 dark:hover:bg-slate-800 rounded-lg px-2 py-1"><i class="fa-regular fa-calendar-days"></i></button>
            ${isAdmin ? `<button type="button" onclick="deleteCustomerFolder('${folder.id}')" title="${L('Delete folder', 'حذف الملف')}" class="text-red-500 hover:bg-red-50 dark:hover:bg-slate-800 rounded-lg px-2 py-1"><i class="fa-solid fa-trash-can"></i></button>` : ''}
        </td>
    </tr>`;
}

function renderCustomerFolders() {
    const section = document.getElementById('customerIntakeSection');
    const list = document.getElementById('customerFoldersList');
    if (!section || !list) return;
    const allowed = canImportCustomers();
    section.classList.toggle('hidden', !allowed);
    if (!allowed) return;

    state.customerFolders = loadCustomerFolders();
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    state.users = JSON.parse(localStorage.getItem('ca_users')) || state.users;
    syncCustomerLogSources();

    const head = document.getElementById('customerIntakeHead');
    if (head) {
        head.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-3 w-full">
            <div class="flex items-center gap-3 min-w-0">
                <span class="w-10 h-10 rounded-xl bg-sky-100 text-sky-600 dark:bg-sky-950 dark:text-sky-400 flex items-center justify-center text-lg shrink-0"><i class="fa-solid fa-folder-closed"></i></span>
                <div class="min-w-0">
                    <h3 class="font-bold text-sm">${L('Customer Folders', 'ملفات العملاء')}</h3>
                    <p class="text-[11px] text-slate-400 mt-0.5">${L('Open to view registered Cooling Art and Arabi customers.', 'افتح لعرض ملفات عملاء كولينج آرت وعربي.')}</p>
                </div>
            </div>
            <div class="flex items-center gap-3 shrink-0">
                <span class="inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-400">
                    <span id="customerFoldersCount">0</span> ${L('folders', 'ملف')}
                </span>
                <i class="fa-solid fa-chevron-down text-slate-400 customer-folder-chevron" aria-hidden="true"></i>
            </div>
        </div>`;
    }

    const res = intakeLastResult;
    const resultBox = document.getElementById('intakeResult');
    if (resultBox) {
        resultBox.classList.toggle('hidden', !res);
        if (res) {
            resultBox.innerHTML = `
            <i class="fa-solid fa-file-excel text-emerald-500 me-1"></i><span dir="auto" class="font-bold">${escapeHtml(res.file)}</span> —
            ${L('new rows', 'صفوف جديدة')} <b class="text-emerald-500">${res.added}</b>
            · ${L('new customers', 'عملاء جدد')} <b class="text-sky-500">${res.newCustomers}</b>
            ${res.repeated ? ` · ${L('already imported (skipped)', 'مستوردة سابقاً (تم تخطيها)')} <b class="text-amber-500">${res.repeated}</b>` : ''}
            ${res.invalid ? ` · ${L('rows skipped (missing name / issue)', 'صفوف متخطاة (بدون اسم / عطل)')} <b class="text-red-500">${res.invalid}</b>` : ''}`;
        }
    }

    const searchBox = document.getElementById('folderSearch');
    if (searchBox) searchBox.placeholder = L('Search folders by name, phone or issue...', 'ابحث في الملفات بالاسم أو الهاتف أو العطل...');
    const term = searchBox ? normalizeIntakeText(searchBox.value) : '';
    const termDigits = searchBox ? toAsciiDigits(searchBox.value).replace(/\D/g, '') : '';
    const termNoZero = termDigits.replace(/^0+/, ''); // 010658... also finds +2010658... and 10658...

    const lastActivity = f => Math.max(new Date(f.createdAt || 0).getTime(), ...(f.history || []).map(h => new Date(h.at || 0).getTime()));
    // Filter a copy so a mixed customer keeps their AC history in storage.
    let displayedFolders = state.customerFolders;
    if (nonAcView()) {
        const taskIds = new Set(state.tasks.map(t => t.id));
        const folderIds = new Set(state.tasks.map(t => t.folderId).filter(Boolean));
        const accounts = new Set(state.orders.map(o => o.username).filter(Boolean));
        displayedFolders = displayedFolders.filter(f => folderIds.has(f.id) || accounts.has(findProfileForFolder(f)?.username))
            .map(f => ({ ...f, insurance: null, history: (f.history || []).filter(h => taskIds.has(h.taskId)) }));
    }
    const tabsBox = document.getElementById('folderSourceTabs');
    if (tabsBox) {
        const countOf = k => displayedFolders.filter(f => folderVisibleToViewer(f) && (k === 'all' || folderOrigins(f)[k])).length;
        tabsBox.innerHTML = [['all', L('All', 'الكل')], ['ours', L('Our customers', 'عملاؤنا')], ...(canUseArabi() ? [['arabi', L('Arabi', 'عربي')]] : [])]
            .map(([k, label]) => `<button type="button" onclick="setFolderSource('${k}')" class="cs-tab ${folderSourceFilter === k ? 'active' : ''}">${label}<span class="cs-tab-count">${countOf(k)}</span></button>`).join('');
    }

    if (folderSourceFilter === 'arabi' && !canUseArabi()) folderSourceFilter = 'all';
    const folders = displayedFolders
        .filter(folderVisibleToViewer)
        .filter(f => folderSourceFilter === 'all' || folderOrigins(f)[folderSourceFilter])
        .filter(f => {
            if (!term) return true;
            const text = normalizeIntakeText([f.name, ...(f.history || []).map(h => h.issue)].join(' '));
            if (text.includes(term)) return true;
            const phone = toAsciiDigits(f.phone).replace(/\D/g, ''); // full number, not the trimmed 10-digit key
            return (termDigits.length >= 3 && phone.includes(termDigits)) || (termNoZero.length >= 3 && phone.includes(termNoZero));
        })
        .sort((a, b) => lastActivity(b) - lastActivity(a));

    const count = document.getElementById('customerFoldersCount');
    if (count) count.textContent = folders.length;
    list.innerHTML = folders.length
        ? `<table class="w-full text-start border-collapse text-[11px]">
            <thead class="sticky top-0 z-10"><tr class="bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-slate-400 font-bold uppercase text-[10px]">
                <th class="px-3 py-2 text-start">${L('Customer', 'العميل')}</th><th class="px-3 py-2 text-start">${L('Phone', 'الهاتف')}</th>
                <th class="px-3 py-2 text-start">${L('Source', 'المصدر')}</th><th class="px-3 py-2 text-start">${L('Insurance', 'التأمين')}</th><th class="px-3 py-2 text-start">${L('Customer since', 'عميل منذ')}</th><th class="px-3 py-2"></th>
            </tr></thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800">${folders.map(buildIntakeFolderHtml).join('')}</tbody></table>`
        : `<p class="text-center p-6 text-slate-400 font-bold text-xs">${L('No customer folders yet.', 'لا توجد ملفات عملاء بعد.')}</p>`;
}

// ================= ARABI EXTRACTION (Excel sheet -> table + tasks) =================
// Each row of the sheet becomes one task (source 'arabi'). Because they are normal tasks they
// are assigned, accepted and finished like any other, and they feed every dashboard counter.
// Exact exported headers and common old/Arabic aliases. 14-column sheets may also
// have no header; 4-column historical Arabi files still work as before.
const ARABI_HEADERS = {
    orderId: /^(order\s*(id|ref|number|no\.?|#)|رقم\s*(ال)?(طلب|اوردر)|كود\s*الطلب)$/i,
    name: /^(customer\s*name|client\s*name|name|اسم\s*(ال)?عميل|الاسم|اسم)$/i,
    building: /^(building\s*(number|no\.?|#)?|bldg|رقم\s*(العقار|العمارة|المبنى)|العمارة|المبنى)$/i,
    areaCode: /^(area\s*code|areacode|كود\s*(ال)?منطقة|رمز\s*(ال)?منطقة)$/i,
    address: /^(address|location|street|العنوان|عنوان|المنطقة)$/i,
    productType: /^(appliance(?:\s*type)?|نوع\s*الجهاز|product\s*type|product|نوع\s*(ال)?منتج|نوع\s*الجهاز)$/i,
    fix: /^(customer\s*complain(t)?|customer\s*issue|complain(t)?|fix|repair|problem|issue|fault|service|شكوى\s*(ال)?عميل|الشكوى|العطل|عطل|المشكلة|مشكلة|الصيانة)$/i,
    date: /^(date|request\s*date|created\s*(at|date)|التاريخ|تاريخ\s*الطلب)$/i,
    officeNotes: /^(office\s*notes?|ملاحظات\s*المكتب|ملاحظات\s*الإدارة)$/i,
    callCenterNotes: /^(call\s*center\s*notes?|notes?|ملاحظات\s*(ال)?كول\s*سنتر|ملاحظات\s*خدمة\s*العملاء|ملاحظات)$/i,
    servicesType: /^(services?\s*type|service\s*category|نوع\s*الخدمة)$/i,
    hasIssue: /^(has\s*issue|issue\s*remains|هل\s*(توجد|يوجد)\s*مشكلة|يوجد\s*عطل)$/i,
    sapNumber: /^(sap\s*(number|no\.?|#|id)?|رقم\s*sap|رقم\s*ساب)$/i,
    reportingEntity: /^(reporting\s*entity|reporting\s*party|الجهة\s*المبلغة|جهة\s*الإبلاغ)$/i,
    assigned: /^(technician\s*assigned|assigned\s*technician|technician|الفني\s*المكلف|الفني\s*المعين|الفني)$/i,
    phone: /^(phone|mobile|tel|bridge|بريدج|whats(app)?|هاتف|موبايل|تليفون|رقم\s*(الهاتف|الموبايل))$/i
};
const ARABI_SCHEMA_ORDER = [
    'orderId', 'name', 'building', 'address', 'areaCode', 'productType', 'fix', 'date',
    'officeNotes', 'callCenterNotes', 'servicesType', 'hasIssue', 'sapNumber', 'reportingEntity', 'assigned'
];
function cleanArabiPhone(value) {
    const raw = String(value || '').trim();
    const digits = toAsciiDigits(raw).replace(/\D/g, '');
    if (digits.length === 10 && digits[0] === '1') return '0' + digits;
    return raw;
}
function parseArabiRows(matrix) {
    const rows = matrix
        .map(r => r.map(c => String(c === null || c === undefined ? '' : c).trim()))
        .filter(r => r.some(Boolean));
    if (!rows.length) return [];

    const map = {};
    rows[0].forEach((cell, i) => {
        const header = cell.replace(/\s+/g, ' ').trim();
        for (const [key, rx] of Object.entries(ARABI_HEADERS)) {
            if (map[key] === undefined && rx.test(header)) { map[key] = i; break; }
        }
    });
    const recognizedHeader = Object.keys(map).length >= 2 &&
        (map.name !== undefined || map.orderId !== undefined || map.fix !== undefined);
    let body = rows;
    if (recognizedHeader) {
        body = rows.slice(1);
    } else {
        Object.keys(map).forEach(k => delete map[k]);
        // 15 columns = with Area Code; 14 = older sheet without it; 13 = older still, without Building Number
        const noArea = ARABI_SCHEMA_ORDER.filter(k => k !== 'areaCode');
        const order = rows[0].length >= 15 ? ARABI_SCHEMA_ORDER : rows[0].length === 14 ? noArea : rows[0].length === 13 ? noArea.filter(k => k !== 'building') :
            rows[0].length >= 4 ? ['name', 'phone', 'address', 'fix'] : ['name', 'address', 'fix'];
        order.forEach((key, i) => { map[key] = i; });
    }
    const pick = (r, key) => (map[key] === undefined ? '' : cleanArabicText(r[map[key]] || ''));
    return body.map(r => ({
        orderId: pick(r, 'orderId'), name: pick(r, 'name'), phone: cleanArabiPhone(pick(r, 'phone')),
        building: pick(r, 'building'), address: pick(r, 'address'), areaCode: pick(r, 'areaCode'), productType: pick(r, 'productType'),
        fix: pick(r, 'fix'), date: pick(r, 'date'), officeNotes: pick(r, 'officeNotes'),
        callCenterNotes: pick(r, 'callCenterNotes'), servicesType: pick(r, 'servicesType'),
        hasIssue: pick(r, 'hasIssue'), sapNumber: pick(r, 'sapNumber'),
        reportingEntity: pick(r, 'reportingEntity'), assigned: pick(r, 'assigned')
    }));
}

// Stable Order ID is authoritative: two requests with same name/address/complaint
// but DIFFERENT IDs are separate jobs. Old 4-column sheets keep content dedupe.
function arabiKey(r) {
    if (String(r.orderId || '').trim()) return 'id:' + normalizeIntakeText(r.orderId);
    return 'legacy:' + [r.name, r.address, r.fix].map(normalizeIntakeText).join('|') + applianceKeySuffix(r);
}
const arabiTaskKey = t => arabiKey({ appliance: applianceOf(t), orderId: t.arabiOrderId, name: t.customerName, address: t.arabiAddress !== undefined ? t.arabiAddress : t.address, fix: t.fix });

// Removes copies of the same row that are still untouched (open + unassigned); keeps the one that has a phone.
function dedupeArabiTasks() {
    const seen = new Map();
    const drop = new Set();
    state.tasks.filter(t => t.source === 'arabi' && !t.parentTaskId).forEach(t => {
        const k = arabiTaskKey(t);
        const first = seen.get(k);
        if (!first) { seen.set(k, t); return; }
        const untouched = x => x.status === 'Open' && !x.assignedTo && !x.assistantTo;
        if (!untouched(t) && !untouched(first)) return;
        // keep a worked-on row, else the one with the longer phone, else the first
        const keepNew = !untouched(first) ? false : (!untouched(t) || intakePhoneDigits(t.phone).length > intakePhoneDigits(first.phone).length);
        if (keepNew) { drop.add(first.id); seen.set(k, t); } else drop.add(t.id);
    });
    if (!drop.size) return false;
    state.allTasks = state.allTasks.filter(t => !drop.has(t.id));
    saveState();
    return true;
}

async function handleArabiFile(input) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file || !canUseArabi()) return;
    if (typeof XLSX === 'undefined') {
        showToast(L('Excel reader could not load. Check your internet connection and refresh.', 'تعذر تحميل قارئ الإكسل. تأكد من الاتصال بالإنترنت وأعد تحميل الصفحة.'), 'error');
        return;
    }
    let parsed;
    try { parsed = parseArabiRows(await readSheetMatrix(file)); }
    catch (err) {
        showToast(L('That file is not a valid Excel/CSV sheet.', 'هذا الملف ليس ملف إكسل أو CSV صالحاً.'), 'error');
        return;
    }
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;
    const existing = new Set(state.tasks.filter(t => t.source === 'arabi' && !t.parentTaskId).map(arabiTaskKey));
    const existingOrders = new Set(state.orders.map(o => normalizeIntakeText(o.id || '')));
    // Re-uploaded exports of legacy Arabi jobs contain their generated task ID.
    // Match it too: do not treat an already exported legacy request as a new job.
    state.tasks.filter(t => t.source === 'arabi').forEach(t => existingOrders.add(normalizeIntakeText(t.id || '')));
    const ledger = loadImportLedger();
    const imported = new Set(ledger.map(item => item.id));
    const newLedger = [];
    const known = buildKnownImportRows();
    const usedIds = new Set([...state.allTasks.map(t => t.id), ...removedArabiIds()]);
    const batch = Date.now();
    const now = new Date();
    let added = 0, duplicates = 0, invalid = 0;
    const created = [];

    parsed.forEach((r, i) => {
        if (nonAcView() && !isNonAcAppliance(r)) return;
        if (!r.fix || !(r.name || r.address)) { invalid++; return; }
        const key = arabiKey(r);
        // The combined Excel export also includes regular customer orders. Never
        // re-create those as Arabi jobs when that file is uploaded.
        if (existing.has(key) || known.isKnown(r) || (r.orderId && existingOrders.has(normalizeIntakeText(r.orderId)))) {
            duplicates++;
            return; // Re-upload NEVER overwrites or resets an existing task.
        }
        existing.add(key);
        known.add(r);
        const repeat = imported.has('arabi:' + key) || imported.has('removed-arabi:' + r.orderId);
        if (!repeat) newLedger.push({ id: 'arabi:' + key });
        let id = createDateBasedId('TSK');
        while (usedIds.has(id)) id = createDateBasedId('TSK');
        usedIds.add(id);
        const assignedUser = !repeat && r.assigned && state.users.find(u => isPlainTechnician(u) &&
            (normalizeIntakeText(u.username) === normalizeIntakeText(r.assigned) ||
                normalizeIntakeText(u.name) === normalizeIntakeText(r.assigned)));
        const joinedAddress = [r.building, r.address].filter(Boolean).join(' ').trim();
        created.push({
            id, title: r.fix, description: `Customer ${r.name || 'N/A'} — Address: ${joinedAddress || 'N/A'}.`,
            assignedTo: assignedUser ? assignedUser.username : '',
            importedTechnicianAssigned: repeat ? '' : (r.assigned || ''),
            createdBy: 'Arabi Sheet', createdDate: getLocalDateString(now), createdAt: now.toISOString(),
            unassignedSince: now.toISOString(), dueDate: '', priority: 'Normal', status: 'Open',
            orderId: '', orderType: 'Tech Fix Service', phase: 'repair', source: 'arabi',
            appliance: applianceOf(r),
            customerName: r.name, phone: r.phone, address: joinedAddress, areaCode: r.areaCode || '', fix: r.fix,
            notes: r.callCenterNotes || '',
            arabiOrderId: r.orderId, arabiAddress: r.address, buildingNumber: r.building,
            productType: r.productType, arabiDate: r.date, officeNotes: r.officeNotes,
            callCenterNotes: r.callCenterNotes, arabiServiceType: r.servicesType,
            hasIssue: r.hasIssue, sapNumber: r.sapNumber, reportingEntity: r.reportingEntity,
            arabiBatch: batch, arabiRow: i + 1
        });
        added++;
    });

    if (added) {
        state.allTasks = created.concat(state.allTasks);
        saveState();
        saveImportLedger(ledger.concat(newLedger));
        syncCustomerLogSources();
    }
    arabiQuery = ''; arabiFilter = 'all'; arabiStatus = 'all'; arabiPage = 0;
    arabiLastResult = { file: file.name, added, duplicates, invalid };
    renderArabiPage();
    if (getCurrentViewId() === 'admin-dashboard') renderAdminDashboard();
    showToast(added
        ? L(`${added} new Arabi request(s) imported; ${duplicates} existing row(s) skipped.`, `تم استيراد ${added} طلب جديد من عربي وتخطي ${duplicates} صف مكرر.`)
        : L('No new rows were found in that file.', 'لم يتم العثور على صفوف جديدة في الملف.'),
        added ? 'success' : 'info');
}

let arabiLastResult = null;

function getArabiTasks() {
    return state.tasks.filter(t => t.source === 'arabi' && !t.parentTaskId)
        .sort((a, b) => (b.arabiBatch || 0) - (a.arabiBatch || 0) || (a.arabiRow || 0) - (b.arabiRow || 0));
}

// Device caches may contain a job after another device has removed it.
// Remember only the deleted IDs so a new import of the same job is independent.
function removedArabiIds() {
    const prefix = 'removed-arabi:';
    return new Set(loadImportLedger().filter(x => x.id.startsWith(prefix)).map(x => x.id.slice(prefix.length)));
}

function includeArabiHandoffs(tasks, ids) {
    let previous;
    do {
        previous = ids.size;
        tasks.forEach(t => { if (ids.has(t.parentTaskId)) ids.add(t.id); });
    } while (ids.size !== previous);
}

function withoutClearedArabi(key, rows) {
    if (key !== 'ca_tasks' && key !== 'ca_customer_folders') return rows;
    const removed = removedArabiIds();
    if (!removed.size) return rows;
    if (key === 'ca_tasks') {
        // Include handoffs made by a device that had not seen the deletion.
        includeArabiHandoffs(rows, removed);
        const kept = rows.filter(t => !(t.source === 'arabi' || t.parentTaskId) || !removed.has(t.id));
        return kept.length === rows.length ? rows : kept;
    }
    let changed = false;
    const kept = [];
    for (const f of rows) {
        const old = f.history || [];
        const history = old.filter(h => !removed.has(h.taskId));
        if (history.length === old.length) { kept.push(f); continue; }
        changed = true;
        const stillArabi = history.some(h => h.file === 'Arabi Sheet');
        const tags = (f.tags || []).filter(tag => tag !== 'arabi' || stillArabi);
        if (!history.length && !tags.length && f.source === 'arabi' && !f.insurance) continue;
        kept.push({ ...f, history, tags, source: f.source === 'arabi' && tags.includes('ours') && !stillArabi ? 'account' : f.source });
    }
    return changed ? kept : rows;
}

function removeArabiJobs(rootId) {
    if (!canUseArabi()) return;
    const tasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    const selected = tasks.filter(t => (!nonAcView() || isNonAcAppliance(t)) && t.source === 'arabi' && (!rootId || t.id === rootId));
    if (!selected.length) return;
    const ids = new Set(selected.map(t => t.id));
    includeArabiHandoffs(tasks, ids);
    const ledger = new Map(loadImportLedger().map(entry => [entry.id, entry]));
    const remember = id => ledger.set(id, { id });
    ids.forEach(id => remember('removed-arabi:' + id));
    selected.filter(t => !t.parentTaskId).forEach(t => remember('arabi:' + arabiTaskKey(t)));
    saveImportLedger([...ledger.values()]);
    state.allTasks = withoutClearedArabi('ca_tasks', tasks);
    state.customerFolders = withoutClearedArabi('ca_customer_folders', loadCustomerFolders());
    localStorage.setItem('ca_tasks', JSON.stringify(state.allTasks));
    localStorage.setItem('ca_customer_folders', JSON.stringify(state.customerFolders));
    arabiLastResult = null;
    if (!rootId) { arabiQuery = ''; arabiFilter = 'all'; arabiStatus = 'all'; arabiPage = 0; }
    renderArabiPage();
    if (getCurrentViewId() === 'admin-dashboard') renderAdminDashboard();
}

function deleteArabiRow(id) {
    if (!id || !canUseArabi()) return;
    if (confirm(L('Delete this request and all its assignments?', 'حذف هذا الطلب وكل تكليفاته؟'))) removeArabiJobs(id);
}

function clearArabiRows() {
    if (!canUseArabi()) return;
    if (confirm(L('Delete all Arabi requests, including completed jobs, handoffs and assignments? Reuploaded jobs will need new assignments.',
        'حذف جميع طلبات العربي، بما فيها المكتملة والتحويلات والتكليفات؟ عند رفعها مرة أخرى ستحتاج إلى تعيين الفريق من جديد.'))) removeArabiJobs();
}

let arabiStatus = 'all', arabiPage = 0;
let arabiQuery = '';
let arabiFilter = 'all';

function renderArabiPage() {
    const box = document.getElementById('arabiPageBody');
    if (!box) return;
    state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
    dedupeArabiTasks();
    if (!availableAppliances().includes(arabiFilter)) arabiFilter = 'all';
    const rows = getArabiTasks();
    const res = arabiLastResult;

    const resultLine = res ? `
        <p class="text-xs font-bold text-slate-600 dark:text-slate-300">
            <i class="fa-solid fa-file-excel text-emerald-500 me-1"></i>${escapeHtml(res.file)} —
            ${L('extracted', 'تم استخراج')} <span class="text-emerald-500">${res.added}</span>
            ${res.duplicates ? ` · ${L('duplicates skipped', 'مكرر تم تخطيه')} <span class="text-amber-500">${res.duplicates}</span>` : ''}
            ${res.invalid ? ` · ${L('rows skipped (missing fix / name)', 'صفوف متخطاة (بدون عطل / اسم)')} <span class="text-red-500">${res.invalid}</span>` : ''}
        </p>` : '';

    box.innerHTML = `
        <div class="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-4">
            <div>
                <h1 class="font-bold text-xl">${L('Arabi service requests', 'طلبات صيانة العربي')}</h1>
                <p class="text-slate-500 mt-1">${L('Upload Excel or CSV. Only new requests are added.', 'ارفع ملف إكسل أو CSV. تُضاف الطلبات الجديدة فقط.')}</p>
            </div>
            <div class="flex flex-wrap items-center gap-3">
                <label class="inline-flex items-center gap-2 px-5 py-3 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl text-xs cursor-pointer transition shadow-sm">
                    <i class="fa-solid fa-file-arrow-up"></i> ${L('Upload Excel sheet', 'رفع ملف إكسل')}
                    <input type="file" accept=".xlsx,.xls,.csv" class="hidden" onchange="handleArabiFile(this)">
                </label>
                <button type="button" onclick="navigateTo('admin-dashboard')" class="inline-flex items-center gap-2 px-5 py-3 bg-slate-100 dark:bg-slate-800 hover:bg-sky-100 dark:hover:bg-slate-700 font-bold rounded-xl text-xs transition">
                    <i class="fa-solid fa-table-columns"></i> ${L('Open Dashboard', 'فتح لوحة التحكم')}
                </button>
                ${rows.length ? `<button type="button" onclick="clearArabiRows()" class="inline-flex items-center gap-2 px-5 py-3 text-red-500 hover:bg-red-50 dark:hover:bg-slate-800 font-bold rounded-xl text-xs transition"><i class="fa-solid fa-trash-can"></i> ${L('Clear all', 'حذف الكل')}</button>` : ''}
            </div>
            ${resultLine}
        </div>
        <div class="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm">
            <div class="p-5 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
                <h3 class="font-bold text-sm">${L('Imported requests', 'الطلبات المستوردة')}</h3>
                <span id="arabiCount" class="text-xs font-bold text-sky-600"></span>
            </div>
            <div class="p-4 flex flex-wrap items-center gap-3">
                <input type="search" value="${escapeHtml(arabiQuery)}" oninput="arabiQuery=this.value;arabiPage=0;renderArabiCards()"
                    aria-label="${L('Search requests','بحث في الطلبات')}" placeholder="${L('Search customer, phone, order, area, issue or team…','ابحث بالاسم أو الهاتف أو الطلب أو المنطقة أو العطل أو الفريق…')}"
                    class="min-w-0 w-full sm:flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-4 py-3 text-sm">
                <select aria-label="${L('Appliance','الجهاز')}" id="arabiAppliance" onchange="arabiFilter=this.value;arabiPage=0;renderArabiCards()"
                    class="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-3 text-xs font-bold">
                    <option value="all">${L('All appliances','كل الأجهزة')}</option>
                    ${availableAppliances().map(k => `<option value="${k}" ${arabiFilter === k ? 'selected' : ''}>${applianceLabel(k)}</option>`).join('')}
                </select>
            </div>
            <div id="sheetTabs" class="sheet-tabs"></div><div id="arabiCards"></div>
        </div>`;
    renderArabiCards(rows);
}

function renderArabiCards(rows = getArabiTasks()) {
    const box = document.getElementById('arabiCards');
    if (!box || !canUseArabi()) return;
    const query = normalizeIntakeText(arabiQuery);
    const names = new Map(state.users.map(u => [u.username, u.name || u.username]));
    const name = username => names.get(username) || username || '';
    const current = new Map();
    // Index the handoffs once per render, including multi-step workshop jobs.
    const byId = new Map(state.tasks.map(t => [t.id, t]));
    for (const t of state.tasks) {
        if (t.source !== 'arabi') continue;
        let root = t;
        for (let i = 0; i < 12 && byId.has(root.parentTaskId); i++) root = byId.get(root.parentTaskId);
        const old = current.get(root.id);
        if (!old || (old.status === 'Done' && (t.status !== 'Done' || String(t.createdAt) > String(old.createdAt)))) current.set(root.id, t);
    }
    const matching = rows.filter(t => {
        if (arabiFilter !== 'all' && applianceOf(t) !== arabiFilter) return false;
        if (!query) return true;
        const job = current.get(t.id) || t;
        return normalizeIntakeText([t.customerName, t.phone, t.address, t.areaCode, t.id, t.arabiOrderId, t.sapNumber,
            t.fix, t.notes, t.officeNotes, job.assignedTo, job.assistantTo, name(job.assignedTo), name(job.assistantTo),
            applianceLabel(applianceOf(t))].join(' ')).includes(query);
    });
    const stages = {
        all: L('All', 'الكل'), unassigned: L('Unassigned', 'غير مسند'), assigned: L('Assigned','مسند'),
        active: L('In progress','قيد التنفيذ'), delayed: L('Delayed','مؤجل'), returned: L('Returned','عائد'), done: L('Done','مكتمل')
    };
    const stageOf = job => getDelayState(job) || (job.status === 'Done' ? 'done' :
        job.status === 'In Progress' ? 'active' : isTaskUnassigned(job) ? 'unassigned' : 'assigned');
    const counts = { all: matching.length };
    const visible = matching.filter(t => {
        const stage = stageOf(current.get(t.id) || t);
        counts[stage] = (counts[stage] || 0) + 1;
        return arabiStatus === 'all' || stage === arabiStatus;
    });
    document.getElementById('sheetTabs').innerHTML = Object.entries(stages).map(([key, title]) =>
        `<button type="button" aria-pressed="${key === arabiStatus}" onclick="arabiStatus='${key}';arabiPage=0;renderArabiCards()">${title} <b>${counts[key] || 0}</b></button>`).join('');
    document.getElementById('arabiCount').textContent = visible.length + ' / ' + rows.length;
    if (!visible.length) {
        box.innerHTML = `<p class="p-8 text-center text-slate-500">${rows.length ? L('No matching requests.','لا توجد طلبات مطابقة.') : L('Upload a sheet to see requests here.','ارفع ملفاً لعرض الطلبات هنا.')}</p>`;
        return;
    }
    const size = 25;
    const pages = Math.ceil(visible.length / size);
    arabiPage = Math.min(Math.max(0, arabiPage), pages - 1);
    const labels = [L('Order','الطلب'), L('Customer & address','العميل والعنوان'), L('Appliance & issue','الجهاز والعطل'),
        L('Team','الفريق'), L('Status','الحالة'), L('Actions','إجراءات')];
    const rowsHtml = visible.slice(arabiPage * size, (arabiPage + 1) * size).map(t => {
        const job = current.get(t.id) || t;
        const stage = stageOf(job);
        const detail = `openArabiRequestDetailsModal('${t.id}')`;
        return `<tr>
            <td class="sheet-order"><button type="button" dir="ltr" onclick="${detail}">${escapeHtml(t.arabiOrderId || acId(t.id))}</button>
                <small>${escapeHtml(t.arabiDate || t.createdDate || '')}</small></td>
            <td class="sheet-customer"><strong dir="auto">${escapeHtml(t.customerName || '—')}</strong>
                ${t.phone ? `<bdi dir="ltr">${escapeHtml(t.phone)}</bdi>` : ''}
                <small dir="auto">${escapeHtml(t.address || '—')}</small>
                ${t.areaCode ? `<small>${L('Area','المنطقة')} · ${escapeHtml(t.areaCode)}</small>` : ''}</td>
            <td class="sheet-issue"><span class="sheet-type">${applianceLabel(applianceOf(t))}</span>
                <strong dir="auto">${escapeHtml(t.fix || t.title)}</strong>
                ${t.callCenterNotes ? `<small dir="auto">${escapeHtml(t.callCenterNotes)}</small>` : ''}</td>
            <td class="sheet-team"><small>${L('Technician','الفني')}</small>${escapeHtml(name(job.assignedTo) || '—')}
                <small>${L('Helper','المساعد')}</small>${escapeHtml(name(job.assistantTo) || '—')}</td>
            <td class="sheet-status"><span class="sheet-pill" data-stage="${stage}">${stages[stage]}</span>
                <small>${escapeHtml(getPhaseLabel(getTaskPhase(job)))}</small></td>
            <td class="sheet-actions"><button type="button" onclick="${detail}">${L('Details','التفاصيل')}</button>
                <button type="button" aria-label="${L('Delete request','حذف الطلب')}" onclick="deleteArabiRow('${t.id}')"><i class="fa-solid fa-trash-can"></i></button></td>
        </tr>`;
    }).join('');
    box.innerHTML = `<div class="sheet-scroll"><table class="sheet-table"><thead><tr>${labels.map(label => `<th scope="col">${label}</th>`).join('')}</tr></thead>
        <tbody>${rowsHtml}</tbody></table></div>
        ${pages > 1 ? `<div class="sheet-pages">
            <button type="button" ${arabiPage ? '' : 'disabled'} onclick="arabiPage--;renderArabiCards()">${L('Previous','السابق')}</button>
            <bdi>${arabiPage+1} / ${pages}</bdi>
            <button type="button" ${arabiPage+1 === pages ? 'disabled' : ''} onclick="arabiPage++;renderArabiCards()">${L('Next','التالي')}</button>
        </div>` : ''}`;
}

// ================= LIVE LOCATIONS (technicians + assistants -> Map page) =================
// Every technician / assistant device sends its position (about every 20-60 seconds) to the
// shared key 'ca_live_locations': [{ id: username, lat, lng, accuracy, at }]. The Map page
// (Admin + Customer Services) shows them next to the open tasks and ranks who is nearest.
const LIVE_LOCATIONS_KEY = 'ca_live_locations';
const LOCATION_LIVE_MS = 2 * 60 * 1000;        // newer than this = "Live"
const LOCATION_OFFLINE_MS = 30 * 60 * 1000;    // older than this = treated as not sharing
const LOCATION_WRITE_MIN_MS = 20 * 1000;       // at most one update per 20 s while moving
const LOCATION_HEARTBEAT_MS = 60 * 1000;       // standing still: one update per minute
const locShare = { watchId: null, user: null, lastWriteAt: 0, lastPos: null, status: 'off' };
// status: off | ready | starting | on | paused | blocked | error | unsupported

function readLiveLocations() {
    try {
        const list = JSON.parse(localStorage.getItem(LIVE_LOCATIONS_KEY));
        return Array.isArray(list) ? list.filter(l => l && l.id) : [];
    } catch (e) { return []; }
}

function writeLiveLocations(list) {
    localStorage.setItem(LIVE_LOCATIONS_KEY, JSON.stringify(list));
}

function distanceKm(a, b) {
    const rad = x => x * Math.PI / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(h));
}

function formatAgo(iso) {
    const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
    if (mins < 1) return L('just now', 'الآن');
    if (mins < 60) return L(`${mins} min ago`, `منذ ${mins} دقيقة`);
    const hours = Math.round(mins / 60);
    return L(`${hours} h ago`, `منذ ${hours} ساعة`);
}

// Location sharing can no longer be paused: it is on for the whole session until the technician logs out.
function isLocationSharingPaused(username) {
    try { localStorage.removeItem('ca_share_loc_off_' + username); } catch (e) {}
    return false;
}

// ---- worker side ----
function beginLocationWatch() {
    const me = state.currentUser;
    if (!me || me.role !== 'technician' || isLocationSharingPaused(me.username)) return;
    if (locShare.watchId !== null) return;
    locShare.user = me.username;
    locShare.watchId = navigator.geolocation.watchPosition(onMyPosition, onMyPositionError,
        { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
    // keep the position fresh even while standing still
    if (!locShare.timer) locShare.timer = setInterval(() => {
        if (locShare.status !== 'on' || !state.currentUser || state.currentUser.username !== locShare.user) return;
        navigator.geolocation.getCurrentPosition(onMyPosition, err => { if (err && err.code === 1) onMyPositionError(err); },
            { enableHighAccuracy: false, maximumAge: 30000, timeout: 20000 });
    }, 45000);
}

// Technicians are always tracked: location turns on automatically at login and cannot be disabled until logout.
function locationPermissionWatch() {
    if (locShare.permBound || !navigator.permissions || !navigator.permissions.query) return;
    locShare.permBound = true;
    navigator.permissions.query({ name: 'geolocation' }).then(p => {
        p.onchange = () => {
            const me = state.currentUser;
            if (!me || me.role !== 'technician') return;
            if (p.state === 'denied') { stopLocationWatch(); locShare.status = 'blocked'; renderLocationShareControl(); }
            else if (p.state === 'granted' && locShare.status !== 'on') requestLocationNow();
        };
    }).catch(() => {});
}

function requestLocationNow() {
    const me = state.currentUser;
    if (!me || me.role !== 'technician') return;
    locShare.user = me.username;
    if (!navigator.geolocation || !window.isSecureContext) {
        locShare.status = 'unsupported';
        renderLocationShareControl();
        return;
    }
    stopLocationWatch();
    locShare.status = 'starting';
    renderLocationShareControl();
    navigator.geolocation.getCurrentPosition(pos => {
        if (!state.currentUser || state.currentUser.username !== me.username) return;
        onMyPosition(pos);
        beginLocationWatch();
    }, onMyPositionError, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
}

function startLocationSharing() {
    const me = state.currentUser;
    if (!me || me.role !== 'technician') return;
    isLocationSharingPaused(me.username); // clears any old "paused" flag
    locationPermissionWatch();
    if (locShare.user === me.username && ['on', 'starting', 'blocked', 'error', 'unsupported'].includes(locShare.status)) {
        renderLocationShareControl();
        return;
    }
    requestLocationNow();
}

function enableLocationSharing() { requestLocationNow(); }

function stopLocationWatch() {
    if (locShare.watchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(locShare.watchId);
    locShare.watchId = null;
    if (locShare.timer) { clearInterval(locShare.timer); locShare.timer = null; }
}

// Only called on logout: stops tracking and removes the technician from the map.
function stopLocationSharing() {
    const id = locShare.user;
    stopLocationWatch();
    if (id) writeLiveLocations(readLiveLocations().filter(l => l.id !== id));
    locShare.user = null;
    locShare.status = 'off';
    locShare.lastWriteAt = 0;
    locShare.lastPos = null;
    renderLocationShareControl();
}

function onMyPosition(pos) {
    const me = state.currentUser;
    if (!me || me.username !== locShare.user) return;
    const here = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    const now = Date.now();
    const movedMeters = locShare.lastPos ? distanceKm(locShare.lastPos, here) * 1000 : Infinity;
    const sinceWrite = now - locShare.lastWriteAt;
    const wasOn = locShare.status === 'on';
    locShare.status = 'on';

    const moving = sinceWrite >= LOCATION_WRITE_MIN_MS && movedMeters >= 15;
    if (moving || sinceWrite >= LOCATION_HEARTBEAT_MS) {
        locShare.lastWriteAt = now;
        locShare.lastPos = here;
        const entry = { id: me.username, lat: here.lat, lng: here.lng, accuracy: Math.round(pos.coords.accuracy || 0), at: new Date(now).toISOString() };
        writeLiveLocations(readLiveLocations().filter(l => l.id !== me.username).concat(entry));
    }
    if (!wasOn) renderLocationShareControl();
}

function onMyPositionError(err) {
    if (err && err.code === 1) {            // permission denied
        stopLocationWatch();
        locShare.status = 'blocked';
    } else if (locShare.status !== 'on') {  // GPS unavailable / timed out; show a retry option
        stopLocationWatch();
        locShare.status = 'error';
    }
    renderLocationShareControl();
}

// Kept for compatibility: pausing is no longer possible, so this always (re)starts sharing.
function setLocationSharingPaused() { requestLocationNow(); }

function retryLocationSharing() { requestLocationNow(); }

// The small status card at the top of the technician's Home.
function renderLocationShareControl() {
    const box = document.getElementById('techLocationBox');
    const isTech = !!state.currentUser && state.currentUser.role === 'technician';
    if (box) {
        if (!isTech) box.innerHTML = '';
        else {
            const on = locShare.status === 'on';
            box.innerHTML = `
            <div class="rounded-2xl border ${on ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900' : 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-900'} px-4 py-3 flex items-center gap-2.5 text-xs font-bold">
                ${on ? '<span class="loc-live-dot"></span>' : '<i class="fa-solid fa-spinner fa-spin text-amber-600"></i>'}
                <span>${on
                    ? L('Live location is on. It stays on until you log out.', 'موقعك المباشر يعمل ويبقى مفعلاً حتى تسجيل الخروج.')
                    : L('Waiting for your location…', 'بانتظار موقعك…')}</span>
            </div>`;
        }
    }
    updateLocationGate(isTech);
}

// Full-screen lock: a technician cannot use the app while location is off or blocked. Only "Turn on" or "Log out" are possible.
function updateLocationGate(isTech) {
    let gate = document.getElementById('techLocationGate');
    const need = isTech && locShare.status !== 'on';
    if (!need) {
        if (gate) gate.remove();
        document.body.classList.remove('loc-gated');
        return;
    }
    if (!gate) { gate = document.createElement('div'); gate.id = 'techLocationGate'; document.body.appendChild(gate); }
    document.body.classList.add('loc-gated');
    const st = locShare.status;
    const waiting = st === 'starting' || st === 'off' || st === 'ready' || st === 'paused';
    let title, text;
    if (waiting) {
        title = L('Turning on your location…', 'جارٍ تفعيل موقعك…');
        text = L('Allow location access when your browser asks. Location must stay on while you are logged in.', 'اسمح بالوصول للموقع عندما يطلب المتصفح ذلك. يجب أن يبقى الموقع مفعلاً طوال تسجيل دخولك.');
    } else if (st === 'blocked') {
        title = L('Location is blocked', 'الموقع محظور');
        text = L('Allow location for this site. Android Chrome: tap the icon beside the address → Site settings → Location → Allow. iPhone Safari: aA → Website Settings → Location → Allow. Then tap Turn on location.',
                 'اسمح بالموقع لهذا الموقع. كروم أندرويد: الرمز بجوار العنوان ← إعدادات الموقع ← الموقع ← سماح. سفاري آيفون: aA ← إعدادات موقع الويب ← الموقع ← سماح. ثم اضغط تفعيل الموقع.');
    } else if (st === 'unsupported') {
        title = L('Secure page required', 'مطلوب اتصال آمن');
        text = L('Open the website over HTTPS directly in Chrome or Safari (not an in-app preview).', 'افتح الموقع عبر HTTPS مباشرة في Chrome أو Safari وليس داخل تطبيق آخر.');
    } else {
        title = L('Could not get your location', 'تعذر تحديد موقعك');
        text = L('Make sure phone Location/GPS is on, then try again.', 'تأكد من تشغيل الموقع/GPS في الهاتف ثم حاول مرة أخرى.');
    }
    gate.innerHTML = `
        <div class="loc-gate-card">
            <div class="loc-gate-icon"><i class="fa-solid ${waiting ? 'fa-location-crosshairs' : 'fa-location-pin-lock'}"></i></div>
            <h2>${title}</h2>
            <p>${text}</p>
            <div class="loc-gate-actions">
                ${waiting ? '' : `<button type="button" class="loc-gate-primary" onclick="enableLocationSharing()"><i class="fa-solid fa-location-arrow"></i> ${L('Turn on location', 'تفعيل الموقع')}</button>`}
                <button type="button" class="loc-gate-secondary" onclick="confirmLogout()"><i class="fa-solid fa-right-from-bracket"></i> ${L('Log out', 'تسجيل الخروج')}</button>
            </div>
        </div>`;
}

// ---- Map page (Admin + Customer Services): just the live position of every technician / assistant ----
let liveMap = null;
let liveMapTiles = null;
const liveMapMarkers = {};
let liveMapFitted = false;

function mapCanSee() {
    return !!state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr');
}

// The map's own look: a real map pin with the worker's data card attached to it.
// Added once from here so no CSS file is needed.
function ensureMapStyles() {
    if (document.getElementById('liveMapStyles')) return;
    const style = document.createElement('style');
    style.id = 'liveMapStyles';
    style.textContent = `
        .lm-marker { position: absolute; left: 0; bottom: 0; transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; cursor: pointer; }
        .lm-card { position: relative; background: #fff; color: #0f172a; border-radius: 14px; padding: 8px 13px; min-width: 120px; max-width: 210px;
                   margin-bottom: 9px; box-shadow: 0 6px 18px rgba(2,6,23,.3); text-align: start; }
        .lm-card::after { content: ''; position: absolute; left: 50%; bottom: -7px; margin-left: -7px; border: 7px solid transparent; border-bottom: 0; border-top-color: #fff; }
        .dark .lm-card { background: #0f172a; color: #f1f5f9; border: 1px solid #334155; }
        .dark .lm-card::after { border-top-color: #0f172a; }
        .lm-name { font-weight: 800; font-size: 12.5px; line-height: 1.35; }
        .lm-job { display: inline-block; margin-top: 4px; padding: 1px 9px; border-radius: 999px; background: var(--lm-c); color: #fff; font-size: 10px; font-weight: 800; }
        .lm-status { margin-top: 5px; display: flex; align-items: center; gap: 6px; font-size: 10.5px; font-weight: 700; color: #94a3b8; }
        .lm-status.live { color: #10b981; }
        .lm-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
        .lm-dropwrap { position: relative; width: 40px; height: 48px; flex-shrink: 0; }
        .lm-drop { position: absolute; top: 0; left: 0; width: 40px; height: 40px; box-sizing: border-box; border-radius: 50% 50% 50% 0; transform: rotate(-45deg);
                   background: var(--lm-c); border: 3px solid #fff; box-shadow: 0 3px 8px rgba(0,0,0,.45); }
        .lm-face { position: absolute; inset: 0; border-radius: 50%; overflow: hidden; transform: rotate(45deg); display: flex; align-items: center; justify-content: center; color: #fff; font-size: 14px; }
        .lm-face img { width: 100%; height: 100%; object-fit: cover; }
        .lm-marker.stale .lm-drop { opacity: .6; }
        .lm-pulse { position: absolute; left: 50%; bottom: -7px; width: 14px; height: 14px; margin-left: -7px; border-radius: 50%; background: var(--lm-ring); animation: lmGround 2s ease-out infinite; }
        .lm-compact .lm-card { min-width: 0; padding: 5px 11px; }
        .lm-compact .lm-job, .lm-compact .lm-status { display: none; }
        .lm-compact .lm-marker:hover .lm-job { display: inline-block; }
        .lm-compact .lm-marker:hover .lm-status { display: flex; }
        @keyframes lmGround { 0% { transform: scale(.4); opacity: .9; } 100% { transform: scale(2.6); opacity: 0; } }
    `;
    document.head.appendChild(style);
}

// Zoomed far out: pins show just the name (hover for details) so cards do not pile up.
function updateMapCompact() {
    if (liveMap) liveMap.getContainer().classList.toggle('lm-compact', liveMap.getZoom() < 14);
}

// One marker = pin + attached card (name, colored job chip, Live / Last seen). The pin's tip is the exact position.
function mapMarkerIcon(worker, color, ring) {
    const u = worker.user;
    const face = u.photo ? `<img src="${escapeHtml(u.photo)}" alt="">` : '<i class="fa-solid fa-user"></i>';
    const status = worker.live
        ? `<div class="lm-status live"><span class="lm-dot"></span>${L('Live', 'مباشر')}</div>`
        : `<div class="lm-status"><span class="lm-dot"></span>${L('Last seen', 'آخر ظهور')} ${escapeHtml(formatAgo(worker.at))}</div>`;
    return Leaflet.divIcon({
        className: '',
        iconSize: [0, 0],
        iconAnchor: [0, 0],
        html: `
        <div class="lm-marker ${worker.live ? 'live' : 'stale'}" style="--lm-c:${color};--lm-ring:${ring}">
            <div class="lm-card">
                <div class="lm-name">${escapeHtml(u.name || u.username)}</div>
                <div class="lm-job">${escapeHtml(getPositionLabel(u))}</div>
                ${status}
            </div>
            <div class="lm-dropwrap">
                ${worker.live ? '<span class="lm-pulse"></span>' : ''}
                <div class="lm-drop"><div class="lm-face">${face}</div></div>
            </div>
        </div>`
    });
}

// Technician-role accounts that have a recent position (older than 30 minutes = not sharing).
function getMapWorkers() {
    const readings = new Map(readLiveLocations().map(l => [l.id, l]));
    return state.users.filter(u => u.role === 'technician').map(u => {
        const r = readings.get(u.username);
        const age = r ? Date.now() - new Date(r.at).getTime() : Infinity;
        return {
            user: u,
            pos: r && age <= LOCATION_OFFLINE_MS ? { lat: Number(r.lat), lng: Number(r.lng) } : null,
            at: r ? r.at : null,
            live: age <= LOCATION_LIVE_MS
        };
    });
}

// Map pictures. Esri's street map needs no key. If its tiles fail to load, the map switches
// to OpenStreetMap's tiles by itself.
const MAP_TILES = {
    esri: {
        url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
        attribution: 'Tiles &copy; Esri'
    },
    osm: {
        url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }
};

function renderMapPage() {
    if (!mapCanSee()) return;
    const canvas = document.getElementById('liveMapCanvas');
    if (!canvas) return;
    if (!window.Leaflet) {
        canvas.innerHTML = `<p class="p-6 text-xs font-bold text-slate-400">${L('The map could not load. Check the internet connection and refresh.', 'تعذر تحميل الخريطة. تحقق من الاتصال بالإنترنت ثم أعد التحميل.')}</p>`;
        return;
    }
    ensureMapStyles();
    if (!liveMap) {
        liveMap = Leaflet.map(canvas).setView([30.0444, 31.2357], 10); // Cairo until someone shares a position
        liveMap.on('zoomend', updateMapCompact);
        let tileErrors = 0;
        let usingFallback = false;
        liveMapTiles = Leaflet.tileLayer(MAP_TILES.esri.url, { maxZoom: 19, attribution: MAP_TILES.esri.attribution }).addTo(liveMap);
        liveMapTiles.on('tileload', () => { tileErrors = 0; });
        liveMapTiles.on('tileerror', () => {
            tileErrors++;
            if (tileErrors >= 4 && !usingFallback) {
                usingFallback = true;
                liveMap.removeLayer(liveMapTiles);
                liveMapTiles = Leaflet.tileLayer(MAP_TILES.osm.url, { maxZoom: 19, attribution: MAP_TILES.osm.attribution, referrerPolicy: 'origin' }).addTo(liveMap);
            }
        });
    }
    setTimeout(() => { if (liveMap) liveMap.invalidateSize(); }, 60);
    refreshLiveMap();
}

// Called on the map page, by the cloud sync when positions change, and every 15 seconds.
function refreshLiveMap() {
    if (!liveMap || !mapCanSee() || getCurrentViewId() !== 'map') return;
    const shown = new Set();
    getMapWorkers().forEach(w => {
        if (!w.pos) return;
        const name = w.user.username;
        shown.add(name);
        const isAssistant = isAssistantUser(w.user);
        const color = isAssistant ? '#10b981' : '#0ea5e9';
        const ring = isAssistant ? 'rgba(16,185,129,.55)' : 'rgba(14,165,233,.55)';
        const icon = mapMarkerIcon(w, color, ring);
        if (liveMapMarkers[name]) {
            liveMapMarkers[name].setLatLng([w.pos.lat, w.pos.lng]);
            liveMapMarkers[name].setIcon(icon);
        } else {
            const marker = Leaflet.marker([w.pos.lat, w.pos.lng], { icon }).addTo(liveMap);
            marker.on('mouseover', () => marker.setZIndexOffset(1000)); // hovered card comes to the front
            marker.on('mouseout', () => marker.setZIndexOffset(0));
            liveMapMarkers[name] = marker;
        }
    });
    Object.keys(liveMapMarkers).forEach(name => {
        if (!shown.has(name)) { liveMap.removeLayer(liveMapMarkers[name]); delete liveMapMarkers[name]; }
    });

    updateMapCompact();
    const empty = document.getElementById('liveMapEmpty');
    if (empty) empty.classList.toggle('hidden', shown.size > 0);
    if (!liveMapFitted && shown.size > 0) {
        liveMap.fitBounds(Object.values(liveMapMarkers).map(m => m.getLatLng()), { padding: [60, 60], maxZoom: 15 });
        liveMapFitted = true;
    }
}

// Keeps "Live / last seen" and the distances fresh while the Map page is open
setInterval(() => { if (typeof refreshLiveMap === 'function') refreshLiveMap(); }, 15000);

// ================= SERVICE AREAS MANAGER (head admin & admin) =================
function canManageAreas() {
    return !!state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'admin');
}

function renderAreasManager() {
    const section = document.getElementById('adminAreasSection');
    if (!section) return;
    section.classList.toggle('hidden', !canManageAreas());
    if (!canManageAreas()) return;

    const list = document.getElementById('adminAreasList');
    if (!list) return;
    if (!state.areas.length) {
        list.innerHTML = `<p class="text-xs text-amber-600 dark:text-amber-400 font-bold">No areas yet — customers cannot book repairs until you add at least one.</p>`;
        return;
    }
    list.innerHTML = state.areas.map((a, i) => `
        <span class="inline-flex items-center gap-2 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-full ps-3 pe-1.5 py-1 text-xs font-semibold">
            ${escapeHtml(a.name)}${a.nameAr ? `<span class="text-slate-400 font-normal" dir="rtl">${escapeHtml(a.nameAr)}</span>` : ''}
            <button type="button" onclick="removeArea(${i})" class="w-5 h-5 rounded-full text-slate-400 hover:text-white hover:bg-red-500 flex items-center justify-center transition" title="Remove area">
                <i class="fa-solid fa-xmark text-[10px]"></i>
            </button>
        </span>
    `).join('');
}

function handleAddAreaSubmit(e) {
    e.preventDefault();
    if (!canManageAreas()) {
        showToast('Only the head admin or an admin can manage service areas.', 'error');
        return;
    }
    const nameInput = document.getElementById('newAreaName');
    const nameArInput = document.getElementById('newAreaNameAr');
    const name = nameInput.value.trim().replace(/\s+/g, ' ');
    const nameAr = nameArInput.value.trim().replace(/\s+/g, ' ');

    if (!name) {
        showToast('Please type the area name.', 'error');
        nameInput.focus();
        return;
    }
    const lower = name.toLowerCase();
    if (lower === OTHER_AREA.toLowerCase() || state.areas.some(a => a.name.toLowerCase() === lower)) {
        showToast(`"${name}" is already in the list.`, 'error');
        nameInput.focus();
        return;
    }

    state.areas.push({ name, nameAr });
    saveState();
    showToast(`Area "${name}" added — customers can pick it right away.`, 'success');
    nameInput.value = '';
    nameArInput.value = '';
    renderAreasManager();
    nameInput.focus();
}

function removeArea(index) {
    if (!canManageAreas()) {
        showToast('Only the head admin or an admin can manage service areas.', 'error');
        return;
    }
    const area = state.areas[index];
    if (!area) return;
    if (!window.confirm(L(`Remove "${area.name}" from the service areas? Past orders keep their saved location.`, `حذف "${area.name}" من مناطق الخدمة؟ الطلبات السابقة تحتفظ بموقعها المحفوظ.`))) return;
    state.areas.splice(index, 1);
    saveState();
    showToast(`Area "${area.name}" removed.`, 'success');
    renderAreasManager();
}

function openArabiRequestDetailsModal(taskId) {
    const task = state.tasks.find(t => t.id === taskId && t.source === 'arabi');
    if (!task || !state.currentUser || !(isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr')) return;
    const order = makeArabiOrder(task);
    const modal = document.getElementById('orderDetailsModal');
    const subtitle = document.getElementById('orderDetailsSubtitle');
    const body = document.getElementById('orderDetailsBody');
    if (subtitle) subtitle.textContent = `${order.arabiOrderId || acId(order.id)} · ${order.date || ''} · ${L('Arabi Customer','عميل عربي')}`;
    if (body) body.innerHTML = `<div class="space-y-4">${buildArabiHistoryHtml(order, task)}${task.phone ? `<p class="text-xs text-slate-500"><i class="fa-solid fa-phone me-1"></i>${escapeHtml(task.phone)}</p>` : ''}</div>`;
    if (modal) modal.style.display = 'flex';
}
window.openArabiRequestDetailsModal = openArabiRequestDetailsModal;

// ================= ORDER DETAILS MODAL =================
function openOrderDetailsModal(orderId) {
    const order = state.orders.find(o => o.id === orderId);
    if (!order) return;

    const modal = document.getElementById('orderDetailsModal');
    const subtitle = document.getElementById('orderDetailsSubtitle');
    const body = document.getElementById('orderDetailsBody');

    if (subtitle) {
        subtitle.textContent = `${acId(order.id)} · ${order.date || ''}`;
    }

    const customerUser = state.users.find(u => u.username.toLowerCase() === (order.username || '').toLowerCase());
    const phone = (customerUser && customerUser.contactPhone) || (customerUser && customerUser.whatsapp) || '';
    const whatsapp = (customerUser && customerUser.whatsapp) || phone;

    const task = state.tasks.find(t => t.orderId === order.id);
    const techUser = task ? state.users.find(u => u.username === task.assignedTo) : null;

    const whatsappBtn = whatsapp ? `
        <a href="https://wa.me/2${whatsapp.replace(/\D/g, '')}" target="_blank" rel="noopener noreferrer"
           class="inline-flex items-center gap-1.5 px-3.5 py-2 bg-emerald-500 hover:bg-emerald-600 text-white font-extrabold rounded-xl text-xs transition shadow-sm">
            <i class="fa-brands fa-whatsapp text-sm"></i> WhatsApp
        </a>
    ` : '';

    const mapBtn = order.locationCoords ? `
        <a href="https://www.google.com/maps/dir/?api=1&destination=${order.locationCoords.lat},${order.locationCoords.lng}" target="_blank" rel="noopener noreferrer"
           class="inline-flex items-center gap-1.5 px-3.5 py-2 bg-sky-500 hover:bg-sky-600 text-white font-extrabold rounded-xl text-xs transition me-2 shadow-sm">
            <i class="fa-solid fa-diamond-turn-right me-1"></i> ${L('Navigate', 'الملاحة')}
        </a>
    ` : '';

    const statusBadge = getStatusBadge(order.status);
    const taskBadge = (order.type === 'Product' || order.type === 'Tech Fix Service') ? renderOrderTaskBadge(order.id) : '';

    if (body) {
        body.innerHTML = `
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <!-- Customer Card -->
                <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/60 space-y-2">
                    <span class="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">${L('Customer Information', 'معلومات العميل')}</span>
                    <h4 class="font-extrabold text-sm text-slate-800 dark:text-slate-100">${escapeHtml(customerUser ? customerUser.name : order.username)}</h4>
                    <p class="text-xs text-slate-500 font-mono">@${escapeHtml(order.username)} ${customerUser ? `(ID: ${acId(customerUser.id)})` : ''}</p>
                    <div class="pt-1 flex flex-wrap items-center gap-2">
                        ${phone ? `<span class="text-xs font-semibold text-slate-600 dark:text-slate-300"><i class="fa-solid fa-phone me-1 text-sky-500"></i>${phone}</span>` : ''}
                        ${whatsappBtn}
                    </div>
                </div>

                <!-- Status & Payment Card -->
                <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/60 space-y-2">
                    <span class="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">${L('Status & Payment', 'الحالة والدفع')}</span>
                    <div class="flex items-center gap-2 flex-wrap">
                        ${statusBadge}
                        ${taskBadge}
                    </div>
                    <div class="pt-1 text-xs space-y-1 text-slate-600 dark:text-slate-300">
                        <p><strong>${L('Gateway:', 'بوابة الدفع:')}</strong> ${escapeHtml(order.gateway || 'N/A')}</p>
                        <p><strong>${L('Base Amount:', 'المبلغ الأساسي:')}</strong> <span class="font-extrabold text-sky-600 dark:text-sky-400">${order.amount > 0 ? `${order.amount.toLocaleString()} EGP` : L('On-Site Quote', 'فحص ميداني')}</span></p>
                        ${getCollectedAmount(order) > 0 ? `<p class="text-emerald-600 dark:text-emerald-400 font-bold"><strong>${L('Collected by Tech:', 'المحصل بواسطة الفني:')}</strong> ${getCollectedAmount(order).toLocaleString()} EGP</p>` : ''}
                    </div>
                </div>
            </div>

            <!-- Item / Request Details -->
            <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/60 space-y-2">
                <span class="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">${L('Request Details', 'تفاصيل الطلب')}</span>
                <h4 class="font-bold text-sm text-slate-800 dark:text-slate-100">${escapeHtml(order.itemTitle)}</h4>
                ${order.specs ? `<p class="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">${escapeHtml(order.specs)}</p>` : ''}
                ${order.notes ? `<p class="text-xs text-slate-500 dark:text-slate-400 italic bg-white dark:bg-slate-900 p-3 rounded-xl border border-slate-200 dark:border-slate-800"><i class="fa-regular fa-comment-dots me-1 text-sky-500"></i>"${escapeHtml(order.notes)}"</p>` : ''}
            </div>

            <!-- Location Details -->
            <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/60 space-y-2">
                <span class="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">${L('Delivery / Service Location', 'موقع التسليم / الخدمة')}</span>
                <p class="text-xs font-semibold text-slate-700 dark:text-slate-200"><i class="fa-solid fa-location-dot me-1.5 text-sky-500"></i>${escapeHtml(getLocationLabel(order.location) || L('Not specified', 'غير محدد'))}</p>
                ${order.customerAddress ? `<p class="text-xs text-slate-500 dark:text-slate-400"><i class="fa-solid fa-house me-1 text-slate-400"></i>${escapeHtml(order.customerAddress)}</p>` : ''}
                ${mapBtn ? `<div class="pt-2">${mapBtn}</div>` : ''}
            </div>

            <!-- Assigned Technician & Feedback -->
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/60 space-y-1">
                    <span class="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">${L('Assigned Technician', 'الفني المكلف')}</span>
                    <p class="text-xs font-bold text-slate-800 dark:text-slate-100">${techUser ? escapeHtml(techUser.name) + ` (@${techUser.username})` : L('Unassigned / Head Admin', 'غير معين / الإدارة')}</p>
                    ${task && task.assignedTo && task.assignedBy ? `<p class="text-[11px] text-slate-500 dark:text-slate-400"><i class="fa-solid fa-user-check text-emerald-400 me-1"></i>${L('Assigned by', 'أسندها')} <b>${escapeHtml(assignerText(task.assignedBy))}</b>${task.assignedBy.at ? ` · ${escapeHtml(formatDateTime(task.assignedBy.at))}` : ''}</p>` : ''}
                    ${task && task.assistantTo ? `<p class="text-[11px] text-slate-500 dark:text-slate-400"><i class="fa-solid fa-user-group text-sky-400 me-1"></i>${L('Assistant', 'المساعد')}: ${escapeHtml((state.users.find(u => u.username === task.assistantTo) || {}).name || task.assistantTo)}${task.assistantBy ? ` — ${L('by', 'بواسطة')} <b>${escapeHtml(assignerText(task.assistantBy))}</b>` : ''}</p>` : ''}
                </div>
                <div class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/60 space-y-1">
                    <span class="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider">${L('Customer Rating & Feedback', 'تقييم وملاحظات العميل')}</span>
                    <div>${renderOrderFeedbackCell(order)}</div>
                </div>
            </div>
        `;
    }

    if (modal) { modal.style.display = 'flex'; }
}

function closeOrderDetailsModal() {
    const modal = document.getElementById('orderDetailsModal');
    if (modal) { modal.style.display = 'none'; }
}

window.openOrderDetailsModal = openOrderDetailsModal;
window.closeOrderDetailsModal = closeOrderDetailsModal;

    // Shows the technician's own progress on the task — Open (not yet
    // accepted), In Progress (accepted), or Done — as a plain badge here since
    // admin/Customer Services only view this status; the technician changes it from Home.
    function renderTaskStatusBadge(status) {
        const styles = {
            'Open': 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400',
            'In Progress': 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400',
            'Done': 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400'
        };
        return `<span class="text-[10px] font-extrabold uppercase px-2.5 py-1 rounded-full ${styles[status] || styles['Open']}">${status}</span>`;
    }

    // Feedback for one order, shown in the Global Orders table: the customer's own
    // rating/status once the linked job is Done (or what it's still waiting for).
    function renderOrderFeedbackCell(order) {
        if (order.type !== 'Product' && order.type !== 'Tech Fix Service') {
            return `<span class="text-slate-300 dark:text-slate-600 text-[11px]">—</span>`;
        }
        if (!order.customerFeedback) {
            const task = getLinkedTaskForOrder(order.id);
            if (task && task.status === 'Done') {
                return `<span class="text-[10px] font-bold text-amber-500 uppercase">Awaiting Customer</span>`;
            }
            return `<span class="text-[10px] font-bold text-slate-400 uppercase">Job Not Done Yet</span>`;
        }
        const fb = order.customerFeedback;
        const isIssue = fb.status === 'Done - Issue Remains';
        const ratingLine = typeof fb.rating === 'number'
            ? `<span class="block mt-1">${renderStarRow(fb.rating, 'text-xs')}</span>`
            : '';
        const removedBadge = fb.hidden
            ? `<span class="text-[10px] font-extrabold uppercase px-2.5 py-1 rounded-full bg-slate-200 text-slate-500 dark:bg-slate-800 dark:text-slate-400" title="${escapeHtml(formatDateTime(fb.hiddenAt))}"><i class="fa-solid fa-eye-slash me-1"></i>${t('removed_badge')}</span>`
            : '';
        return `
        ${removedBadge}
        <span class="text-[10px] font-extrabold uppercase px-2.5 py-1 rounded-full ${isIssue ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400' : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400'}">${isIssue ? 'Issue Reported' : 'Satisfied'}</span>
        ${ratingLine}
        <span class="block text-[10px] text-slate-400 mt-1">${escapeHtml(formatDateTime(fb.submittedAt || fb.submittedDate))}</span>
        ${fb.message ? `<span class="block text-[10px] text-slate-400 mt-1 italic max-w-[160px]">"${escapeHtml(fb.message)}"</span>` : ''}
    `;
    }


    // ================= TECHNICIAN NOTES (optional text + photos, shown to Customer Services / Admin) =================
    const TECH_NOTE_MAX_PHOTOS = 6;

    function getTechNote(task) {
        const n = task && task.techNotes;
        if (!n || typeof n !== 'object') return { text: '', photos: [], photoKeys: [], at: '', by: '' };
        const photos = Array.isArray(n.photos) ? n.photos.filter(p => typeof p === 'string' && p) : [];
        const photoKeys = photos.map((src, i) => /^note-[a-z0-9-]+$/i.test(n.photoKeys?.[i]) ? n.photoKeys[i] : 'note-' + stableHash(src) + '-' + i);
        return { text: String(n.text || ''), photos, photoKeys, at: n.at || '', by: n.by || '' };
    }

    function techNoteHasContent(task) {
        const n = getTechNote(task);
        return !!(n.text.trim() || n.photos.length);
    }

    function techNoteImgHtml(src, cls) {
        return `<img src="${escapeHtml(src)}" class="${cls}" alt="" loading="lazy" onclick="openNoteImage(this.src)" onerror="this.onerror=null;this.src=PHOTO_UNAVAILABLE_IMG">`;
    }

    // Tap a note photo to see it full size
    function openNoteImage(src) {
        const overlay = document.createElement('div');
        overlay.className = 'fixed inset-0 z-[9999] bg-black/80 flex items-center justify-center p-4 cursor-zoom-out';
        overlay.onclick = () => overlay.remove();
        const img = document.createElement('img');
        img.src = src;
        img.className = 'max-w-full max-h-full rounded-xl';
        overlay.appendChild(img);
        document.body.appendChild(overlay);
    }

    function refreshAfterTechNoteChange() {
        const view = getCurrentViewId();
        if (view === 'tech-home') renderTechHome();
        else if (view === 'tech-dashboard') renderTechDashboard();
        else if (view === 'admin-dashboard') renderAdminDashboard();
    }

    // The technician's editable box (only while the task is in progress)
    function renderTechNoteInput(task) {
        const n = getTechNote(task);
        return `
        <div class="rounded-xl bg-amber-50 dark:bg-amber-950/20 border border-amber-100 dark:border-amber-900 p-3 space-y-2">
            <label for="tnote-${task.id}" class="block text-[10px] font-extrabold uppercase text-amber-700 dark:text-amber-400"><i class="fa-regular fa-note-sticky me-1"></i>${L('Notes (optional)', 'ملاحظات (اختياري)')}</label>
            <textarea id="tnote-${task.id}" rows="2" maxlength="600" dir="auto" onchange="saveTechNoteText('${task.id}', this.value)"
                placeholder="${L('Write anything Customer Services / Admin should know', 'اكتب أي شيء يجب أن تعرفه خدمة العملاء / الإدارة')}"
                class="w-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500">${escapeHtml(n.text)}</textarea>
            <div class="flex flex-wrap items-center gap-2">
                ${n.photos.map((p, i) => `
                    <span class="relative">
                        ${techNoteImgHtml(p, 'w-16 h-16 object-cover rounded-lg border border-amber-200 dark:border-amber-800 cursor-pointer bg-slate-100 dark:bg-slate-800')}
                        ${plateField(task, n.photoKeys[i])}
                        <button type="button" onclick="removeTechNotePhoto('${task.id}', ${i})" class="absolute -top-1.5 -end-1.5 w-5 h-5 rounded-full bg-red-500 text-white text-[9px] flex items-center justify-center shadow"><i class="fa-solid fa-xmark"></i></button>
                    </span>`).join('')}
                ${n.photos.length < TECH_NOTE_MAX_PHOTOS ? `
                <label class="cursor-pointer inline-flex items-center justify-center gap-1.5 bg-amber-500 hover:bg-amber-600 text-white font-extrabold py-2 px-3 rounded-xl text-xs transition shadow-sm">
                    <i class="fa-solid fa-camera text-xs"></i> ${L('Take Photo', 'التقاط صورة')}
                    <input type="file" accept="image/*" capture="environment" class="hidden" onchange="addTechNotePhoto('${task.id}', this)">
                </label>` : ''}
            </div>
        </div>`;
    }

    // Read-only version for Customer Services, Admin and the technician's own log
    function renderTechNoteView(task) {
        if (!techNoteHasContent(task)) return '';
        const n = getTechNote(task);
        const who = n.by ? ((state.users.find(u => u.username === n.by) || {}).name || n.by) : '';
        return `
        <div class="rounded-lg bg-amber-50 dark:bg-amber-950/20 border border-amber-100 dark:border-amber-900 p-2 mt-1.5 space-y-1.5 text-[11px]">
            <span class="block text-[9px] font-extrabold uppercase text-amber-700 dark:text-amber-400"><i class="fa-regular fa-note-sticky me-1"></i>${L('Technician notes', 'ملاحظات الفني')}${who ? ' · ' + escapeHtml(who) : ''}</span>
            ${n.text ? `<span dir="auto" class="block whitespace-pre-wrap text-slate-700 dark:text-slate-200">${escapeHtml(n.text)}</span>` : ''}
            ${n.photos.length ? `<span class="flex flex-wrap gap-1.5">${n.photos.map((p, i) => `<span class="block max-w-48">${techNoteImgHtml(p, 'w-14 h-14 object-cover rounded-lg border border-amber-200 dark:border-amber-800 cursor-pointer bg-slate-100 dark:bg-slate-800')}${plateField(task, n.photoKeys[i])}</span>`).join('')}</span>` : ''}
        </div>`;
    }

    function saveTechNoteText(taskId, value) {
        const task = state.tasks.find(t => t.id === taskId);
        if (!task) return;
        const prev = getTechNote(task);
        const text = String(value || '').trim();
        if (text === prev.text.trim()) return;
        task.techNotes = { ...prev, text, at: new Date().toISOString(), by: state.currentUser ? state.currentUser.username : prev.by };
        try { saveState(); } catch (e) { console.warn('[Tech note] save failed:', e); }
    }

    async function addTechNotePhoto(taskId, input) {
        const file = input.files && input.files[0];
        if (!file) return;
        input.value = '';
        const task = state.tasks.find(t => t.id === taskId);
        if (!task) return;
        if (getTechNote(task).photos.length >= TECH_NOTE_MAX_PHOTOS) {
            showToast(L(`Up to ${TECH_NOTE_MAX_PHOTOS} photos per note.`, `حتى ${TECH_NOTE_MAX_PHOTOS} صور لكل ملاحظة.`), 'error');
            return;
        }
        try {
            const full = await readImageFileAsDataUrl(file, 1600, 0.92);
            const small = await shrinkDataUrl(full, 640, 0.5); // compact copy saved in the shared task record
            const note = getTechNote(task);
            const photoKey = 'note-' + Date.now() + '-' + Math.random().toString(36).slice(2);
            task.techNotes = { ...note, photoKeys: [...note.photoKeys, photoKey], photos: [...note.photos, small], at: new Date().toISOString(), by: state.currentUser ? state.currentUser.username : note.by };
            try { saveState(); } catch (e) { console.warn('[Tech note] local save failed:', e); }
            refreshAfterTechNoteChange();
            scanPlate(taskId, photoKey, full);
            uploadTechNotePhotoToCloud(taskId, photoKey, full);
        } catch (err) {
            console.warn('[Tech note] photo failed:', err);
            showToast(L('Could not save the photo. Please take it again.', 'تعذر حفظ الصورة. يرجى التقاطها مرة أخرى.'), 'error');
        }
    }

    // Replaces the compact copy with a public link once the upload works. If it fails the compact copy stays visible.
    async function uploadTechNotePhotoToCloud(taskId, photoKey, full) {
        if (typeof supabaseClient === 'undefined' || !supabaseClient) return;
        try {
            const blob = await (await fetch(full)).blob();
            const path = `notes/${encodeURIComponent(taskId)}-${Date.now()}.jpg`;
            const { error } = await supabaseClient.storage.from(CLOUD_BUCKET).upload(path, blob, { contentType: blob.type || 'image/jpeg', upsert: false });
            if (error) throw error;
            const url = supabaseClient.storage.from(CLOUD_BUCKET).getPublicUrl(path).data.publicUrl;
            const check = await fetch(url, { method: 'GET', cache: 'no-store' });
            if (!check.ok || !String(check.headers.get('content-type') || '').startsWith('image/')) throw new Error('Uploaded image is not publicly readable');
            const task = state.tasks.find(t => t.id === taskId);
            if (!task) return;
            const note = getTechNote(task);
            const idx = note.photoKeys.indexOf(photoKey);
            if (idx < 0) return;
            const photos = note.photos.slice();
            photos[idx] = url;
            task.techNotes = { ...note, photos, at: new Date().toISOString() };
            saveState();
            refreshAfterTechNoteChange();
        } catch (err) {
            console.warn('[Tech note] cloud upload failed:', err);
        }
    }

    function removeTechNotePhoto(taskId, index) {
        const task = state.tasks.find(t => t.id === taskId);
        if (!task) return;
        const note = getTechNote(task);
        if (index < 0 || index >= note.photos.length) return;
        const photoKey = note.photoKeys[index];
        plateScans.delete(repairPhotoDbKey(taskId, photoKey));
        if (task.repairSerials) delete task.repairSerials[photoKey];
        task.techNotes = { ...note, photoKeys: note.photoKeys.filter((_, i) => i !== index), photos: note.photos.filter((_, i) => i !== index), at: new Date().toISOString() };
        saveState();
        refreshAfterTechNoteChange();
    }


    // ================= REPAIR PHOTOS =================
    // AC requires compressor and fan details. Other appliances use a single model and serial pair.
    const REPAIR_PHOTO_SLOTS = [
        ['compressorSerial', ['Compressor Serial', 'سيريال الكومبريسور']],
        ['compressorModel', ['Compressor Model', 'موديل الكومبريسور']],
        ['fanSerial', ['Fan Serial', 'سيريال المروحة']],
        ['fanModel', ['Fan Model', 'موديل المروحة']]
    ];

const APPLIANCE_PHOTO_SLOTS = [
    ['model', ['Model', 'الموديل']],
    ['serial', ['Serial number', 'الرقم التسلسلي']]
];

function repairPhotoSlots(task) {
    // Older completed imports may have been photographed with the original AC form.
    if (!task.appliance && task.status === 'Done' && REPAIR_PHOTO_SLOTS.some(([k]) => task.repairPhotos?.[k])) return REPAIR_PHOTO_SLOTS;
    return isNonAcAppliance(task) ? APPLIANCE_PHOTO_SLOTS : REPAIR_PHOTO_SLOTS;
}

// Keep legacy repairSerials.value as the serial; each image also has an independent model.
const plateSlots = new Set([...REPAIR_PHOTO_SLOTS, ...APPLIANCE_PHOTO_SLOTS].map(([slot]) => slot));
const plateFields = [
    { key: 'value', manual: 'manual', time: 'updated', title: ['Serial', 'الرقم التسلسلي'] },
    { key: 'model', manual: 'modelManual', time: 'modelUpdated', title: ['Model', 'الموديل'] }
];

function mergePhotoReadings(local, remote) {
    if (!local || !remote) return local || remote;
    if ((local.captured || 0) !== (remote.captured || 0)) return (local.captured || 0) > (remote.captured || 0) ? local : remote;
    const result = { ...local };
    if ((remote.barcodeAt || 0) > (local.barcodeAt || 0)) {
        result.barcode = remote.barcode;
        result.barcodeAt = remote.barcodeAt;
    }
    for (const {key, manual, time} of plateFields) {
        if (remote[key] === undefined) continue;
        if (local[key] === undefined || (remote[manual] && !local[manual]) ||
            (!!remote[manual] === !!local[manual] && (remote[time] || 0) > (local[time] || 0))) {
            result[key] = remote[key];
            result[manual] = !!remote[manual];
            result[time] = remote[time] || 0;
        }
    }
    return result;
}

const plateScans = new Map();
const photoSelections = new Map();
let ocrQueue = Promise.resolve();
let ocrWorker, ocrIdleTimer;

function plateFromText(raw, slot) {
    const lines = toAsciiDigits(raw).replace(/[\u200e\u200f\u202a-\u202e\u064b-\u065f\u0640]/g, '').toUpperCase().split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
    const label = /((?:ال)?(?:موديل|طراز|نموذج)|(?:ال)?رقم\s*(?:ال)?(?:تسلسلي|مسلسل)|(?:ال)?سيريال|\bMODEL(?:\s*CODE)?|\bMOD\.?|\bM\s*[/.-]\s*N|\bSERIAL|\bS\s*[/.-]\s*N|\bSN|\bSNO)(?:\s*(?:NUMBER|NO\.?|NUM|#))?(?=[\s.:#=-]|$)/g;
    const found = { model: new Set(), value: new Set() };
    function groupedSerial(text) {
        const parts = text.trim().split(/\s+/);
        if (parts.length < 2 || parts.length > 5 || !parts.every(p => /^[A-Z0-9-]{2,18}$/.test(p) && /\d/.test(p))) return '';
        if (parts.some(p => /^\d+(V|W|HZ|KG|KW|BTU)$/.test(p))) return '';
        return parts.join('').length >= 9 && parts.join('').length <= 48 ? parts.join(' ') : '';
    }
    function add(field, text) {
        const clean = text.trim().replace(/^[\s.:#=-]+/, '');
        const grouped = field === 'value' && groupedSerial(clean);
        if (grouped) { found.value.add(grouped); return; }
        const code = clean.match(/^[A-Z0-9][A-Z0-9./_()+-]{2,46}[A-Z0-9)](?=$|[\s,;|])/i)?.[0];
        if (!code || !/\d/.test(code) || /^(?:MODEL|VOLTAGE|POWER|DATE|RATED|PART|TYPE)|^\d{4}[-/]\d{1,2}[-/]\d{1,2}$|^\d+(?:V|HZ|KW|W|KG|BTU)$/.test(code)) return;
        if (/^\s+\d/.test(clean.slice(code.length))) return;
        found[field].add(code);
    }
    let labeled = false;
    lines.forEach((line, i) => {
        const markers = [...line.matchAll(label)];
        markers.forEach((m, j) => {
            labeled = true;
            const part = line.slice(m.index + m[0].length, markers[j+1]?.index).replace(/^[\s.:#=-]+/, '');
            const next = lines[i+1] || '';
            const field = /^(M|(?:ال)?(?:موديل|طراز|نموذج))/.test(m[1]) ? 'model' : 'value';
            const before = line.slice(0, m.index).replace(/[\s.:#=-]+$/, '');
            const rtlValue = j === 0 && /[ء-ي]/.test(m[1]) && /^[A-Z0-9./_-]+(?: +[A-Z0-9-]+)*$/.test(before) ? before : '';
            add(field, part || rtlValue || (j === markers.length-1 && !next.match(label) ? next : ''));
        });
    });
    // Common appliance plates have the model and the barcode caption on separate stickers.
    if (!found.value.size) for (const line of lines) {
        const grouped = groupedSerial(line);
        if (grouped && /[A-Z]/.test(grouped) && /\b\d{5,}\b/.test(grouped)) found.value.add(grouped);
    }
    if (!found.model.size) for (const line of lines) {
        for (const match of line.matchAll(/\b(?:AU|AY|AH|AE|CU|CS|RAS|AS|AR)-[A-Z0-9-]{4,20}\b/g))
            if (/\d/.test(match[0])) add('model', match[0]);
    }
    // Only infer the kind for a single cropped code in a dedicated capture slot.
    if (!labeled && !found.model.size && !found.value.size && plateSlots.has(slot) && lines.length === 1 && /^[A-Z0-9._/-]{7,48}$/.test(lines[0]))
        add(/model$/i.test(slot) ? 'model' : 'value', lines[0]);
    const result = {};
    for (const [key, codes] of Object.entries(found)) if (codes.size === 1) result[key] = [...codes][0];
    return result;
}

// Work on a temporary high-contrast copy; the uploaded photo stays unchanged.
function plateCanvas(img, rect) {
    const x = rect?.x || 0, y = rect?.y || 0;
    const w = rect?.w || img.naturalWidth, h = rect?.h || img.naturalHeight;
    const scale = Math.min(4, 2200 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    ctx.filter = 'grayscale(1) contrast(145%)';
    ctx.drawImage(img, x, y, w, h, 0, 0, canvas.width, canvas.height);
    if (rect?.caption) {
        // Stretch the narrow brightness range on shaded labels and leave
        // a white margin around the characters for single-line recognition.
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const data = pixels.data;
        let low = 255, high = 0;
        for (let i = 0; i < data.length; i += 4) {
            low = Math.min(low, data[i]);
            high = Math.max(high, data[i]);
        }
        if (high > low) for (let i = 0; i < data.length; i += 4)
            data[i] = data[i+1] = data[i+2] = (data[i] - low) * 255 / (high - low);
        canvas.width += 24;
        canvas.height += 24;
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.putImageData(pixels, 12, 12);
    }
    return canvas.toDataURL('image/png');
}

async function loadPlateImage(src) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = src;
    await img.decode();
    return img;
}

// Locate a band of parallel dark bars. Inspect the pixels below it separately
// so the rest of the appliance plate cannot mask a small printed serial.
function findBarcodeBand(pixels, width, height) {
    const rows = [];
    const gap = Math.max(9, Math.round(width / 70));
    for (let y = 0; y < height; y += 2) {
        let left = 0, last = -gap, count = 0, direction = 0, best = null;
        for (let x = 1; x < width; x++) {
            const pos = (y * width + x) * 4;
            const diff = pixels[pos + 1] - pixels[pos - 3];
            if (Math.abs(diff) < 24) continue;
            if (x - last > gap) { left = x; count = 0; direction = 0; }
            last = x;
            if (Math.sign(diff) === direction) continue;
            direction = Math.sign(diff);
            count++;
            if (count >= 22 && x - left >= 48 && (!best || count > best.count))
                best = { left, right: x, count, y };
        }
        if (best) rows.push(best);
    }
    let current, best;
    for (const row of rows) {
        if (!current || row.y - current.bottom > 4 || Math.abs(row.left - current.left) > 20 ||
            Math.abs(row.right - current.right) > 20) {
            current = { ...row, bottom: row.y, score: 0 };
        }
        current.bottom = row.y;
        current.score += row.count;
        if (current.bottom - current.y >= 8 && (!best || current.score > best.score)) best = current;
    }
    if (!best) return null;
    const margin = Math.ceil((best.right - best.left) * .12);
    const x = Math.max(0, best.left - margin);
    const w = Math.min(width, best.right + margin) - x;
    const h = best.bottom - best.y;
    if (w < h * 1.4) return null;
    return { x, w, y: Math.max(0, best.y - 3), h: Math.min(h + 6, height - best.y),
        below: best.bottom + 2, textHeight: Math.min(height - best.bottom - 2, Math.round(w * .16)) };
}

function plateRegions(img) {
    const canvas = document.createElement('canvas');
    const w = canvas.width = img.naturalWidth;
    const h = canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const band = findBarcodeBand(ctx.getImageData(0, 0, w, h).data, w, h);
    if (!band) return {};
    const bars = plateCanvas(img, band);
    const caption = band.textHeight >= 10 ? plateCanvas(img, { ...band, y: band.below, h: band.textHeight, caption: true }) : null;
    return { bars, caption };
}

let barcodeLibrary;
async function barcodeFromPhoto(img, bars) {
    const valid = code => /^[A-Z0-9._ /-]{5,64}$/i.test(code) && /\d/.test(code);
    if (window.BarcodeDetector) {
        try {
            const detections = await new BarcodeDetector({ formats: ['code_128','code_39','code_93','itf'] }).detect(img);
            const codes = [...new Set(detections.map(d => d.rawValue).filter(valid))];
            if (codes.length) return codes.length === 1 ? codes[0] : '';
        } catch { /* Mobile browsers vary in supported formats. */ }
    }
    if (!window.ZXingBrowser) {
        barcodeLibrary ||= new Promise((resolve, reject) => {
            const tag = document.createElement('script');
            tag.src = 'https://unpkg.com/@zxing/browser@0.1.5';
            tag.onload = resolve;
            tag.onerror = reject;
            document.head.appendChild(tag);
        }).catch(err => { barcodeLibrary = null; throw err; });
        await barcodeLibrary;
    }
    const reader = new window.ZXingBrowser.BrowserMultiFormatOneDReader();
    const codes = new Set();
    // Scan overlapping horizontal strips as well as the center of the full image.
    for (const top of (bars ? ['band', null] : [null, 0, .25, .5])) {
        try {
            const input = top === 'band' ? await loadPlateImage(bars) : top === null ? img : await loadPlateImage(plateCanvas(img, {
                x: 0, y: top * img.naturalHeight, w: img.naturalWidth, h: img.naturalHeight / 2
            }));
            const code = (await reader.decodeFromImageElement(input)).getText().trim();
            if (valid(code)) codes.add(code);
        } catch { /* No readable barcode in this region. */ }
    }
    return codes.size === 1 ? [...codes][0] : '';
}

async function recognizePlate(image, slot, enhance = false) {
    let img, regions = {};
    try {
        img = await Promise.race([loadPlateImage(image), new Promise((_, reject) => setTimeout(reject, 8000))]);
        regions = plateRegions(img);
    } catch { /* Keep the full-image OCR path available. */ }
    const barcode = Promise.race([img ? barcodeFromPhoto(img, regions.bars).catch(() => '') : Promise.resolve(''),
        new Promise(resolve => setTimeout(() => resolve(''), 12000))]);
    const [code, fields] = await Promise.all([barcode, recognizePlateText(image, slot, enhance, regions.caption, img)]);
    if (!code) return fields;
    // A barcode can be a stock number. Require review before treating it as the serial.
    return { ...fields, barcode: code };
}

async function recognizePlateText(image, slot, enhance, caption, img) {
    clearTimeout(ocrIdleTimer);
    let deadline;
    const work = async () => {
        if (!window.Tesseract) await new Promise((resolve, reject) => {
            const tag = document.createElement('script');
            tag.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js';
            tag.onload = resolve;
            tag.onerror = reject;
            document.head.appendChild(tag);
        });
        if (expired) return '';
        if (!ocrWorker) {
            const options = { errorHandler: () => {} };
            let worker;
            try { worker = await window.Tesseract.createWorker(['eng', 'ara'], 1, options); }
            catch { worker = await window.Tesseract.createWorker('eng', 1, options); }
            if (expired) { worker.terminate(); return ''; }
            ocrWorker = worker;
            await worker.setParameters({ tessedit_pageseg_mode: '11' });
        }
        if (expired) return '';
        let input = image;
        if (enhance) {
            try { input = plateCanvas(img || await loadPlateImage(image)); } catch { /* Try the original. */ }
        }
        if (expired) return null;
        const result = await ocrWorker.recognize(input);
        const fields = plateFromText(result.data.text, slot);
        const readings = [result.data.text];
        if (img && (!fields.model || !fields.value || caption) && !expired) {
            const second = await ocrWorker.recognize(enhance ? image : plateCanvas(img));
            readings.push(second.data.text);
            const retry = plateFromText(second.data.text, slot);
            if (retry.value && fields.value && retry.value.replace(/\s/g,'') !== fields.value.replace(/\s/g,'')) fields.conflict = true;
            for (const key of ['model', 'value']) if (!fields[key] && retry[key]) fields[key] = retry[key];
        }
        if (caption && !expired) {
            const worker = ocrWorker;
            try {
                await worker.setParameters({ tessedit_pageseg_mode: '7', tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789- ' });
                const row = await worker.recognize(caption);
                const text = row.data.text.trim();
                const code = plateFromText(text, 'serial').value;
                readings.push(text);
                if (code && row.data.confidence >= 55) {
                    if (!fields.value) fields.value = code;
                    else if (fields.value.replace(/\s/g,'') !== code.replace(/\s/g,'')) fields.conflict = true;
                }
            } catch { /* Preserve any model already read on the main plate. */ }
            finally {
                if (!expired) await worker.setParameters({ tessedit_pageseg_mode: '11', tessedit_char_whitelist: '' });
            }
        }
        if (fields.conflict) delete fields.value;
        fields.raw = [...new Set(readings.map(t => t.trim()).filter(Boolean))].join('\n\n').slice(0, 1600);
        return fields;
    };
    let expired = false;
    function release() {
        if (ocrWorker) ocrWorker.terminate();
        ocrWorker = null;
    }
    try {
        return await Promise.race([work(), new Promise((_, reject) => {
            deadline = setTimeout(() => reject(new Error('OCR timeout')), 60000);
        })]);
    } catch (e) {
        expired = true;
        release();
        return null;
    } finally {
        clearTimeout(deadline);
        ocrIdleTimer = setTimeout(release, 45000);
    }
}

function canChangePlate(task) {
    const u = state.currentUser;
    return u && (isTopAdmin(u.role) || u.role === 'hr' ||
        (u.role === 'technician' && isTaskAssignedTo(task, u.username)));
}

function plateSource(task, slot) {
    if (plateSlots.has(slot)) return task.repairPhotos?.[slot];
    const note = getTechNote(task);
    return note.photos[note.photoKeys.indexOf(slot)];
}

const plateFailures = new Set();
const plateReports = new Map();
const viewerScans = new Map();

function barcodeHint(task, slot, editable) {
    const info = task.repairSerials?.[slot];
    if (!info?.barcode || info.barcode === info.value) return '';
    return `<span class="block text-xs break-all">${L('Barcode · verify before use', 'باركود · تأكد قبل الاستخدام')}
        <bdi class="block font-mono select-all" dir="ltr">${escapeHtml(info.barcode)}</bdi>
        ${editable ? `<button type="button" class="underline" onclick="editPlateField('${task.id}','${slot}','value',true)">${L('Use as serial','استخدام كرقم تسلسلي')}</button>` : ''}
    </span>`;
}

function viewerReading(task, slot) {
    const key = repairPhotoDbKey(task.id, slot);
    const reading = task.repairSerials?.[slot] || {};
    const scanning = plateScans.has(key);
    const pending = plateSource(task, slot) === true;
    const editable = canChangePlate(task);
    const fields = plateFields.map(field => {
        const value = reading[field.key];
        const status = value ? (reading[field.manual] ? L('Confirmed','مؤكد') : L('Check reading','راجع القراءة')) : '';
        const display = value || (field.key === 'value' && reading.barcode ? L('Verify barcode below','راجع الباركود أدناه') : scanning ? L('Reading…','جاري القراءة…') : L('Not detected','لم يُقرأ'));
        return `<div class="pv-field">
            <div><span>${L(...field.title)}</span>
                ${editable ? `<button type="button" onclick="editPlateField('${task.id}','${slot}','${field.key}')">${value ? L('Edit','تعديل') : L('Enter','إدخال')}</button>` : ''}
            </div>
            <bdi dir="ltr" class="${value ? 'pv-code' : 'pv-empty'}">${escapeHtml(display)}</bdi>
            ${status ? `<small>${status}</small>` : ''}
        </div>`;
    }).join('');
    const report = plateReports.get(key);
    const latest = report && report.captured === (reading.captured || 0) ? report : null;
    const hint = latest?.conflict ? L('Serial readings disagree. Check the photo.', 'قراءات السيريال مختلفة. راجع الصورة.') :
        latest && (!reading.value || !reading.model) ? L('Enlarge and select one line of text.', 'كبّر الصورة وحدد سطرًا واحدًا فقط.') : '';
    const message = pending ? L('Awaiting upload','في انتظار رفع الصورة') : scanning ? L('Scanning photo…','جاري فحص الصورة…') :
        plateFailures.has(key) ? L('OCR failed to load or read the photo. Retry.', 'تعذّر تشغيل القارئ أو تحميل الصورة. أعد المحاولة.') : hint;
    return `<div data-serial-field="${escapeHtml(task.id+':'+slot)}" data-viewer="1" class="pv-readings">
        ${fields}${barcodeHint(task, slot, editable)}
        ${latest?.raw ? `<details class="text-xs"><summary class="cursor-pointer">${L('OCR text','النص المقروء')}</summary>
            <div dir="auto" class="whitespace-pre-wrap break-all max-h-32 overflow-auto select-text">${escapeHtml(latest.raw)}</div></details>` : ''}
        <div class="pv-tools" aria-live="polite">${message ? `<small>${message}</small>` : ''}
        ${editable && !scanning && !pending ? `<button type="button" onclick="scanPlate('${task.id}','${slot}',null,true)"><i class="fa-solid fa-expand"></i> ${L('Rescan','إعادة القراءة')}</button>` : ''}</div>
    </div>`;
}

function plateField(task, slot, summary = false) {
    if (!plateSource(task, slot)) return '';
    const reading = task.repairSerials?.[slot] || {};
    const scanning = plateScans.has(repairPhotoDbKey(task.id, slot));
    const label = repairPhotoSlots(task).find(([k]) => k === slot)?.[1];
    const editable = !summary && canChangePlate(task);
    const details = plateFields.map(({key, manual, title}) => {
        const value = reading[key];
        if (!value && !editable) return '';
        const caption = value ? L(...title) : L('Add ' + title[0].toLowerCase(), 'إضافة ' + title[1]);
        const content = `<span class="font-bold">${caption}</span>
            ${value ? `<bdi dir="ltr" class="block font-mono font-bold select-all">${escapeHtml(value)}</bdi>
            <small>${reading[manual] ? L('Confirmed','تم التأكيد') : L('Auto · check','تلقائي · راجع')}</small>` : ''}`;
        return editable ? `<button type="button" class="block text-sky-600 py-1 w-full" onclick="editPlateField('${task.id}','${slot}','${key}')">${content} <i class="fa-solid fa-pen text-[10px]"></i></button>`
            : `<span class="block">${content}</span>`;
    }).join('');
    const status = scanning ? L('Reading…','جاري القراءة…') : !reading.value && !reading.model ? L('Needs review','يحتاج مراجعة') : '';
    return `<span data-serial-field="${escapeHtml(task.id + ':' + slot)}" data-summary="${Number(summary)}" class="block mt-1 text-xs normal-case break-words">
        ${summary && label && (details || scanning) ? `<span class="block font-bold">${L(...label)}</span>` : ''}
        ${details}${barcodeHint(task, slot, editable)}${!summary || scanning ? status : ''}
        ${editable && !scanning ? `<button type="button" class="block w-full text-sky-600 underline py-1" onclick="scanPlate('${task.id}','${slot}')">${L('Scan photo','قراءة الصورة')}</button>` : ''}
    </span>`;
}

function refreshPlate(task, slot) {
    document.querySelectorAll('[data-serial-field]').forEach(el => {
        if (el.dataset.serialField === task.id + ':' + slot)
            el.outerHTML = el.dataset.viewer ? viewerReading(task, slot) : plateField(task, slot, el.dataset.summary === '1');
    });
}

function savePlate(task, slot, values, manual) {
    task.repairSerials ||= {};
    const old = task.repairSerials[slot];
    const record = { ...old };
    if (values.barcode) {
        record.barcode = values.barcode;
        record.barcodeAt = Date.now();
    }
    for (const field of plateFields) {
        if (values[field.key] === undefined || (!manual && record[field.manual])) continue;
        record[field.key] = values[field.key];
        record[field.manual] = manual;
        record[field.time] = Math.max(Date.now(), (record[field.time] || 0) + 1);
    }
    task.repairSerials[slot] = record;
    try { localStorage.setItem('ca_tasks', JSON.stringify(state.allTasks)); }
    catch {
        task.repairSerials[slot] = old;
        showToast(L('Could not save the reading. Please retry.', 'تعذر حفظ البيانات. حاول مرة أخرى.'), 'error');
    }
    refreshPlate(task, slot);
}

function editPlateField(id, slot, key, useBarcode = false) {
    const task = state.tasks.find(t => t.id === id);
    const field = plateFields.find(f => f.key === key);
    if (!task || !field || !plateSource(task, slot) || !canChangePlate(task)) return;
    const entered = prompt(L(...field.title), task.repairSerials?.[slot]?.[useBarcode ? 'barcode' : key] || '');
    if (entered === null) return;
    const value = toAsciiDigits(entered).trim();
    if (value && !/^[a-zA-Z0-9 ._()+/-]{1,64}$/.test(value)) {
        showToast(L('Check the format.', 'راجع الصيغة.'), 'error');
        return;
    }
    savePlate(task, slot, { [key]: value }, true);
}

function scanPlate(id, slot, image, enhance = false, onlyMissing = false) {
    const task = state.tasks.find(t => t.id === id);
    if (!task || !plateSource(task, slot) || !canChangePlate(task)) return;
    const source = image || plateSource(task, slot);
    if (typeof source !== 'string' || !/^(data:image\/|https:\/\/)/i.test(source)) return;
    const key = repairPhotoDbKey(id, slot);
    const scan = Symbol();
    const captured = task.repairSerials?.[slot]?.captured || 0;
    const original = plateSource(task, slot);
    plateFailures.delete(key);
    plateReports.delete(key);
    plateScans.set(key, scan);
    refreshPlate(task, slot);
    ocrQueue = ocrQueue.catch(() => {}).then(async () => {
        if (plateScans.get(key) !== scan) return;
        // A shared preview can be just 480px. Prefer this capture's local original.
        const full = !image && captured && source.startsWith('data:') ?
            await loadRepairPhotoFromDb(id, slot, captured).catch(() => null) : null;
        const values = await recognizePlate(full || source, slot, enhance).catch(() => null);
        if (plateScans.get(key) !== scan) return;
        plateScans.delete(key);
        const current = state.tasks.find(t => t.id === id);
        if (!current || !plateSource(current, slot)) return;
        const record = current.repairSerials?.[slot];
        const same = (record?.captured || 0) === captured;
        if (!same) { refreshPlate(current, slot); return; }
        if (values === null) {
            plateFailures.add(key);
            viewerScans.delete(key);
        } else {
            plateReports.set(key, { captured, raw: values.raw, conflict: values.conflict });
            if (plateReports.size > 40) plateReports.delete(plateReports.keys().next().value);
            delete values.raw;
            delete values.conflict;
        }
        if (values && onlyMissing) {
            for (const field of plateFields) if (record?.[field.key]) delete values[field.key];
        }
        if (same && values && Object.keys(values).length && canChangePlate(current) &&
            (captured || !plateSlots.has(slot) || plateSource(current, slot) === original)) savePlate(current, slot, values, false);
        else refreshPlate(current, slot);
    });
    return ocrQueue;
}

    // Store compressed previews in the task's cloud-synced record so the admin
    // can see photos on another device even when Supabase Storage is unavailable.
    // After a Storage upload succeeds, replace that preview with the public URL.
    // IndexedDB remains a local backup for retries and previously saved photos.
    const REPAIR_PHOTO_DB_NAME = 'ca_repair_photos_db';
    const REPAIR_PHOTO_STORE = 'photos';
    let repairPhotoDbPromise = null;
    const repairPhotoCache = {};
    const TRANSPARENT_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
    // Shown instead of a blank white box when the photo is not available yet (still on the technician's phone) or fails to load.
    const PHOTO_PENDING_IMG = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 140"><rect width="200" height="140" fill="#1e293b"/><g fill="none" stroke="#64748b" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"><rect x="62" y="44" width="76" height="52" rx="8"/><circle cx="100" cy="70" r="14"/></g><text x="100" y="122" font-size="11" text-anchor="middle" fill="#94a3b8" font-family="sans-serif">Waiting for upload...</text></svg>');
    const PHOTO_UNAVAILABLE_IMG = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 140"><rect width="200" height="140" fill="#7f1d1d"/><text x="100" y="64" font-size="13" text-anchor="middle" fill="white" font-family="sans-serif">Photo unavailable</text><text x="100" y="84" font-size="11" text-anchor="middle" fill="white" font-family="sans-serif">Ask technician to retry</text></svg>');

    function repairPhotoDbKey(taskId, slot) { return `${taskId}::${slot}`; }
    function repairPhotoImgId(taskId, slot) { return `rp-img-${taskId}-${slot}`; }
    function getCachedRepairPhoto(taskId, slot) { return repairPhotoCache[repairPhotoDbKey(taskId, slot)]; }

    function openRepairPhotoDb() {
        if (repairPhotoDbPromise) return repairPhotoDbPromise;
        repairPhotoDbPromise = new Promise((resolve, reject) => {
            if (!window.indexedDB) { reject(new Error('no-indexeddb')); return; }
            const req = indexedDB.open(REPAIR_PHOTO_DB_NAME, 1);
            req.onupgradeneeded = () => {
                if (!req.result.objectStoreNames.contains(REPAIR_PHOTO_STORE)) req.result.createObjectStore(REPAIR_PHOTO_STORE);
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return repairPhotoDbPromise;
    }

    function saveRepairPhotoToDb(taskId, slot, dataUrl, captured) {
        return openRepairPhotoDb().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(REPAIR_PHOTO_STORE, 'readwrite');
            tx.objectStore(REPAIR_PHOTO_STORE).put(captured ? { captured, dataUrl } : dataUrl, repairPhotoDbKey(taskId, slot));
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        }));
    }

    function loadRepairPhotoFromDb(taskId, slot, captured) {
        return openRepairPhotoDb().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(REPAIR_PHOTO_STORE, 'readonly');
            const req = tx.objectStore(REPAIR_PHOTO_STORE).get(repairPhotoDbKey(taskId, slot));
            req.onsuccess = () => {
                const item = req.result;
                if (captured && item?.captured !== captured) return resolve(null);
                resolve(item?.dataUrl || item || null);
            };
            req.onerror = () => reject(req.error);
        }));
    }

    // Renders an <img> for a slot using whatever's cached right now (or a blank
    // placeholder), and if it wasn't cached, loads it from IndexedDB in the
    // background and patches this exact <img> (by id) once the bytes arrive.
    function repairPhotoImgHtml(taskId, slot, cls, rawValue) {
        if (typeof rawValue === 'string' && /^https?:\/\//i.test(rawValue)) {
            // Uploaded to cloud storage: every device (admin dashboard included) can show it.
            return `<img id="${repairPhotoImgId(taskId, slot)}" src="${escapeHtml(rawValue)}" class="${cls}" alt="Repair photo" loading="lazy" onerror="this.onerror=null;this.src=PHOTO_UNAVAILABLE_IMG">`;
        }
        if (typeof rawValue === 'string' && rawValue.startsWith('data:')) {
            // Old format from before repair photos moved to IndexedDB — the
            // task already holds the actual data URL, so just show it.
            repairPhotoCache[repairPhotoDbKey(taskId, slot)] = rawValue;
            return `<img id="${repairPhotoImgId(taskId, slot)}" src="${escapeHtml(rawValue)}" class="${cls}" alt="Repair photo">`;
        }
        const cached = getCachedRepairPhoto(taskId, slot);
        const id = repairPhotoImgId(taskId, slot);
        if (!cached) {
            loadRepairPhotoFromDb(taskId, slot).then(dataUrl => {
                const img = document.getElementById(id);
                if (!dataUrl) { if (img) img.src = PHOTO_PENDING_IMG; return; }
                repairPhotoCache[repairPhotoDbKey(taskId, slot)] = dataUrl;
                if (img) img.src = dataUrl;
            }).catch(() => { const img = document.getElementById(id); if (img) img.src = PHOTO_PENDING_IMG; });
        }
        return `<img id="${id}" src="${cached || PHOTO_PENDING_IMG}" class="${cls}" alt="">`;
    }

    // Small pill/icon shown on a task once it has at least one repair photo —
    // tap it to open the photos in the viewer modal instead of always showing
    // them inline. Used on the technician log and the admin/CS Task Board.
    function getRepairPhotoCount(task) {
        const photos = task.repairPhotos || {};
        return repairPhotoSlots(task).filter(([key]) => typeof photos[key] === 'string' &&
            (/^https:\/\//i.test(photos[key]) || photos[key].startsWith('data:image/'))).length;
    }

    function renderRepairPhotosIcon(task, compact) {
        if (task.orderType !== 'Tech Fix Service') return '';
        const count = getRepairPhotoCount(task);
        const pending = repairPhotoSlots(task).filter(([slot]) => (task.repairPhotos || {})[slot] === true).length;
        if (!count && !pending) return '';
        const serials = repairPhotoSlots(task).map(([slot]) => plateField(task, slot, true)).join('');
        const photoLabel = count ? `${L('Photos', 'الصور')} (${count})` : L('Photos awaiting sync', 'صور بانتظار المزامنة');
        if (compact) {
            return `<button type="button" onclick="openPhotoViewerModal('${task.id}')"
            class="mt-1 inline-flex items-center gap-1 text-[9px] font-extrabold text-sky-600 dark:text-sky-400 hover:underline uppercase tracking-wide">
            <i class="fa-solid fa-images"></i> ${photoLabel}
        </button>${serials}`;
        }
        return `
        <button type="button" onclick="openPhotoViewerModal('${task.id}')"
            class="inline-flex items-center gap-1.5 text-[11px] font-bold bg-sky-50 hover:bg-sky-100 text-sky-600 dark:bg-sky-950/40 dark:hover:bg-sky-950 dark:text-sky-400 rounded-lg px-2.5 py-1.5 transition">
            <i class="fa-solid fa-images"></i> ${photoLabel}
        </button>${serials}`;
    }

    // Opens the shared photo viewer modal (defined in CoolingArt.html as
    // #photoViewerModal) with the given task's required repair photo slots. Tapping a
    // thumbnail zooms it in place (renderPhotoZoom) — no more opening the raw
    // data URL in a new tab, which some browsers just showed as a blank page.
    let photoViewerCurrentTaskId = null;

    function openPhotoViewerModal(taskId) {
        photoViewerCurrentTaskId = taskId;
        renderPhotoViewerGrid(taskId);
        const modal = document.getElementById('photoViewerModal');
        if (modal) modal.classList.remove('hidden');
        const task = state.tasks.find(t => t.id === taskId);
        if (!task || !canChangePlate(task)) return;
        for (const [slot] of repairPhotoSlots(task)) {
            const src = task.repairPhotos?.[slot];
            const key = repairPhotoDbKey(taskId, slot);
            const record = task.repairSerials?.[slot];
            if (typeof src !== 'string' || plateScans.has(key) || (record?.value && record?.model)) continue;
            const version = record?.captured || stableHash(src);
            if (viewerScans.get(key) === version) continue;
            viewerScans.set(key, version);
            scanPlate(taskId, slot, null, true, true);
        }
    }

    function renderPhotoViewerGrid(taskId) {
        const task = state.tasks.find(t => t.id === taskId);
        if (!task) return;
        const photos = task.repairPhotos || {};
        const titleEl = document.getElementById('photoViewerTitle');
        if (titleEl) titleEl.textContent = `${acId(task.id)} — ${task.title}`;
        const body = document.getElementById('photoViewerBody');
        if (body) {
            body.innerHTML = `
        <div class="pv-grid">
            ${repairPhotoSlots(task).map(([key, lbl]) => photos[key] ? `
                <article class="pv-card">
                    <button type="button" onclick="renderPhotoZoom('${key}')" class="pv-photo">
                        ${repairPhotoImgHtml(taskId, key, 'pv-image', photos[key])}
                        <span><i class="fa-solid fa-magnifying-glass-plus"></i> ${L('Enlarge','تكبير')}</span>
                    </button>
                    <div class="pv-info">
                        <h4>${escapeHtml(L(...lbl))}</h4>
                        ${viewerReading(task, key)}
                    </div>
                </article>` : '').join('')}
        </div>`;
        }
    }

    function enablePlateCrop(task, slot) {
        const frame = document.getElementById('plateCrop');
        const img = frame?.querySelector('img');
        if (!img || !canChangePlate(task)) return;
        const selection = frame.querySelector('span');
        const point = e => {
            const b = img.getBoundingClientRect();
            return [Math.min(1, Math.max(0, (e.clientX-b.left)/b.width)), Math.min(1, Math.max(0, (e.clientY-b.top)/b.height))];
        };
        let start;
        frame.onpointerdown = e => {
            if (!e.isPrimary || !img.naturalWidth) return;
            frame.setPointerCapture(e.pointerId);
            start = point(e);
            selection.hidden = true;
        };
        frame.onpointermove = e => {
            if (!start || !e.isPrimary) return;
            const [x,y] = point(e);
            selection.hidden = false;
            Object.assign(selection.style, { left: Math.min(x,start[0])*100+'%', top: Math.min(y,start[1])*100+'%',
                width: Math.abs(x-start[0])*100+'%', height: Math.abs(y-start[1])*100+'%' });
        };
        frame.onpointercancel = () => { start = null; selection.hidden = true; };
        frame.onpointerup = async e => {
            if (!start || !e.isPrimary) return;
            const [x,y] = point(e), [a,b] = start;
            start = null;
            const w = Math.abs(x-a), h = Math.abs(y-b);
            if (w*img.naturalWidth < 24 || h*img.naturalHeight < 8) { selection.hidden = true; return; }
            const original = plateSource(task, slot);
            try {
                const src = await loadPlateImage(img.src);
                const current = state.tasks.find(t => t.id === task.id);
                if (!current || plateSource(current, slot) !== original || !frame.isConnected) return;
                const crop = plateCanvas(src, { x: Math.min(x,a)*src.naturalWidth, y: Math.min(y,b)*src.naturalHeight,
                    w: w*src.naturalWidth, h: h*src.naturalHeight });
                scanPlate(task.id, slot, crop);
            } catch {
                showToast(L('Could not read the selection. Enter the number manually.', 'تعذرت قراءة الجزء المحدد. أدخل الرقم يدوياً.'), 'error');
            }
        };
    }

    // Swaps the modal body to a single, large view of one photo, with a Back
    // link that restores the grid — the click stays inside the modal instead of
    // following a data: URL out to a new (often blank-looking) tab.
    function renderPhotoZoom(key) {
        const taskId = photoViewerCurrentTaskId;
        const task = state.tasks.find(t => t.id === taskId);
        if (!task) return;
        const photos = task.repairPhotos || {};
        if (!photos[key]) return;
        const lbl = (repairPhotoSlots(task).find(([k]) => k === key) || [null, ['', '']])[1];
        const body = document.getElementById('photoViewerBody');
        if (body) {
            body.innerHTML = `
        <div class="space-y-3">
            <button type="button" onclick="renderPhotoViewerGrid('${taskId}')"
                class="inline-flex items-center gap-1.5 text-[11px] font-bold text-sky-500 hover:text-sky-600 hover:underline">
                <i class="fa-solid fa-arrow-left"></i> ${L('Back to all photos', 'الرجوع لكل الصور')}
            </button>
            <div class="pv-zoom">
                <div>
                    <div id="plateCrop">${repairPhotoImgHtml(taskId, key, 'pv-large', photos[key])}<span hidden></span></div>
                    ${canChangePlate(task) ? `<p class="pv-hint">${L('Drag a box around the label to scan that area.', 'اسحب لتحديد الملصق وقراءة الجزء المحدد.')}</p>` : ''}
                </div>
                <div class="pv-info"><h4>${escapeHtml(L(...lbl))}</h4>${viewerReading(task, key)}</div>
            </div>
        </div>`;
            enablePlateCrop(task, key);
        }
    }

    function closePhotoViewerModal() {
        const modal = document.getElementById('photoViewerModal');
        if (modal) modal.classList.add('hidden');
        photoViewerCurrentTaskId = null;
    }

    // The upload slots shown WHILE the job is still In Progress — filled in
    // right after the money is collected, and required before "Mark as Done"
    // will go through. Not shown for the withdraw/workshop phases, which are
    // in-between handoff steps that don't collect money or close out the repair.
    function renderRepairPhotosInput(task) {
        if (task.orderType !== 'Tech Fix Service') return '';
        const phase = getTaskPhase(task);
        if (phase === 'withdraw' || phase === 'workshop') return '';
        const photos = task.repairPhotos || {};
        return `
    <div class="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-3 space-y-2">
        <span class="block text-[10px] font-extrabold uppercase text-slate-500"><i class="fa-solid fa-camera me-1"></i>${L(`Add ${repairPhotoSlots(task).length} repair photos before finishing`, `أضف ${repairPhotoSlots(task).length} صور قبل إنهاء المهمة`)}</span>
        <div class="grid grid-cols-1 sm:grid-cols-2 ${isNonAcAppliance(task) ? '' : 'lg:grid-cols-4'} gap-3 text-[10px]">
            ${repairPhotoSlots(task).map(([key, lbl]) => `
                <div class="space-y-1.5 p-2 bg-white dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-800 shadow-sm">
                    <span class="block font-bold text-slate-600 dark:text-slate-300 truncate">${escapeHtml(L(lbl[0], lbl[1]))}</span>
                    ${photos[key] ? repairPhotoImgHtml(task.id, key, 'w-full h-16 object-cover rounded-lg border border-emerald-300 dark:border-emerald-700 mb-1 bg-slate-100 dark:bg-slate-800', photos[key]) : ''}
                    ${plateSlots.has(key) && !photos[key] ? `<span class="block text-slate-500">${L('Keep the model and serial in focus.', 'صوّر الموديل والرقم التسلسلي بوضوح.')}</span>` : plateField(task, key)}
                    ${photos[key] === true ? `<span class="block text-amber-600">${L('Waiting for upload from this phone', 'بانتظار رفع الصورة من الهاتف')}</span>` :
                        (typeof photos[key] === 'string' && photos[key].startsWith('data:image/') ? `<span class="block text-amber-600">${L('Preview saved; cloud sync pending', 'النسخة المصغرة محفوظة؛ رفع السحابة معلق')}</span>` :
                        (typeof photos[key] === 'string' && photos[key].startsWith('https://') ? `<span class="block text-emerald-600">${L('Uploaded', 'تم الرفع')}</span>` : ''))}
                    <div class="flex flex-col gap-1.5 pt-1">
                        <label class="flex-1 cursor-pointer inline-flex items-center justify-center gap-1.5 bg-emerald-500 hover:bg-emerald-600 text-white font-extrabold py-2 px-2.5 rounded-xl text-xs transition shadow-sm hover:scale-[1.02] active:scale-[0.98]">
                            <i class="fa-solid fa-camera text-xs"></i> ${L('Take Photo', 'التقاط صورة')}
                            <input type="file" accept="image/*" capture="environment" id="rp-cam-${task.id}-${key}" onchange="previewRepairPhoto('${task.id}', '${key}', this)" class="hidden">
                        </label>
                    </div>
                </div>`).join('')}
        </div>
        ${repairPhotoSlots(task).some(([slot]) => (typeof photos[slot] === 'string' && photos[slot].startsWith('data:image/')) || photos[slot] === true)
            ? `<button type="button" onclick="syncPendingRepairPhotos()" class="text-xs font-bold text-sky-600 underline">${L('Retry cloud upload', 'إعادة محاولة رفع الصور')}</button>` : ''}
    </div>`;
    }

    // A photo never counts as uploaded just because a file was selected. First save a
    // visible, compact copy in the shared task record, then attempt a full cloud upload.
    // This also prevents the admin from seeing a white placeholder for a `true` flag.
    async function previewRepairPhoto(taskId, key, input) {
        const file = input.files && input.files[0];
        if (!file) return;
        input.value = '';
        const target = state.tasks.find(t => t.id === taskId);
        if (!target || !repairPhotoSlots(target).some(([slot]) => slot === key)) return;
        const photoKey = repairPhotoDbKey(taskId, key);
        const selection = Symbol();
        photoSelections.set(photoKey, selection);
        try {
            const dataUrl = await readImageFileAsDataUrl(file, plateSlots.has(key) ? 2400 : 1000, plateSlots.has(key) ? 0.92 : 0.80);
            if (photoSelections.get(photoKey) !== selection) return;
            repairPhotoCache[repairPhotoDbKey(taskId, key)] = dataUrl;
            const captured = plateSlots.has(key) ? Math.max(Date.now(), (target.repairSerials?.[key]?.captured || 0) + 1) : undefined;
            // Store the capture version with the backup so a retry can't upload a previous serial plate.
            await saveRepairPhotoToDb(taskId, key, dataUrl, captured).catch(err => {
                console.warn('[Repair photo] IndexedDB backup failed:', err);
            });
            const small = await shrinkDataUrl(dataUrl, 480, 0.45);
            const task = state.tasks.find(t => t.id === taskId);
            if (!task || photoSelections.get(photoKey) !== selection) return;
            task.repairPhotos = { ...(task.repairPhotos || {}), [key]: small };
            if (plateSlots.has(key)) {
                task.repairSerials ||= {};
                task.repairSerials[key] = { captured, updated: captured, value: '', manual: false };
                scanPlate(taskId, key, dataUrl);
            }
            try { saveState(); }
            catch (storageError) {
                // Even if the phone's browser storage is full, still try to upload the
                // real photo to Supabase. A public URL uses much less local space.
                console.warn('[Repair photo] local quota full; trying cloud upload:', storageError);
            }
            if (getCurrentViewId() === 'tech-home') renderTechHome();
            else if (getCurrentViewId() === 'tech-dashboard') renderTechDashboard();
            else renderAdminDashboard();
            // Upload and validate. If it fails, the compact shared copy remains visible.
            await uploadRepairPhotoToCloud(taskId, key, dataUrl, captured);
        } catch (err) {
            console.warn('[Repair photo] failed to process image:', err);
            showToast(L('Could not save the photo. Please take it again.', 'تعذر حفظ الصورة. يرجى التقاطها مرة أخرى.'), 'error');
        } finally {
            if (photoSelections.get(photoKey) === selection) photoSelections.delete(photoKey);
        }
    }

    // Public links only work if the Storage bucket is public and the authenticated
    // technician has INSERT permission. Check readability before publishing the URL.
    async function uploadRepairPhotoToCloud(taskId, slot, dataUrl, captured) {
        if (!supabaseClient) return false;
        try {
            const blob = await (await fetch(dataUrl)).blob();
            const path = `repair/${encodeURIComponent(taskId)}-${slot}-${Date.now()}.jpg`;
            const { error } = await supabaseClient.storage.from(CLOUD_BUCKET).upload(path, blob,
                { contentType: blob.type || 'image/jpeg', upsert: false });
            if (error) throw error;
            const url = supabaseClient.storage.from(CLOUD_BUCKET).getPublicUrl(path).data.publicUrl;
            // getPublicUrl() constructs a URL but doesn't test bucket read access.
            const check = await fetch(url, { method: 'GET', cache: 'no-store' });
            if (!check.ok || !String(check.headers.get('content-type') || '').startsWith('image/')) {
                throw new Error('Uploaded image cannot be viewed publicly. Check site-media bucket visibility and read policy.');
            }
            const task = state.tasks.find(t => t.id === taskId);
            if (!task || task.repairSerials?.[slot]?.captured !== captured) return false;
            task.repairPhotos = { ...(task.repairPhotos || {}), [slot]: url };
            repairPhotoCache[repairPhotoDbKey(taskId, slot)] = url;
            saveState();
            if (getCurrentViewId() === 'tech-home') renderTechHome();
            else if (getCurrentViewId() === 'tech-dashboard') renderTechDashboard();
            else if (getCurrentViewId() === 'admin-dashboard' || getCurrentViewId() === 'dashboard') renderAdminDashboard();
            return true;
        } catch (err) {
            console.warn('[Repair photo] cloud upload failed:', err);
            if (!repairPhotoWarned) {
                repairPhotoWarned = true;
                showToast(L('Photo saved as a compressed preview. Cloud upload failed; check site-media Storage permissions and reconnect this phone.',
                    'تم حفظ نسخة مصغّرة للصورة. فشل الرفع للسحابة؛ تحقق من صلاحيات التخزين وأعد الاتصال من الهاتف.'), 'error', 8000);
            }
            return false; // Never replace a real preview with a `true` placeholder.
        }
    }
    let repairPhotoWarned = false;
    function shrinkDataUrl(dataUrl, maxDim, quality) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
                let w = img.width, h = img.height;
                if (w > maxDim) { h = Math.round(h * maxDim / w); w = maxDim; }
                const c = document.createElement('canvas'); c.width = w; c.height = h;
                c.getContext('2d').drawImage(img, 0, 0, w, h);
                resolve(c.toDataURL('image/jpeg', quality));
            };
            img.onerror = reject;
            img.src = dataUrl;
        });
    }

    // Photos taken before this fix (or while offline) only exist on the technician's phone. Whenever
    // that phone is open, push them to the cloud so the admin can finally see them.
    let repairPhotoSyncBusy = false;
    async function syncPendingRepairPhotos() {
        if (repairPhotoSyncBusy || !supabaseClient || !state.currentUser || state.currentUser.role !== 'technician') return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
        repairPhotoSyncBusy = true;
        try {
            for (const task of state.tasks) {
                if (!isTaskAssignedTo(task, state.currentUser.username)) continue;
                for (const [slot] of repairPhotoSlots(task)) {
                    const value = (task.repairPhotos || {})[slot];
                    if (!value || (typeof value === 'string' && /^https:\/\//i.test(value))) continue;
                    const captured = task.repairSerials?.[slot]?.captured;
                    const saved = await loadRepairPhotoFromDb(task.id, slot, captured).catch(() => null);
                    const dataUrl = saved || (typeof value === 'string' && value.startsWith('data:image/') ? value : null);
                    if (dataUrl) await uploadRepairPhotoToCloud(task.id, slot, dataUrl, captured);
                }
            }
        } finally { repairPhotoSyncBusy = false; }
    }
    setTimeout(syncPendingRepairPhotos, 6000);
    setInterval(syncPendingRepairPhotos, 30000);
    window.addEventListener('online', syncPendingRepairPhotos);

    // Collects the required repair photos already picked on the task (via
    // previewRepairPhoto) and reports which ones, if any, are still missing.
    function getMissingRepairPhotoLabels(task) {
        const photos = task.repairPhotos || {};
        return repairPhotoSlots(task).filter(([key]) => typeof photos[key] !== 'string' ||
            (!/^https:\/\//i.test(photos[key]) && !photos[key].startsWith('data:image/')))
            .map(([, lbl]) => L(lbl[0], lbl[1]));
    }

    // ================= TECHNICIAN HOME (ACTIVE TASKS) =================
    // A lightweight "Home" for technicians — just what's on their plate right
    // now (Open + In Progress), so they don't have to wade through history to
    // see today's work.
    function renderTechHome() {
        state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
        state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;

        if (!state.currentUser || state.currentUser.role !== 'technician') return;

        const greeting = document.getElementById('techHomeGreeting');
        if (greeting) greeting.textContent = `Welcome back, ${state.currentUser.name || state.currentUser.username}`;

        const dateBox = document.getElementById('techHomeDate');
        if (dateBox) {
            dateBox.innerHTML = `<i class="fa-solid fa-calendar-day mr-1.5"></i>${new Date().toLocaleDateString(state.currentLang === 'ar' ? 'ar-EG' : 'en-US', { weekday: 'long', month: 'short', day: 'numeric' })}`;
        }

        // A delayed fix is hidden from the worker (as if finished) until its delay date arrives.
        const allMine = state.tasks.filter(t => isTaskAssignedTo(t, state.currentUser.username) && getDelayState(t) !== 'delayed');
        // The technician's dashboard is about TODAY: what is due or was assigned today, plus anything already started.
        const myTasks = allMine.filter(isTaskForToday);
        const olderOpen = allMine.filter(t => t.status === 'Open' && !isTaskForToday(t)).length;
        const openCount = myTasks.filter(t => t.status === 'Open').length;
        const progressCount = myTasks.filter(t => t.status === 'In Progress').length;
        const activeTasks = myTasks.filter(t => t.status === 'Open' || t.status === 'In Progress');

        const statsGrid = document.getElementById('techHomeStatsGrid');
        if (statsGrid) {
            statsGrid.innerHTML = `
            <div class="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 flex items-center gap-4">
                <div class="w-12 h-12 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-500 flex items-center justify-center text-xl shrink-0"><i class="fa-solid fa-bolt"></i></div>
                <div>
                    <span class="text-xs font-bold text-slate-400 uppercase">Active Right Now</span>
                    <h3 class="text-2xl font-extrabold mt-0.5">${activeTasks.length}</h3>
                </div>
            </div>
            <div class="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 flex items-center gap-4">
                <div class="w-12 h-12 rounded-2xl bg-amber-100 dark:bg-amber-950 text-amber-500 flex items-center justify-center text-xl shrink-0"><i class="fa-solid fa-hourglass-half"></i></div>
                <div>
                    <span class="text-xs font-bold text-slate-400 uppercase">Open</span>
                    <h3 class="text-2xl font-extrabold text-amber-500 mt-0.5">${openCount}</h3>
                </div>
            </div>
            <div class="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 flex items-center gap-4">
                <div class="w-12 h-12 rounded-2xl bg-sky-100 dark:bg-sky-950 text-sky-500 flex items-center justify-center text-xl shrink-0"><i class="fa-solid fa-screwdriver-wrench"></i></div>
                <div>
                    <span class="text-xs font-bold text-slate-400 uppercase">In Progress</span>
                    <h3 class="text-2xl font-extrabold text-sky-500 mt-0.5">${progressCount}</h3>
                </div>
            </div>
        `;
        }

        const grid = document.getElementById('techHomeTaskGrid');
        if (grid) {
            // Oldest first — whatever's been waiting longest surfaces at the top of its lane.
            const byOldest = (a, b) => (getTaskWaitingSince(a) || new Date(a.createdDate || 0)) - (getTaskWaitingSince(b) || new Date(b.createdDate || 0));
            // Most-recently-accepted first — so the task a technician just accepted
            // stays pinned at the top of "In Progress" instead of sinking under
            // older jobs, making it easy to find again.
            const byMostRecentlyAccepted = (a, b) => new Date(b.acceptedAt || b.assignedAt || b.createdDate || 0) - new Date(a.acceptedAt || a.assignedAt || a.createdDate || 0);
            const openSorted = myTasks.filter(t => t.status === 'Open' && !t.delay).sort(byOldest);
            const progressSorted = myTasks.filter(t => t.status === 'In Progress' && !t.delay).sort(byMostRecentlyAccepted);
            // Fixes that are due back from a delay come first.
            const returnedSorted = myTasks.filter(t => getDelayState(t) === 'returned').sort((a, b) => a.delay.until.localeCompare(b.delay.until));

            if (openSorted.length + progressSorted.length + returnedSorted.length === 0) {
                grid.innerHTML = `
                <div class="flex flex-col items-center justify-center py-16 text-center bg-white dark:bg-slate-900 rounded-3xl border border-dashed border-slate-200 dark:border-slate-800">
                    <div class="w-14 h-14 rounded-2xl bg-sky-50 dark:bg-slate-800 text-sky-400 flex items-center justify-center text-2xl mb-4">
                        <i class="fa-solid fa-mug-hot"></i>
                    </div>
                    <h3 class="font-bold text-sm text-slate-600 dark:text-slate-300">Nothing on your plate</h3>
                    <p class="text-xs text-slate-400 mt-1">${L('You have no tasks for today.', 'ليس لديك مهام لليوم.')}</p>
                </div>
            `;
            } else {
                const lane = (label, icon, colorClass, tasks) => tasks.length ? `
                <div class="flex items-center gap-2 mt-2 first:mt-0">
                    <i class="fa-solid ${icon} ${colorClass} text-xs"></i>
                    <h4 class="text-[11px] font-extrabold uppercase tracking-wide ${colorClass}">${label}</h4>
                    <span class="text-[10px] font-bold text-slate-400">(${tasks.length})</span>
                </div>
                ${tasks.map(task => renderTechTaskCard(task)).join('')}
            ` : '';
                grid.innerHTML =
                    lane(L('Back From Delay — Due Now', 'عادت من التأجيل — مستحقة الآن'), 'fa-calendar-check', 'text-teal-500', returnedSorted) +
                    lane(L('Needs Your Action', 'بحاجة لإجراء منك'), 'fa-hourglass-half', 'text-amber-500', openSorted) +
                    lane(L('In Progress', 'قيد التنفيذ'), 'fa-screwdriver-wrench', 'text-sky-500', progressSorted);
            }
        }
        if (grid && olderOpen > 0) {
            grid.insertAdjacentHTML('beforeend', `<p class="text-center text-[11px] font-bold text-slate-400 py-2"><i class="fa-regular fa-calendar me-1"></i>${L(`${olderOpen} earlier open task(s) are not shown here. Ask the admin to re-assign them for today.`, `${olderOpen} مهمة مفتوحة سابقة غير معروضة هنا. اطلب من المسؤول إعادة تعيينها لليوم.`)}</p>`);
        }
        checkTechNotifications();
        renderLocationShareControl();
    }

    // ================= TECHNICIAN DASHBOARD (COMPLETED TASK LOG) =================
    // A separate, history-first "Dashboard" for technicians — a chronological
    // record of tasks they've already finished, distinct from Home (which only
    // shows what's still active).
    function renderTechDashboard() {
        state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
        state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;

        if (!state.currentUser || state.currentUser.role !== 'technician') return;

        const greeting = document.getElementById('techDashGreeting');
        if (greeting) greeting.textContent = `${L('Today\'s Tasks', 'مهام اليوم')} — ${state.currentUser.name || state.currentUser.username}`;

        const dateBox = document.getElementById('techDashDate');
        if (dateBox) {
            dateBox.innerHTML = `<i class="fa-solid fa-calendar-day mr-1.5"></i>${new Date().toLocaleDateString(state.currentLang === 'ar' ? 'ar-EG' : 'en-US', { weekday: 'long', month: 'short', day: 'numeric' })}`;
        }

        const myTasks = state.tasks.filter(t => isTaskAssignedTo(t, state.currentUser.username));
        const completedTasks = myTasks.filter(t => t.status === 'Done');

        // Today only: no week / month numbers and no older tasks on this page.
        const todayKey = new Date().toDateString();
        const todayTasks = completedTasks.filter(t => { const d = getTaskCompletionDate(t); return d && d.toDateString() === todayKey; });

        const statsGrid = document.getElementById('techStatsGrid');
        if (statsGrid) {
            statsGrid.innerHTML = `
            <div class="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800">
                <span class="text-xs font-bold text-slate-400 uppercase">${L('Completed Today', 'المنجز اليوم')}</span>
                <h3 class="text-2xl font-extrabold text-emerald-500 mt-1">${todayTasks.length}</h3>
            </div>
        `;
        }

        // Sorted chronologically, most recently completed first — a log, not a
        // to-do list, so no filter tabs and no way to flip status from here.
        const sorted = [...todayTasks].sort((a, b) => (getTaskCompletionDate(b) || new Date(b.createdDate)) - (getTaskCompletionDate(a) || new Date(a.createdDate)));

        const grid = document.getElementById('techTaskGrid');
        if (grid) {
            if (sorted.length === 0) {
                grid.innerHTML = `
                <div class="md:col-span-2 flex flex-col items-center justify-center py-16 text-center bg-white dark:bg-slate-900 rounded-3xl border border-dashed border-slate-200 dark:border-slate-800">
                    <div class="w-14 h-14 rounded-2xl bg-sky-50 dark:bg-slate-800 text-sky-400 flex items-center justify-center text-2xl mb-4">
                        <i class="fa-solid fa-clock-rotate-left"></i>
                    </div>
                    <h3 class="font-bold text-sm text-slate-600 dark:text-slate-300">${L('No tasks completed today yet', 'لم تنجز أي مهمة اليوم بعد')}</h3>
                    <p class="text-xs text-slate-400 mt-1">${L('Tasks you mark "Done" from Home today will show up here.', 'المهام التي تنهيها اليوم من الصفحة الرئيسية ستظهر هنا.')}</p>
                </div>
            `;
            } else {
                grid.innerHTML = sorted.map(task => renderTechLogEntry(task)).join('');
            }
        }
    }

    // A read-only log row for a completed task — no status control, since the
    // log is a record of past work rather than something to action.
    function renderTechLogEntry(task) {
        const priorityBadgeStyle = {
            Urgent: 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400',
            High: 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400',
            Normal: 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-400'
        };
        const badgeStyle = priorityBadgeStyle[task.priority] || priorityBadgeStyle.Normal;

        // Once the customer has sent feedback the job can't be reopened.
        const order = task.orderId ? state.orders.find(o => o.id === task.orderId) : null;
        const locked = !!(order && order.customerFeedback);
        const undoArea = task.handedOff
            ? `<span class="text-xs font-bold text-slate-400"><i class="fa-solid fa-share"></i> ${L('Sent to', 'تم التحويل إلى')}: ${escapeHtml(getPhaseLabel(task.handedOffTo))}</span>`
            : locked
                ? `<span class="text-xs font-bold text-slate-400"><i class="fa-solid fa-lock"></i> ${L('Customer feedback received', 'تم استلام تقييم العميل')}</span>`
                : `<button onclick="updateTaskStatus('${task.id}', 'In Progress')"
                class="text-xs font-extrabold bg-slate-100 hover:bg-amber-100 text-slate-600 hover:text-amber-700 dark:bg-slate-800 dark:hover:bg-amber-950 dark:text-slate-200 rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center gap-1.5 min-h-[40px]">
                <i class="fa-solid fa-rotate-left"></i> ${L('Undo Done', 'تراجع عن الإنجاز')}
            </button>`;

        return `
        <div class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 border-l-emerald-500 p-5 space-y-3 shadow-sm">
            <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                    <span class="text-[10px] font-mono text-slate-400">${acId(task.id)}</span>
                    <h3 class="font-bold text-sm mt-0.5">${escapeHtml(task.title)}</h3>
                ${applianceBadge(task)}
                </div>
                <span class="text-[10px] font-extrabold uppercase px-2.5 py-1 rounded-full shrink-0 ${badgeStyle}">${task.priority}</span>
            </div>
            ${renderTaskDescription(task)}
            ${renderReceivedLine(task)}
            ${renderTechNoteView(task)}
            <div class="flex items-center justify-between gap-3 flex-wrap pt-3 border-t border-slate-100 dark:border-slate-800">
                <span class="text-[11px] text-emerald-500 font-bold flex items-center gap-1.5">
                    <i class="fa-solid fa-circle-check"></i> Completed ${escapeHtml(formatDateTime(task.completedAt || task.completedDate))}
                </span>
                <div class="flex items-center gap-2">
                    ${renderRepairPhotosIcon(task)}
                    ${undoArea}
                    <span class="text-[10px] font-extrabold uppercase px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400">Done</span>
                </div>
            </div>
        </div>
    `;
    }

    // Customer location box on a technician's task card: area name plus GPS pin.
    function renderTechLocationBox(task) {
        const loc = getTaskLocation(task);
        if (!loc.label && !loc.coords) return '';
        const areaText = loc.label ? escapeHtml(getLocationLabel(loc.label)) : L('Customer location', 'موقع العميل');
        const pinPart = loc.coords ? `
        <div class="flex flex-wrap gap-2 pt-1">
            <a href="https://www.google.com/maps/dir/?api=1&amp;destination=${loc.coords.lat},${loc.coords.lng}" target="_blank" rel="noopener noreferrer"
                class="text-xs font-extrabold bg-sky-500 hover:bg-sky-600 text-white rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center gap-1.5 min-h-[40px]">
                <i class="fa-solid fa-diamond-turn-right me-1"></i>${L('Navigate', 'ابدأ الملاحة')}
            </a>
            <a href="${buildMapsUrl(loc.coords)}" target="_blank" rel="noopener noreferrer"
                class="text-xs font-extrabold bg-white dark:bg-slate-800 border border-sky-200 dark:border-sky-800 text-sky-600 dark:text-sky-300 rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center gap-1.5 min-h-[40px]">
                <i class="fa-solid fa-location-dot me-1"></i>${L('Open in Maps', 'فتح الخريطة')}
            </a>
        </div>
    ` : `<p class="text-[11px] text-slate-400">${L('The customer did not share a GPS pin for this job.', 'لم يشارك العميل موقع GPS لهذه المهمة.')}</p>`;

        return `
        <div class="rounded-xl bg-sky-50 dark:bg-sky-950/40 border border-sky-100 dark:border-sky-900 p-3 space-y-2">
            <div class="flex items-center gap-2 text-xs font-bold text-sky-700 dark:text-sky-300">
                <i class="fa-solid fa-location-dot"></i><span>${areaText}</span>
            </div>
            ${pinPart}
        </div>
    `;
    }

    // While a fix is delayed it is hidden from the technician and the assistant completely:
    // only CS and the Admin see it (and why). Once the delay date arrives it comes back with this banner.
    function renderTaskDelayBlock(task) {
        if (getDelayState(task) !== 'returned') return '';
        return `
        <div class="rounded-xl border p-3 flex items-center justify-between gap-3 flex-wrap bg-teal-50 dark:bg-teal-950/30 border-teal-200 dark:border-teal-900">
            <span class="flex items-center gap-1.5 text-[10px] font-extrabold uppercase text-teal-700 dark:text-teal-400">
                <i class="fa-solid fa-calendar-check"></i> ${L('Back from delay — due', 'عاد من التأجيل — موعده')} ${escapeHtml(task.delay.until)}
            </span>
            <button type="button" onclick="resumeDelayedTask('${task.id}')"
                class="text-[11px] font-extrabold bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 transition">
                <i class="fa-solid fa-play me-1"></i>${L('Resume now', 'استئناف الآن')}
            </button>
        </div>`;
    }

    // "Delay" button, next to the other buttons of an accepted (In Progress) fix.
    function renderDelayButton(task) {
        if (task.status !== 'In Progress' || !isFixTask(task) || task.delay) return '';
        return `
                        <button onclick="openDelayModal('${task.id}')"
                            class="text-xs font-extrabold bg-fuchsia-100 hover:bg-fuchsia-200 text-fuchsia-700 dark:bg-fuchsia-950 dark:hover:bg-fuchsia-900 dark:text-fuchsia-300 rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center justify-center gap-2">
                            <i class="fa-solid fa-calendar-xmark"></i> ${L('Delay', 'تأجيل')}
                        </button>`;
    }

    function openDelayModal(taskId) {
        const task = state.tasks.find(t => t.id === taskId);
        if (!task) return;
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        const minDate = getLocalDateString(tomorrow);
        const current = task.delay || {};
        openDynamicModal(`
            <div class="flex justify-between items-center border-b border-slate-100 dark:border-slate-800 pb-3">
                <h3 class="font-bold text-lg">${L('Delay this fix', 'تأجيل الإصلاح')}</h3>
                <button type="button" onclick="closeDynamicModal()" class="text-slate-400 hover:text-slate-600 dark:hover:text-white"><i class="fa-solid fa-xmark text-lg"></i></button>
            </div>
            <div class="space-y-4 text-xs">
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">${L('Delay date (when the fix returns)', 'تاريخ التأجيل (موعد عودة الإصلاح)')}</label>
                    <input type="date" id="delayDate" min="${minDate}" value="${escapeHtml(current.until || '')}" class="${STAFF_INPUT_CLS}">
                </div>
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">${L('Reason (customer circumstances)', 'السبب (ظروف العميل)')}</label>
                    <textarea id="delayReason" rows="3" maxlength="300" placeholder="${escapeHtml(L('e.g., Customer is travelling until the weekend', 'مثال: العميل مسافر حتى نهاية الأسبوع'))}" class="${STAFF_INPUT_CLS}">${escapeHtml(current.reason || '')}</textarea>
                </div>
                <div class="flex items-center justify-end gap-2">
                    <button type="button" onclick="closeDynamicModal()" class="text-xs font-extrabold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-xl px-4 py-2.5 transition">${L('Cancel', 'إلغاء')}</button>
                    <button type="button" onclick="saveTaskDelay('${task.id}')" class="text-xs font-extrabold bg-fuchsia-500 hover:bg-fuchsia-600 text-white rounded-xl px-4 py-2.5 transition">${L('Save delay', 'حفظ التأجيل')}</button>
                </div>
            </div>`);
    }

    function refreshAfterTaskChange() {
        const current = getCurrentViewId();
        if (current === 'tech-home') renderTechHome();
        else if (current === 'tech-dashboard') renderTechDashboard();
        else renderAdminDashboard();
    }

    function saveTaskDelay(taskId) {
        state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
        const task = state.tasks.find(t => t.id === taskId);
        if (!task || !state.currentUser) return;
        if (state.currentUser.role !== 'technician' || !isTaskAssignedTo(task, state.currentUser.username)) {
            showToast('You can only delay your own assigned tasks.', 'error');
            return;
        }
        if (task.status !== 'In Progress') {
            showToast(L('Accept the task first.', 'اقبل المهمة أولاً.'), 'error');
            return;
        }
        if (!isFixTask(task)) {
            showToast(L('Only a fix can be delayed.', 'يمكن تأجيل الإصلاحات فقط.'), 'error');
            return;
        }
        const until = document.getElementById('delayDate').value;
        const reason = document.getElementById('delayReason').value.trim();
        if (!until || until <= getLocalDateString()) {
            showToast(L('Choose a delay date after today.', 'اختر تاريخ تأجيل بعد اليوم.'), 'error');
            return;
        }
        if (!reason) {
            showToast(L('Please write the reason for the delay.', 'يرجى كتابة سبب التأجيل.'), 'error');
            return;
        }
        task.delay = { until, reason, by: state.currentUser.username, at: new Date().toISOString() };
        saveState();
        closeDynamicModal();
        showToast(L(`Fix delayed until ${until}. It now shows only to Customer Services and the Admin.`, `تم تأجيل الإصلاح حتى ${until}. يظهر الآن لخدمة العملاء والمدير فقط.`), 'success');
        refreshAfterTaskChange();
    }

    // Takes the fix off hold (early, or after its delay date arrived).
    function resumeDelayedTask(taskId) {
        state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
        const task = state.tasks.find(t => t.id === taskId);
        if (!task || !state.currentUser) return;
        const isTaskManager = isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr';
        const isWorkerOnTask = state.currentUser.role === 'technician' && isTaskAssignedTo(task, state.currentUser.username);
        if (!isTaskManager && !isWorkerOnTask) {
            showToast('You can only update your own assigned tasks.', 'error');
            return;
        }
        task.delay = null;
        if (task.status === 'Open') task.assignedAt = new Date().toISOString(); // restart the 4-hour accept window
        saveState();
        showToast(L('Fix resumed.', 'تم استئناف الإصلاح.'), 'success');
        refreshAfterTaskChange();
    }

    function renderTechTaskCard(task) {
        const priorityCardStyle = {
            Urgent: 'border-l-red-500',
            High: 'border-l-amber-500',
            Normal: 'border-l-sky-500'
        };
        const priorityBadgeStyle = {
            Urgent: 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400',
            High: 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400',
            Normal: 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-400'
        };
        const cardBorder = priorityCardStyle[task.priority] || priorityCardStyle.Normal;
        const badgeStyle = priorityBadgeStyle[task.priority] || priorityBadgeStyle.Normal;
        const busyTask = state.currentUser && state.currentUser.role === 'technician' ? getTechBusyTask(state.currentUser.username, task.id) : null;
        const isDone = task.status === 'Done';
        const isRepair = task.orderType === 'Tech Fix Service';

        // Money received from the customer — entered while the job is in progress
        // and saved when the technician taps "Mark as Done".
        const phase = getTaskPhase(task);
        const moneyBlock = (task.status === 'In Progress' && isRepair && phase !== 'withdraw' && phase !== 'workshop') ? `
        <div class="rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-100 dark:border-emerald-900 p-3 space-y-1.5">
            <label for="amount-${task.id}" class="block text-[10px] font-extrabold uppercase text-emerald-700 dark:text-emerald-400">
                ${L('Money received from customer (EGP) *', 'المبلغ المستلم من العميل (جنيه) *')}
            </label>
            <input type="number" min="0" step="any" inputmode="decimal" id="amount-${task.id}" value="${task.amountReceived ?? ''}"
                placeholder="${L('Required — enter 0 if nothing was paid', 'مطلوب — اكتب 0 إذا لم يتم الدفع')}"
                class="w-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500">
            <label class="block text-[10px] font-extrabold uppercase text-emerald-700 dark:text-emerald-400 pt-1.5">${L('Payment method', 'طريقة الدفع')}</label>
            <select id="paymethod-${task.id}" class="w-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500">
                ${['Cash', 'InstaPay', 'Vodafone Cash'].map(m => `<option value="${m}" ${(task.paymentMethod || 'Cash') === m ? 'selected' : ''}>${m === 'Cash' ? L('Cash', 'نقدي') : m}</option>`).join('')}
            </select>
            <label class="block text-[10px] font-extrabold uppercase text-emerald-700 dark:text-emerald-400 pt-1.5">${L('InstaPay / Vodafone: payment number or reference *', 'انستا باي / فودافون: رقم العملية أو المرجع *')}</label>
            <input type="text" id="payref-${task.id}" value="${escapeHtml(task.paymentRef || '')}" maxlength="40" dir="ltr"
                placeholder="${L('Required if not cash', 'مطلوب إذا لم يكن نقداً')}"
                class="w-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500">
        </div>
    ` : '';

        return `
        <div class="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 ${cardBorder} p-5 space-y-3 shadow-sm ${isDone ? 'opacity-70' : ''}">
            <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                    <span class="text-[10px] font-mono text-slate-400">${acId(task.id)}</span>
                    ${!isDone ? `<span class="text-[10px] text-slate-400"> · <i class="fa-regular fa-clock"></i> ${formatElapsed(getTaskWaitingSince(task))}</span>` : ''}
                    <h3 class="font-bold text-sm mt-0.5 ${isDone ? 'line-through text-slate-400' : ''}">${escapeHtml(task.title)}</h3>
                ${applianceBadge(task)}
                    ${phase !== 'unit' ? `<span class="inline-flex items-center mt-1 px-2 py-0.5 rounded-full text-[9px] font-extrabold bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 uppercase">${escapeHtml(getPhaseLabel(phase))}</span>` : ''}
                </div>
                <span class="text-[10px] font-extrabold uppercase px-2.5 py-1 rounded-full shrink-0 ${badgeStyle}">${task.priority}</span>
            </div>
            ${renderTaskDescription(task)}
            ${renderTaskDelayBlock(task)}
            ${renderTechLocationBox(task)}
            ${moneyBlock}
            ${task.status === 'In Progress' ? renderRepairPhotosInput(task) : ''}
            ${task.status === 'In Progress' ? renderTechNoteInput(task) : (isDone ? renderTechNoteView(task) : '')}
            <div class="flex items-center justify-between gap-3 flex-wrap pt-3 border-t border-slate-100 dark:border-slate-800">
                <span class="text-[11px] text-slate-400 flex items-center gap-1.5">
                    <i class="fa-regular fa-calendar"></i> ${task.dueDate || 'No due date'}
                </span>
                ${task.status === 'Open' ? `
                    <div class="flex items-center gap-2">
                        <button onclick="declineTask('${task.id}')"
                            class="text-xs font-extrabold bg-slate-100 hover:bg-red-100 text-slate-600 hover:text-red-600 dark:bg-slate-800 dark:hover:bg-red-950 dark:text-slate-300 rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center justify-center gap-2 min-h-[42px]">
                            Decline
                        </button>
                        ${busyTask ? `<button type="button" disabled title="${escapeHtml(L('Finish your current task first', 'أنهِ مهمتك الحالية أولاً'))}"
                            class="text-xs font-extrabold bg-slate-100 text-slate-400 dark:bg-slate-800 dark:text-slate-500 rounded-xl px-4 py-2.5 inline-flex items-center justify-center gap-2 min-h-[42px] cursor-not-allowed">
                            <i class="fa-solid fa-lock"></i> ${L('Finish current task first', 'أنهِ المهمة الحالية أولاً')}
                        </button>` : `<button onclick="updateTaskStatus('${task.id}', 'In Progress')"
                            class="text-xs font-extrabold bg-sky-500 hover:bg-sky-600 text-white rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center justify-center gap-2 min-h-[42px]">
                            <i class="fa-solid fa-hand"></i> ${L('Accept Task', 'قبول المهمة')}
                        </button>`}
                    </div>
                ` : task.status === 'In Progress' ? `
                    <div class="flex items-center justify-end gap-2.5 flex-wrap">
                        <button onclick="updateTaskStatus('${task.id}', 'Open')"
                            class="text-xs font-extrabold bg-slate-100 hover:bg-amber-100 text-slate-600 hover:text-amber-700 dark:bg-slate-800 dark:hover:bg-amber-950 dark:text-slate-300 rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center justify-center gap-2 min-h-[42px]">
                            <i class="fa-solid fa-rotate-left"></i> ${L('Undo Accept', 'تراجع عن القبول')}
                        </button>
                        ${renderDelayButton(task)}
                        ${(PHASE_NEXT[phase] || []).includes('replace') ? `
                        <button onclick="handOffTask('${task.id}', 'replace')"
                            class="text-xs font-extrabold bg-rose-100 hover:bg-rose-200 text-rose-700 dark:bg-rose-950 dark:hover:bg-rose-900 dark:text-rose-300 rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center justify-center gap-2 min-h-[42px]">
                            <i class="fa-solid fa-gears"></i> ${L('Needs Piece', 'يحتاج قطعة')}
                        </button>` : ''}
                        ${(PHASE_NEXT[phase] || []).includes('withdraw') ? `
                        <button onclick="handOffTask('${task.id}', 'withdraw')"
                            class="text-xs font-extrabold bg-amber-100 hover:bg-amber-200 text-amber-700 dark:bg-amber-950 dark:hover:bg-amber-900 dark:text-amber-300 rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center justify-center gap-2 min-h-[42px]">
                            <i class="fa-solid fa-truck-ramp-box"></i> ${L('Need to Withdraw', 'بحاجة للسحب')}
                        </button>` : ''}
                        ${(PHASE_NEXT[phase] || []).includes('workshop') ? `
                        <button onclick="handOffTask('${task.id}', 'workshop')"
                            class="text-xs font-extrabold bg-violet-100 hover:bg-violet-200 text-violet-700 dark:bg-violet-950 dark:hover:bg-violet-900 dark:text-violet-300 rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center justify-center gap-2 min-h-[42px]">
                            <i class="fa-solid fa-industry"></i> ${L('Withdrawn – Fix in Workshop', 'تم السحب – إصلاح في الورشة')}
                        </button>` : ''}
                        ${(PHASE_NEXT[phase] || []).includes('return') ? `
                        <button onclick="handOffTask('${task.id}', 'return')"
                            class="text-xs font-extrabold bg-emerald-500 hover:bg-emerald-600 text-white rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center justify-center gap-2 min-h-[42px]">
                            <i class="fa-solid fa-truck-fast"></i> ${L('Fixed – Send Back', 'تم الإصلاح – إرجاع للعميل')}
                        </button>` : ''}
                        ${(phase === 'repair' || (PHASE_NEXT[phase] || []).length === 0) ? `
                        <button onclick="markTaskDone('${task.id}')"
                            class="text-xs font-extrabold bg-emerald-500 hover:bg-emerald-600 text-white rounded-xl px-4 py-2.5 transition shadow-sm hover:scale-[1.02] active:scale-[0.98] inline-flex items-center justify-center gap-2 min-h-[42px]">
                            <i class="fa-solid fa-circle-check"></i> Mark as Done
                        </button>` : ''}
                    </div>
                ` : `
                    <span class="text-[11px] font-extrabold uppercase px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400">Done</span>
                `}
            </div>
        </div>
    `;
    }

    // ---- Add / Edit Employee ----
    // null = adding a new employee, otherwise the id of the employee being edited.
    let editingStaffId = null;

    const STAFF_INPUT_CLS = 'w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-3 focus:outline-none focus:ring-2 focus:ring-sky-500';

    function renderStaffForm() {
        const box = document.getElementById('adminStaffFormBox');
        if (!box) return;
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) { box.innerHTML = ''; return; }

        const isRealHead = isTopAdmin(state.currentUser.role);
        const editing = editingStaffId ? state.users.find(u => u.id === editingStaffId) : null;
        const cats = getStaffCategories();
        const catOptions = Object.keys(cats)
            .map(k => `<option value="${escapeHtml(k)}">${escapeHtml(L(cats[k].en, cats[k].ar))}</option>`)
            .join('') + (isRealHead || (editing && editing.role === 'executive') ? `<option value="executive">${L('Executive Director', 'المدير التنفيذي')}</option>` : '');

        const title = document.getElementById('staffModalTitle');
        if (title) title.textContent = editing ? L('Edit Employee', 'تعديل الموظف') : L('Add Employee', 'إضافة موظف');

        box.innerHTML = `
            <form onsubmit="handleCreateStaffSubmit(event)" class="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">Category</label>
                    <select id="staffCategory" required onchange="updateStaffPositionOptions()" class="${STAFF_INPUT_CLS}">${catOptions}</select>
                </div>
                <div id="staffPositionWrap">
                    <label class="block font-bold uppercase text-slate-500 mb-1">Position</label>
                    <select id="staffPosition" required class="${STAFF_INPUT_CLS}"></select>
                </div>
                <div class="md:col-span-2">
                    <label class="block font-bold uppercase text-slate-500 mb-1">Full Name</label>
                    <input type="text" id="staffFullName" required placeholder="e.g., Mona Adel" class="${STAFF_INPUT_CLS}">
                </div>
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">Username</label>
                    <input type="text" id="staffUsername" ${editing ? 'readonly' : 'required'} placeholder="e.g., mona.cs" class="${STAFF_INPUT_CLS} ${editing ? 'opacity-60 cursor-not-allowed' : ''}">
                </div>
                ${editing ? `
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">${L('New Password', 'كلمة سر جديدة')}</label>
                    <input type="text" id="staffNewPassword" autocomplete="off" placeholder="${L('Leave empty to keep the current one', 'اتركها فارغة للإبقاء على الحالية')}" class="${STAFF_INPUT_CLS}">
                    <p class="text-[10px] text-slate-400 mt-1">${L('The username can\'t be changed. 6+ characters: letters, numbers, _', 'لا يمكن تغيير اسم المستخدم. 6 أحرف أو أكثر: حروف وأرقام و _')}</p>
                </div>` : `
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">Password</label>
                    <input type="text" id="staffPassword" required placeholder="Set a password" class="${STAFF_INPUT_CLS}">
                </div>`}
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">WhatsApp Number</label>
                    <input type="tel" id="staffWhatsApp" placeholder="e.g., 01098765432" maxlength="11" inputmode="numeric" pattern="[0-9]{11}" class="${STAFF_INPUT_CLS}">
                </div>
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">Contact Phone</label>
                    <input type="tel" id="staffContactPhone" placeholder="e.g., 01098765432" maxlength="11" inputmode="numeric" pattern="[0-9]{11}" class="${STAFF_INPUT_CLS}">
                </div>
                <div class="md:col-span-2">
                    <label class="block font-bold uppercase text-slate-500 mb-1">Profile Photo</label>
                    <div class="flex items-center gap-4">
                        <div id="staffPhotoPreview" class="w-16 h-16 rounded-2xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-300 dark:text-slate-600 shrink-0 overflow-hidden">
                            ${editing && editing.photo ? `<img src="${editing.photo}" class="w-full h-full object-cover" alt="Photo">` : '<i class="fa-solid fa-user text-2xl"></i>'}
                        </div>
                        <input type="file" id="staffPhoto" accept="image/*" onchange="previewStaffPhoto(event)" class="flex-1 text-[11px] file:me-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:font-bold file:bg-sky-100 file:text-sky-600 dark:file:bg-sky-950 dark:file:text-sky-400 hover:file:bg-sky-200">
                    </div>
                    <p class="text-[10px] text-slate-400 mt-1">Optional — shown on the "Who Are We" team page. JPG/PNG, under 1&nbsp;MB.</p>
                </div>
                <div class="md:col-span-2">
                    <button type="submit" class="w-full bg-sky-500 hover:bg-sky-600 text-white font-bold py-3 rounded-xl uppercase tracking-wider transition">${editing ? L('Save Changes', 'حفظ التغييرات') : 'Add Employee'}</button>
                </div>
            </form>`;

        if (editing) {
            document.getElementById('staffCategory').value = getUserCategoryKey(editing) || 'executive';
            updateStaffPositionOptions(editing.position);
            document.getElementById('staffFullName').value = editing.name || '';
            document.getElementById('staffUsername').value = editing.username || '';
            document.getElementById('staffWhatsApp').value = editing.whatsapp || '';
            document.getElementById('staffContactPhone').value = editing.contactPhone || '';
        } else {
            updateStaffPositionOptions();
        }
    }

    // Fills the Position dropdown to match the chosen Category. The Executive Director
    // (Admin only) has no sub-position, so the dropdown is hidden for it.
    function updateStaffPositionOptions(selectedKey) {
        const cat = document.getElementById('staffCategory');
        const pos = document.getElementById('staffPosition');
        const wrap = document.getElementById('staffPositionWrap');
        if (!cat || !pos || !wrap) return;
        const def = getStaffCategories()[cat.value];
        if (!def) {
            wrap.classList.add('hidden');
            pos.required = false;
            pos.innerHTML = '';
            return;
        }
        wrap.classList.remove('hidden');
        pos.required = true;
        pos.innerHTML = def.positions
            .map(p => `<option value="${escapeHtml(p.key)}">${escapeHtml(state.currentLang === 'ar' ? p.ar : p.en)}</option>`)
            .join('');
        if (typeof selectedKey === 'string' && def.positions.some(p => p.key === selectedKey)) pos.value = selectedKey;
    }

    // staffId = edit that employee; no argument = add a new one.
    function openStaffAccountModal(staffId) {
        editingStaffId = typeof staffId === 'string' ? staffId : null;
        pendingStaffPhotoDataUrl = null;
        renderStaffForm();
        const modal = document.getElementById('staffAccountModal');
        if (modal) modal.classList.remove('hidden');
    }

    function closeStaffAccountModal() {
        const modal = document.getElementById('staffAccountModal');
        if (modal) modal.classList.add('hidden');
        editingStaffId = null;
        pendingStaffPhotoDataUrl = null;
    }

    // ---- Add Job (new positions, or a whole new department) ----
    function slugifyJob(text) {
        return String(text).trim().toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, '-').replace(/^-+|-+$/g, '') || String(Date.now());
    }

    function renderJobForm() {
        const box = document.getElementById('adminJobFormBox');
        if (!box) return;
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) { box.innerHTML = ''; return; }

        const cats = getStaffCategories();
        const catOptions = Object.keys(cats)
            .map(k => `<option value="${escapeHtml(k)}">${escapeHtml(L(cats[k].en, cats[k].ar))}</option>`)
            .join('') + `<option value="__new__">+ ${L('New category...', 'قسم جديد...')}</option>`;

        const jobs = state.customJobs || [];
        const jobRows = jobs.length === 0
            ? `<p class="text-[11px] text-slate-400 text-center p-3">${L('No custom jobs added yet.', 'لم تتم إضافة وظائف جديدة بعد.')}</p>`
            : jobs.map(j => {
                const cat = cats[j.category];
                const catName = cat ? L(cat.en, cat.ar) : j.categoryEn || j.category;
                return `
                <div class="flex items-center justify-between gap-3 py-2">
                    <div class="min-w-0">
                        <span class="font-bold">${escapeHtml(L(j.en, j.ar || j.en))}</span>
                        <span class="text-slate-400"> — ${escapeHtml(catName)}</span>
                    </div>
                    <button type="button" onclick="removeCustomJob('${j.id}')" class="text-red-500 hover:text-red-600 px-2 py-1 rounded-lg hover:bg-red-50 dark:hover:bg-slate-800 transition" title="Remove job">
                        <i class="fa-solid fa-trash-can"></i>
                    </button>
                </div>`;
            }).join('');

        box.innerHTML = `
            <form onsubmit="handleAddJobSubmit(event)" class="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div class="md:col-span-2">
                    <label class="block font-bold uppercase text-slate-500 mb-1">Category</label>
                    <select id="jobCategory" onchange="toggleNewCategoryFields()" class="${STAFF_INPUT_CLS}">${catOptions}</select>
                </div>
                <div id="jobNewCategoryWrap" class="hidden md:col-span-2 grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <label class="block font-bold uppercase text-slate-500 mb-1">New Category Name (English)</label>
                        <input type="text" id="jobNewCategoryEn" placeholder="e.g., Warehouse" class="${STAFF_INPUT_CLS}">
                    </div>
                    <div>
                        <label class="block font-bold uppercase text-slate-500 mb-1">New Category Name (Arabic, optional)</label>
                        <input type="text" id="jobNewCategoryAr" dir="rtl" class="${STAFF_INPUT_CLS}">
                    </div>
                </div>
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">Job Title (English)</label>
                    <input type="text" id="jobTitleEn" required placeholder="e.g., Team Leader" class="${STAFF_INPUT_CLS}">
                </div>
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">Job Title (Arabic, optional)</label>
                    <input type="text" id="jobTitleAr" dir="rtl" class="${STAFF_INPUT_CLS}">
                </div>
                <div class="md:col-span-2">
                    <button type="submit" class="w-full bg-sky-500 hover:bg-sky-600 text-white font-bold py-3 rounded-xl uppercase tracking-wider transition">Add Job</button>
                </div>
            </form>
            <div class="mt-5 pt-4 border-t border-slate-100 dark:border-slate-800">
                <h4 class="text-[11px] font-extrabold uppercase text-slate-500 mb-1">${L('Jobs you added', 'الوظائف التي أضفتها')}</h4>
                <div class="divide-y divide-slate-100 dark:divide-slate-800 text-xs max-h-[200px] overflow-y-auto custom-scrollbar">${jobRows}</div>
            </div>`;
    }

    function toggleNewCategoryFields() {
        const sel = document.getElementById('jobCategory');
        const wrap = document.getElementById('jobNewCategoryWrap');
        if (!sel || !wrap) return;
        const isNew = sel.value === '__new__';
        wrap.classList.toggle('hidden', !isNew);
        wrap.classList.toggle('grid', isNew);
    }

    // ---- Labor Dashboard: jobs done + ratings for every technician / assistant ----
    const expandedLaborUsers = new Set();

    function toggleLaborJobs(userId) {
        if (expandedLaborUsers.has(userId)) expandedLaborUsers.delete(userId);
        else expandedLaborUsers.add(userId);
        renderManagePanel();
    }

    // Admin rating for one worker on one finished job: 1-5 stars, 0 clears it.
    function rateLaborJob(taskId, username, value) {
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
            showToast('Only the Admin or the Executive Director can rate employees.', 'error');
            return;
        }
        state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
        const task = state.tasks.find(t => t.id === taskId);
        if (!task || !isTaskAssignedTo(task, username)) return;
        task.laborRatings = task.laborRatings || {};
        if (value >= 1 && value <= 5) task.laborRatings[username] = value;
        else delete task.laborRatings[username];
        saveState();
        renderManagePanel();
    }

    function renderLaborDashboard() {
        const grid = document.getElementById('manageLaborGrid');
        if (!grid) return;
        const workers = state.users.filter(u => u.role === 'technician');
        if (workers.length === 0) {
            grid.innerHTML = `<p class="col-span-full text-center p-6 text-slate-400 font-bold text-xs">${L('No technicians or assistants yet.', 'لا يوجد فنيون أو مساعدون بعد.')}</p>`;
            return;
        }
        const now = new Date();
        const tile = (value, label, color) => `
            <div class="rounded-xl bg-slate-50 dark:bg-slate-800/60 px-2 py-2.5 text-center">
                <span class="block text-lg font-extrabold ${color}">${value}</span>
                <span class="block text-[9px] font-bold uppercase text-slate-400 mt-0.5">${label}</span>
            </div>`;

        grid.innerHTML = workers.map(u => {
            const mine = state.tasks.filter(t => isTaskAssignedTo(t, u.username));
            const openCount = mine.filter(t => t.status === 'Open').length;
            const progressCount = mine.filter(t => t.status === 'In Progress').length;
            const done = mine.filter(t => t.status === 'Done')
                .sort((a, b) => new Date(b.completedAt || b.completedDate || 0) - new Date(a.completedAt || a.completedDate || 0));
            const doneMonth = done.filter(t => {
                const d = getTaskCompletionDate(t);
                return d && d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
            }).length;

            const mine5 = done.map(t => t.laborRatings && t.laborRatings[u.username]).filter(v => typeof v === 'number');
            const myAvg = mine5.length ? mine5.reduce((s, v) => s + v, 0) / mine5.length : null;
            const myRatingCell = myAvg === null
                ? `<span class="text-[10px] text-slate-400 italic">${L('Not rated yet', 'لم يتم التقييم بعد')}</span>`
                : `<div class="flex items-center gap-1.5">${renderStarRow(myAvg, 'text-xs')}<span class="text-[10px] text-slate-400 font-bold">${myAvg.toFixed(1)} (${mine5.length})</span></div>`;

            const expanded = expandedLaborUsers.has(u.id);
            const jobRows = done.length === 0
                ? `<p class="text-[11px] text-slate-400 p-4 text-center">${L('No finished jobs yet.', 'لا توجد مهام منتهية بعد.')}</p>`
                : done.map(t => {
                    const order = t.orderId ? state.orders.find(o => o.id === t.orderId) : null;
                    const customer = order ? `@${order.username}${order.customerName ? ' · ' + order.customerName : ''}` : (t.customerName || '—');
                    const fb = order && order.customerFeedback && typeof order.customerFeedback.rating === 'number' ? order.customerFeedback.rating : null;
                    const cur = t.laborRatings && t.laborRatings[u.username];
                    const starBtns = [1, 2, 3, 4, 5].map(n => `
                        <button type="button" onclick="rateLaborJob('${t.id}', '${u.username}', ${n})"
                            class="text-sm ${cur && n <= cur ? 'text-amber-400' : 'text-slate-300 dark:text-slate-600'} hover:text-amber-400 transition" title="${n}">
                            <i class="fa-solid fa-star"></i></button>`).join('');
                    const clearBtn = cur ? `<button type="button" onclick="rateLaborJob('${t.id}', '${u.username}', 0)" class="ms-1 text-[10px] text-slate-400 hover:text-red-500" title="${L('Clear rating', 'مسح التقييم')}"><i class="fa-solid fa-xmark"></i></button>` : '';
                    return `
                    <div class="px-4 py-3 space-y-1.5">
                        <div class="min-w-0">
                            <span class="block font-semibold text-xs">${escapeHtml(t.title)}</span>
                            <span class="block text-[10px] text-slate-400">${escapeHtml(customer)} · ${escapeHtml(formatDateTime(t.completedAt || t.completedDate))}</span>
                        </div>
                        <div class="flex items-center justify-between gap-3 flex-wrap">
                            <div class="text-[10px] text-slate-400">${L('Customer', 'العميل')}: ${fb === null ? '—' : renderStarRow(fb, 'text-[11px]')}</div>
                            <div class="flex items-center"><span class="text-[10px] text-slate-400 me-1.5">${L('Your rating', 'تقييمك')}:</span>${starBtns}${clearBtn}</div>
                        </div>
                    </div>`;
                }).join('');

            return `
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-4">
                <div class="flex items-center gap-3">
                    <div class="w-14 h-14 rounded-2xl bg-slate-100 dark:bg-slate-800 overflow-hidden flex items-center justify-center text-slate-300 dark:text-slate-600 shrink-0">
                        ${u.photo ? `<img src="${u.photo}" class="w-full h-full object-cover" alt="">` : '<i class="fa-solid fa-user text-xl"></i>'}
                    </div>
                    <div class="min-w-0 flex-1">
                        <span class="block font-extrabold text-sm truncate">${escapeHtml(u.name || u.username)}</span>
                        <span class="block text-[11px] font-bold text-sky-500">@${escapeHtml(u.username)}</span>
                        <span class="inline-block mt-1 text-[10px] font-extrabold px-2.5 py-1 rounded-full bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-400">${escapeHtml(getPositionLabel(u))}</span>
                    </div>
                </div>
                <div class="grid grid-cols-4 gap-2">
                    ${tile(openCount, L('Open', 'مفتوحة'), 'text-amber-500')}
                    ${tile(progressCount, L('In Progress', 'قيد التنفيذ'), 'text-sky-500')}
                    ${tile(done.length, L('Done', 'منتهية'), 'text-emerald-500')}
                    ${tile(doneMonth, L('This Month', 'هذا الشهر'), 'text-slate-600 dark:text-slate-300')}
                </div>
                <div class="grid grid-cols-2 gap-3">
                    <div class="space-y-1">
                        <span class="block text-[9px] font-bold uppercase text-slate-400">${L('Customer Rating', 'تقييم العميل')}</span>
                        ${renderStaffRating(u.username)}
                    </div>
                    <div class="space-y-1">
                        <span class="block text-[9px] font-bold uppercase text-slate-400">${L('Your Rating', 'تقييمك')}</span>
                        ${myRatingCell}
                    </div>
                </div>
                <button type="button" onclick="toggleLaborJobs('${u.id}')" class="w-full text-[11px] font-extrabold px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-sky-100 dark:hover:bg-sky-950 text-slate-600 dark:text-slate-300 transition">
                    ${L('Finished jobs', 'المهام المنتهية')} (${done.length}) <i class="fa-solid fa-chevron-${expanded ? 'up' : 'down'} ms-1 text-[9px]"></i>
                </button>
                ${expanded ? `<div class="rounded-xl border border-slate-100 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 max-h-[280px] overflow-y-auto custom-scrollbar">${jobRows}</div>` : ''}
            </div>`;
        }).join('');
    }

    // ---- Management panel on the Who Are We page (Admin & Executive Director) ----
    // Two icon cards: Team Accounts and Labor Dashboard. The one you click opens below, click again to close.
    let manageTab = sessionStorage.getItem('ca_manage_tab') || '';

    function selectManageTab(tab) {
        manageTab = (manageTab === tab) ? '' : tab;
        sessionStorage.setItem('ca_manage_tab', manageTab);
        renderManagePanel();
    }

    function renderManagePanel() {
        const section = document.getElementById('whoManageSection');
        if (!section) return;
        const me = state.currentUser;
        const allowed = !!me && isTopAdmin(me.role);
        section.classList.toggle('hidden', !allowed);
        if (!allowed) return;

        // The Add / Edit forms are rebuilt while their window is closed, so a refresh never wipes what is being typed.
        const staffModalEl = document.getElementById('staffAccountModal');
        const jobModalEl = document.getElementById('jobModal');
        if (staffModalEl && staffModalEl.classList.contains('hidden')) renderStaffForm();
        if (jobModalEl && jobModalEl.classList.contains('hidden')) renderJobForm();

        const staffCount = state.users.filter(u => isStaffRole(u.role) && u.role !== 'head-admin').length;
        const workers = state.users.filter(u => u.role === 'technician');
        const doneJobs = state.tasks.filter(t => t.status === 'Done' && workers.some(w => isTaskAssignedTo(t, w.username))).length;

        const tab = (key, icon, color, title, sub) => `
            <button type="button" onclick="selectManageTab('${key}')"
                class="text-start rounded-2xl border p-5 flex items-center gap-4 transition shadow-sm ${manageTab === key ? 'border-sky-500 ring-2 ring-sky-500/30 bg-sky-50/60 dark:bg-sky-950/20' : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-sky-400'}">
                <span class="w-14 h-14 rounded-2xl flex items-center justify-center text-2xl shrink-0 ${color}"><i class="fa-solid ${icon}"></i></span>
                <span class="min-w-0 flex-1">
                    <span class="block font-extrabold text-sm">${title}</span>
                    <span class="block text-[11px] text-slate-400 mt-0.5">${sub}</span>
                </span>
                <i class="fa-solid fa-chevron-${manageTab === key ? 'up' : 'down'} text-slate-400 text-xs"></i>
            </button>`;
        document.getElementById('manageTabs').innerHTML =
            tab('team', 'fa-users-gear', 'bg-sky-100 text-sky-600 dark:bg-sky-950 dark:text-sky-400',
                L('Team Accounts', 'حسابات الفريق'), `${staffCount} ${L('employees', 'موظف')}`) +
            tab('labor', 'fa-helmet-safety', 'bg-amber-100 text-amber-600 dark:bg-amber-950 dark:text-amber-400',
                L('Labor Dashboard', 'لوحة العمال'), `${workers.length} ${L('workers', 'عامل')} · ${doneJobs} ${L('jobs done', 'مهمة منجزة')}`);

        document.getElementById('managePanelTeam').classList.toggle('hidden', manageTab !== 'team');
        document.getElementById('managePanelLabor').classList.toggle('hidden', manageTab !== 'labor');
        if (manageTab === 'team') renderTeamCards();
        if (manageTab === 'labor') renderLaborDashboard();
    }

    // Employee cards (search + edit + delete)
    function renderTeamCards() {
        const grid = document.getElementById('manageTeamGrid');
        if (!grid || !state.currentUser || !isTopAdmin(state.currentUser.role)) return;
        const isRealHead = isTopAdmin(state.currentUser.role);
        const searchBox = document.getElementById('manageTeamSearch');
        const term = searchBox ? searchBox.value.trim().toLowerCase() : '';
        const staff = state.users
            .filter(u => isStaffRole(u.role) && u.role !== 'head-admin')
            .filter(u => !term || [u.name, u.username, getPositionLabel(u)].some(v => String(v || '').toLowerCase().includes(term)));

        if (staff.length === 0) {
            grid.innerHTML = `<p class="col-span-full text-center p-6 text-slate-400 font-bold text-xs">${L('No staff accounts found.', 'لا توجد حسابات موظفين.')}</p>`;
            return;
        }
        const roleColors = {
            'hr': 'bg-purple-100 text-purple-700 dark:bg-purple-950 dark:text-purple-400',
            'technician': 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-400',
            'admin': 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400',
            'executive': 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400'
        };
        grid.innerHTML = staff.map(u => {
            const canChange = !(u.role === 'executive' && !isRealHead);
            const actions = canChange ? `
                <button onclick="openStaffAccountModal('${u.id}')" class="w-8 h-8 rounded-lg text-sky-500 hover:bg-sky-50 dark:hover:bg-slate-800 transition" title="Edit Staff Account"><i class="fa-solid fa-pen-to-square"></i></button>
                <button onclick="openDeleteUserModal('${u.id}', '${u.username}')" class="w-8 h-8 rounded-lg text-red-500 hover:bg-red-50 dark:hover:bg-slate-800 transition" title="Delete Staff Account"><i class="fa-solid fa-trash-can"></i></button>` : '';
            return `
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-3 hover:border-sky-400 transition">
                <div class="flex items-start gap-3">
                    <div class="w-14 h-14 rounded-2xl bg-slate-100 dark:bg-slate-800 overflow-hidden flex items-center justify-center text-slate-300 dark:text-slate-600 shrink-0">
                        ${u.photo ? `<img src="${u.photo}" class="w-full h-full object-cover" alt="${escapeHtml(u.name || u.username)}">` : '<i class="fa-solid fa-user text-xl"></i>'}
                    </div>
                    <div class="min-w-0 flex-1">
                        <span class="block font-extrabold text-sm truncate">${escapeHtml(u.name || 'N/A')}</span>
                        <span class="block text-[11px] font-bold text-sky-500">@${escapeHtml(u.username)}</span>
                        <span class="inline-block mt-1.5 text-[10px] font-extrabold px-2.5 py-1 rounded-full ${roleColors[u.role] || 'bg-slate-100 text-slate-500'}">${escapeHtml(getPositionLabel(u))}</span>
                    </div>
                    <div class="flex items-center shrink-0">${actions}</div>
                </div>
                <div class="grid grid-cols-2 gap-2 text-[11px]">
                    <div class="rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2">
                        <span class="block text-[9px] font-bold uppercase text-slate-400"><i class="fa-brands fa-whatsapp me-1"></i>${L('WhatsApp', 'واتساب')}</span>
                        <span class="font-mono text-slate-600 dark:text-slate-300">${escapeHtml(u.whatsapp || 'N/A')}</span>
                    </div>
                    <div class="rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2">
                        <span class="block text-[9px] font-bold uppercase text-slate-400"><i class="fa-solid fa-phone me-1"></i>${L('Contact Phone', 'هاتف التواصل')}</span>
                        <span class="font-mono text-slate-600 dark:text-slate-300">${escapeHtml(u.contactPhone || 'N/A')}</span>
                    </div>
                </div>
            </div>`;
        }).join('');
    }

    // ---- Add Customer (Admin / Executive Director) ----
    function renderCustomerForm() {
        const box = document.getElementById('adminCustomerFormBox');
        if (!box) return;
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) { box.innerHTML = ''; return; }
        box.innerHTML = `
            <form onsubmit="handleAddCustomerSubmit(event)" class="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div class="md:col-span-2">
                    <label class="block font-bold uppercase text-slate-500 mb-1">Full Name</label>
                    <input type="text" id="custFullName" required placeholder="e.g., Ahmed Hassan" class="${STAFF_INPUT_CLS}">
                </div>
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">Username</label>
                    <input type="text" id="custUsername" required placeholder="e.g., ahmed.h" class="${STAFF_INPUT_CLS}">
                </div>
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">Password</label>
                    <input type="text" id="custPassword" required placeholder="6+ letters, digits or _" class="${STAFF_INPUT_CLS}">
                </div>
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">WhatsApp Number</label>
                    <input type="tel" id="custWhatsApp" required placeholder="e.g., 01098765432" maxlength="11" inputmode="numeric" pattern="[0-9]{11}" class="${STAFF_INPUT_CLS}">
                </div>
                <div>
                    <label class="block font-bold uppercase text-slate-500 mb-1">Contact Phone</label>
                    <input type="tel" id="custContactPhone" required placeholder="e.g., 01098765432" maxlength="11" inputmode="numeric" pattern="[0-9]{11}" class="${STAFF_INPUT_CLS}">
                </div>
                <div class="md:col-span-2">
                    <button type="submit" class="w-full bg-sky-500 hover:bg-sky-600 text-white font-bold py-3 rounded-xl uppercase tracking-wider transition">Add Customer</button>
                </div>
            </form>`;
    }

    function openCustomerModal() {
        renderCustomerForm();
        const modal = document.getElementById('customerModal');
        if (modal) modal.classList.remove('hidden');
    }

    function closeCustomerModal() {
        const modal = document.getElementById('customerModal');
        if (modal) modal.classList.add('hidden');
    }

    async function handleAddCustomerSubmit(e) {
        e.preventDefault();
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
            showToast('Only the Admin or the Executive Director can add customers.', 'error');
            return;
        }
        const name = document.getElementById('custFullName').value.trim();
        const username = document.getElementById('custUsername').value.trim();
        const password = document.getElementById('custPassword').value;
        const whatsapp = document.getElementById('custWhatsApp').value.trim();
        const contactPhone = document.getElementById('custContactPhone').value.trim();

        if (!name || !username) { showToast('Please complete the customer form.', 'error'); return; }
        if (!/^[A-Za-z0-9_]{6,}$/.test(password)) {
            showToast('Password must be at least 6 characters: letters, digits or _ only.', 'error');
            return;
        }
        const phoneRegex = /^\d{11}$/;
        if (!phoneRegex.test(whatsapp)) { showToast('WhatsApp number must be exactly 11 digits.', 'error'); return; }
        if (!phoneRegex.test(contactPhone)) { showToast('Contact number must be exactly 11 digits.', 'error'); return; }
        if (state.users.some(u => u.username.toLowerCase() === username.toLowerCase())) {
            showToast('That username is already taken.', 'error');
            return;
        }
        if (state.users.some(u => u.whatsapp && u.whatsapp.trim() === whatsapp)) {
            showToast('WhatsApp number already taken.', 'error');
            return;
        }
        if (state.users.some(u => u.contactPhone && u.contactPhone.trim() === contactPhone)) {
            showToast('Contact number already taken.', 'error');
            return;
        }

        // Same registration as the public signup form
        if (!supabaseClient) return authUnavailable();
        {
            try {
                const { data, error } = await registrationClient().auth.signUp({
                    email: getSupabaseEmail(username),
                    password: password,
                    options: { data: { username, name, whatsapp, contactPhone, role: 'customer' } }
                });
                if (error || !data?.user || data.user.identities?.length === 0) return authUnavailable();
            } catch {
                return authUnavailable();
            }
        }

        state.users.push({
            id: createDateBasedId('USR'),
            username,
            role: 'customer',
            name,
            whatsapp,
            contactPhone,
            joinedDate: getLocalDateString()
        });
        saveState();
        showToast(`Customer ${name} added.`, 'success');
        closeCustomerModal();
        renderAdminDashboard();
    }

    function openJobModal() {
        renderJobForm();
        const modal = document.getElementById('jobModal');
        if (modal) modal.classList.remove('hidden');
    }

    function closeJobModal() {
        const modal = document.getElementById('jobModal');
        if (modal) modal.classList.add('hidden');
    }

    function handleAddJobSubmit(e) {
        e.preventDefault();
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
            showToast('Only the Admin or the Executive Director can add jobs.', 'error');
            return;
        }
        const cats = getStaffCategories();
        const sameName = (a, b) => a && b && a.trim().toLowerCase() === b.trim().toLowerCase();
        const jobEn = document.getElementById('jobTitleEn').value.trim();
        const jobAr = document.getElementById('jobTitleAr').value.trim();
        if (!jobEn) { showToast('Please enter the job title.', 'error'); return; }

        let category = document.getElementById('jobCategory').value;
        let categoryEn = '';
        let categoryAr = '';
        if (category === '__new__') {
            categoryEn = document.getElementById('jobNewCategoryEn').value.trim();
            categoryAr = document.getElementById('jobNewCategoryAr').value.trim();
            if (!categoryEn) { showToast('Please enter the new category name.', 'error'); return; }
            // Typing the name of a category that already exists just adds the job to it.
            const existing = Object.keys(cats).find(k => sameName(cats[k].en, categoryEn) || (categoryAr && sameName(cats[k].ar, categoryAr)));
            category = existing || 'custom-' + slugifyJob(categoryEn);
            if (existing) { categoryEn = ''; categoryAr = ''; }
        } else if (cats[category] && cats[category].custom) {
            categoryEn = cats[category].en;
            categoryAr = cats[category].ar;
        }

        const catPositions = (cats[category] && cats[category].positions) || [];
        if (catPositions.some(p => sameName(p.en, jobEn) || (jobAr && sameName(p.ar, jobAr)))) {
            showToast('That job already exists in this category.', 'error');
            return;
        }

        let key = category + '-' + slugifyJob(jobEn);
        const taken = new Set(catPositions.map(p => p.key));
        while (taken.has(key)) key += '-x';

        state.customJobs = state.customJobs || [];
        state.customJobs.push({ id: createDateBasedId('JOB'), category, categoryEn, categoryAr, key, en: jobEn, ar: jobAr });
        saveState();
        showToast(`Job "${jobEn}" added.`, 'success');
        renderJobForm();
        renderStaffForm();
    }

    function removeCustomJob(jobId) {
        const job = (state.customJobs || []).find(j => j.id === jobId);
        if (!job) return;
        if (state.users.some(u => u.position === job.key)) {
            showToast('This job is assigned to an employee. Edit or delete that employee first.', 'error');
            return;
        }
        state.customJobs = state.customJobs.filter(j => j.id !== jobId);
        saveState();
        showToast('Job removed.', 'success');
        renderJobForm();
        renderStaffForm();
    }

    // Holds the base64 data URL of the photo picked in the Create Staff Account form,
    // set by previewStaffPhoto() and consumed/cleared by handleCreateStaffSubmit().
    let pendingStaffPhotoDataUrl = null;

    function readFileAsDataUrl(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    }

    // Reads an image file picked from the device, downsizes it on a canvas, and
    // resolves to a compact base64 data URL — same approach as the home gallery
    // upload, reused anywhere an admin picks a product/service/etc. image locally.
    function readImageFileAsDataUrl(file, maxDim = 1000, quality = 0.82) {
        return new Promise((resolve, reject) => {
            if (!file || !file.type || !file.type.startsWith('image/')) { reject(new Error('not-image')); return; }
            const reader = new FileReader();
            reader.onload = ev => {
                const img = new Image();
                img.onload = () => {
                    let w = img.width, h = img.height;
                    if (Math.max(w,h) > maxDim) {
                        const scale = maxDim / Math.max(w,h);
                        w = Math.max(1, Math.round(w * scale));
                        h = Math.max(1, Math.round(h * scale));
                    }
                    const canvas = document.createElement('canvas');
                    canvas.width = w; canvas.height = h;
                    canvas.getContext('2d').drawImage(img, 0, 0, w, h);
                    resolve(canvas.toDataURL('image/jpeg', quality));
                };
                img.onerror = reject;
                img.src = ev.target.result;
            };
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    }

    // Generic "pick an image from disk, preview it, and hold the compressed data
    // URL until the form is submitted" wiring — used by every image field that
    // used to be a plain URL text input.
    function makeImagePickHandler(setPending, previewElId) {
        return function (event) {
            const file = event.target.files && event.target.files[0];
            event.target.value = '';
            if (!file) return;
            readImageFileAsDataUrl(file).then(dataUrl => {
                setPending(dataUrl);
                const preview = document.getElementById(previewElId);
                if (preview) preview.innerHTML = `<img src="${dataUrl}" class="w-full h-full object-cover" alt="Preview">`;
            }).catch(() => {
                showToast(L('Please choose an image file.', 'يرجى اختيار ملف صورة.'), 'error');
            });
        };
    }

    const IMAGE_PICK_INPUT_CLS = "flex-1 text-[11px] file:me-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:font-bold file:bg-sky-100 file:text-sky-600 dark:file:bg-sky-950 dark:file:text-sky-400 hover:file:bg-sky-200";
    function imagePickFieldHtml(fileInputId, previewElId, onchangeFn, existingUrl) {
        return `
        <div class="md:col-span-2">
            <label class="block font-bold uppercase text-slate-500 mb-1 text-[10px]">${L('Image (optional)', 'صورة (اختياري)')}</label>
            <div class="flex items-center gap-3">
                <div id="${previewElId}" class="w-14 h-14 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-300 dark:text-slate-600 shrink-0 overflow-hidden">
                    ${existingUrl ? `<img src="${escapeHtml(existingUrl)}" class="w-full h-full object-cover" alt="Preview">` : `<i class="fa-solid fa-image"></i>`}
                </div>
                <input type="file" id="${fileInputId}" accept="image/*" onchange="${onchangeFn}(event)" class="${IMAGE_PICK_INPUT_CLS}">
            </div>
        </div>`;
    }

    async function previewStaffPhoto(event) {
        const file = event.target.files && event.target.files[0];
        const preview = document.getElementById('staffPhotoPreview');
        if (!file) return;
        if (file.size > 1024 * 1024) {
            showToast('Photo must be under 1 MB.', 'error');
            event.target.value = '';
            return;
        }
        const dataUrl = await readFileAsDataUrl(file);
        pendingStaffPhotoDataUrl = dataUrl;
        if (preview) preview.innerHTML = `<img src="${dataUrl}" class="w-full h-full object-cover" alt="Preview">`;
    }

    async function handleCreateStaffSubmit(e) {
        e.preventDefault();

        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
            showToast('Only the Admin or the Executive Director can add employees.', 'error');
            return;
        }

        const name = document.getElementById('staffFullName').value.trim();
        const category = document.getElementById('staffCategory').value;
        const positionEl = document.getElementById('staffPosition');
        const positionKey = positionEl ? positionEl.value : '';
        const username = document.getElementById('staffUsername').value.trim();
        const passwordEl = document.getElementById('staffPassword');
        const password = passwordEl ? passwordEl.value : '';
        const editingUser = editingStaffId ? state.users.find(u => u.id === editingStaffId) : null;
        const whatsapp = document.getElementById('staffWhatsApp').value.trim();
        const contactPhone = document.getElementById('staffContactPhone').value.trim();

        // Work out the permission role + job title from the chosen category / position
        let role = null;
        let position = null;
        if (category === 'executive') {
            if (!isTopAdmin(state.currentUser.role)) {
                showToast('Only the Admin or the Executive Director can add or delete an Executive Director.', 'error');
                return;
            }
            role = 'executive';
            position = 'executive-director';
        } else {
            const catDef = getStaffCategories()[category];
            const posDef = catDef && catDef.positions.find(p => p.key === positionKey);
            if (!catDef || !posDef) {
                showToast('Please select a valid staff role.', 'error');
                return;
            }
            role = catDef.role;
            position = posDef.key;
        }

        if (!name || !username || (!editingUser && !password)) {
            showToast('Please complete the staff account form.', 'error');
            return;
        }

        const phoneRegex = /^\d{11}$/;
        if (whatsapp && !phoneRegex.test(whatsapp)) {
            showToast('WhatsApp number must be exactly 11 digits.', 'error');
            return;
        }
        if (contactPhone && !phoneRegex.test(contactPhone)) {
            showToast('Contact number must be exactly 11 digits.', 'error');
            return;
        }

        // ---- Edit an existing employee ----
        if (editingStaffId) {
            if (!editingUser) { showToast('Employee not found.', 'error'); closeStaffAccountModal(); return; }
            if (editingUser.role === 'head-admin' || (editingUser.role === 'executive' && !isTopAdmin(state.currentUser.role))) {
                showToast('Only the Admin can add or delete an Executive Director.', 'error');
                return;
            }
            // Optional new password: the real login password is in Supabase Auth, so it is changed there first.
            const newPwEl = document.getElementById('staffNewPassword');
            const newPw = newPwEl ? newPwEl.value.trim() : '';

            if (newPw) {
                if (!supabaseClient) return authUnavailable();
                if (!/^[A-Za-z0-9_]{6,}$/.test(newPw)) {
                    showToast(t('fp_invalid_pw'), 'error');
                    return;
                }
                if (supabaseClient) {
                    const { data: sess } = await supabaseClient.auth.getSession();
                    if (!sess || !sess.session) {
                        showToast(L('Your server session has ended. Log out, log in again, then retry.', 'انتهت جلسة الخادم. سجّل الخروج ثم الدخول وأعد المحاولة.'), 'error');
                        return;
                    }
                    const { error } = await supabaseClient.rpc('admin_set_password', { p_username: editingUser.username, p_new_password: newPw });
                    if (error) {
                        const m = error.message || '';
                        showToast(
                            (error.code === 'PGRST202' || /could not find the function/i.test(m)) ? L('Run supabase_admin_set_password.sql once in Supabase first.', 'شغّل ملف supabase_admin_set_password.sql مرة واحدة في Supabase أولاً.')
                            : /not_signed_in|permission denied/i.test(m) ? L('Session expired. Log out and log in again, then retry.', 'انتهت الجلسة. سجّل الخروج ثم الدخول وأعد المحاولة.')
                            : /not_allowed/.test(m) ? L('You are not allowed to change this password.', 'غير مسموح لك بتغيير كلمة السر هذه.')
                            : /no_auth_account/.test(m) ? L('This employee has no login on the server.', 'هذا الموظف ليس لديه حساب دخول على الخادم.')
                            : (m || 'Password change failed.'), 'error');
                        return;
                    }
                }
            }
            const oldRole = editingUser.role;
            if (limitedExecutive(editingUser)) editingUser.jobScope = 'non-ac';
            editingUser.name = name;
            editingUser.role = role;
            editingUser.position = position;
            editingUser.category = category === 'executive' ? null : category;
            editingUser.whatsapp = whatsapp;
            editingUser.contactPhone = contactPhone;
            if (pendingStaffPhotoDataUrl) editingUser.photo = pendingStaffPhotoDataUrl;
            // Moved out of the Technical team: their open tasks go back to "Not Assigned".
            if (oldRole === 'technician' && role !== 'technician') releaseTechnicianTasks(editingUser.username);
            saveState();
            showToast(newPwHash ? `${name} updated — new password set.` : `${name} updated.`, 'success');
            closeStaffAccountModal();
            renderAdminDashboard();
            return;
        }

        if (state.users.some(u => u.username.toLowerCase() === username.toLowerCase())) {
            showToast('That username is already taken.', 'error');
            return;
        }

        // Register staff account in Supabase using internal mapped email
        if (!supabaseClient) return authUnavailable();
        {
            try {
                const dummyEmail = getSupabaseEmail(username);
                const { data, error } = await registrationClient().auth.signUp({
                    email: dummyEmail,
                    password: password,
                    options: {
                        data: {
                            username: username,
                            name: name || username,
                            whatsapp: whatsapp,
                            contactPhone: contactPhone,
                            role: role,
                            position: position
                        }
                    }
                });
                if (error || !data?.user || data.user.identities?.length === 0) return authUnavailable();
            } catch {
                return authUnavailable();
            }
        }

        const newStaff = {
            id: createDateBasedId('USR'),
            username,
            role,
            position,
            category: category === 'executive' ? null : category,
            name,
            whatsapp,
            contactPhone,
            photo: pendingStaffPhotoDataUrl || null,
            joinedDate: getLocalDateString()
        };

        state.users.push(newStaff);
        saveState();
        showToast(`${getPositionLabel(newStaff)} account created for ${name}.`, 'success');

        closeStaffAccountModal();
        renderAdminDashboard();
    }

    // When the dashboard search is set to "Area code" and a code is typed, assigning one task
    // assigns every open task with the same area code. Each task can still be changed by hand afterwards.
    function getAreaAssignGroup(task) {
        const { by, term } = getTaskSearchState();
        if (by !== 'area' || !term) return [task];
        const areaOf = t => {
            const found = getTaskSearchFields(t).area.find(v => normAreaCode(v));
            return found ? normAreaCode(found) : '';
        };
        const key = areaOf(task);
        if (!key) return [task];
        const group = state.tasks.filter(t => matchesTaskAppliance(t) && t.status !== 'Done' && areaOf(t) === key);
        return group.includes(task) ? group : [task].concat(group);
    }

    // kind: 'technician' (default) or 'assistant'. Both get the task and can work on it.
    function reassignTask(taskId, newAssignee, kind) {
        const isTaskManager = state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr');
        if (!isTaskManager) {
            showToast('Only the head admin or Customer Services can reassign tasks.', 'error');
            renderAdminDashboard();
            return;
        }

        const task = state.tasks.find(t => t.id === taskId);
        if (!task) return;

        if (task.status === 'Done') {
            showToast('This task is already Done — the assigned technician can no longer be changed.', 'error');
            renderAdminDashboard();
            return;
        }

        const isAssistant = kind === 'assistant';
        const field = isAssistant ? 'assistantTo' : 'assignedTo';
        const otherField = isAssistant ? 'assignedTo' : 'assistantTo';
        const byField = isAssistant ? 'assistantBy' : 'assignedBy';
        const group = getAreaAssignGroup(task);
        const many = group.length > 1;

        // Choosing "No assistant" just takes the assistant off the task (or off every task in the area).
        if (isAssistant && !newAssignee) {
            group.forEach(t => {
                if (!t.assistantTo) return;
                t.assistantTo = '';
                t.assistantBy = null;
                if (isTaskUnassigned(t)) t.unassignedSince = new Date().toISOString();
            });
            saveState();
            showToast(many
                ? L(`Assistant removed from ${group.length} tasks in the same area code.`, `تمت إزالة المساعد من ${group.length} مهام في نفس كود المنطقة.`)
                : L('Assistant removed from the task.', 'تم إزالة المساعد من المهمة.'), 'success');
            renderAdminDashboard();
            return;
        }

        if (!state.users.some(u => u.username === newAssignee && (isAssistant ? isAssistantUser(u) : isPlainTechnician(u)))) {
            showToast('Please choose a valid technician to reassign to.', 'error');
            renderAdminDashboard();
            return;
        }
        if (task[otherField] === newAssignee) {
            showToast(L('That person is already on this task.', 'هذا الشخص موجود بالفعل في المهمة.'), 'error');
            renderAdminDashboard();
            return;
        }

        const previousAssignee = task[field];
        const nowIso = new Date().toISOString();
        const info = makeAssignerInfo(); // who assigned it (shown in task details)
        let applied = 0;
        group.forEach(t => {
            if (t[otherField] === newAssignee) return; // same person can't be both technician and assistant
            if (t !== task && t[field] === newAssignee) { applied++; return; } // already on it
            t[field] = newAssignee;
            t[byField] = (info && typeof info === 'object') ? Object.assign({}, info) : info;
            t.assignedAt = nowIso; // starts the 4-hour "late" clock for this assignment
            applied++;
        });
        saveState();
        const who = isAssistant ? L('Assistant', 'المساعد') : L('Technician', 'الفني');
        if (many) {
            showToast(L(`${who}: @${newAssignee} assigned to ${applied} tasks in the same area code.`, `${who}: تم تعيين @${newAssignee} على ${applied} مهام في نفس كود المنطقة.`), 'success');
        } else if (!previousAssignee) {
            showToast(`${who}: task assigned to @${newAssignee}.`, 'success');
        } else {
            showToast(`${who}: task withdrawn from @${previousAssignee} and reassigned to @${newAssignee}.`, 'success');
        }
        renderAdminDashboard();
    }

    // Admin and Customer Services can correct a task's area code from the dashboard.
    // The linked order and the other steps of the same job get the same code, so the area filter stays consistent.
    function updateTaskAreaCode(taskId, value) {
        if (!state.currentUser || !(isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr')) {
            showToast('Only the head admin or Customer Services can change the area code.', 'error');
            renderAdminDashboard();
            return;
        }
        const task = state.tasks.find(t => t.id === taskId);
        if (!task) return;
        const code = String(value || '').trim();
        const rootId = getArabiRootTaskId(task);
        state.tasks.forEach(t => {
            if (t.id === task.id || getArabiRootTaskId(t) === rootId) t.areaCode = code;
        });
        const orderIds = new Set(state.tasks.filter(t => t.orderId && getArabiRootTaskId(t) === rootId).map(t => t.orderId));
        state.orders.forEach(o => { if (orderIds.has(o.id)) o.areaCode = code; });
        saveState();
        showToast(L('Area code updated.', 'تم تحديث كود المنطقة.'), 'success');
        renderAdminDashboard();
    }
    window.updateTaskAreaCode = updateTaskAreaCode;
    
    // Marks the task Done. Repair jobs must have the "money received" amount
    // (0 is fine) AND the required repair photos attached first; unit orders collect no money on
    // site and carry no repair photos, so they just finish.
    function markTaskDone(taskId) {
        const task = state.tasks.find(item => item.id === taskId);
        if (!task) return;

        if (task.orderType !== 'Tech Fix Service') {
            updateTaskStatus(taskId, 'Done');
            return;
        }

        if (getTaskPhase(task) !== 'withdraw') {
            const input = document.getElementById(`amount-${taskId}`);
            const raw = input ? input.value.trim() : '';

            if (raw === '') {
                showToast(L('Enter the money received from the customer first (0 if nothing was paid).', 'اكتب المبلغ المستلم من العميل أولاً (0 إذا لم يتم الدفع).'), 'error');
                if (input) input.focus();
                return;
            }

            const amount = Number(raw);
            if (isNaN(amount) || amount < 0) {
                showToast(L('Please enter a valid amount.', 'يرجى إدخال مبلغ صحيح.'), 'error');
                if (input) input.focus();
                return;
            }

            const missing = getMissingRepairPhotoLabels(task);
            if (missing.length) {
                showToast(L(`Missing photos: ${missing.join(', ')}`, `الصور المطلوبة: ${missing.join('، ')}`), 'error');
                return;
            }

            const methodEl = document.getElementById(`paymethod-${taskId}`);
            const paymentMethod = methodEl ? methodEl.value : (task.paymentMethod || 'Cash');
            const refEl = document.getElementById(`payref-${taskId}`);
            const payRef = refEl ? refEl.value.trim() : '';
            if (amount > 0 && paymentMethod !== 'Cash' && !payRef) {
                showToast(L('Enter the InstaPay / Vodafone payment number or reference.', 'اكتب رقم أو مرجع عملية انستا باي / فودافون.'), 'error');
                if (refEl) refEl.focus();
                return;
            }
            window.__payRefFor = { id: taskId, ref: paymentMethod === 'Cash' ? '' : payRef };
            updateTaskStatus(taskId, 'Done', amount, paymentMethod);
            return;
        }

        updateTaskStatus(taskId, 'Done');
    }

    // Moves a task between Open -> In Progress -> Done. Going one step back
    // (In Progress -> Open, Done -> In Progress) is the "undo" for a wrong tap.
    // ---- Technician rules: today's tasks only, location on to accept, one task at a time ----
    // A task belongs on today's list when it is due today (or overdue), was assigned today, has already
    // been started, or is a delayed fix whose day has come.
    function isTaskForToday(task) {
        if (task.status === 'In Progress') return true;
        if (getDelayState(task) === 'returned') return true;
        const today = getLocalDateString();
        if (task.dueDate) return task.dueDate <= today;
        const since = getTaskWaitingSince(task) || new Date(task.assignedAt || task.createdAt || task.createdDate || 0);
        return !isNaN(since.getTime()) && getLocalDateString(since) === today;
    }

    // The task this technician has already accepted and not finished (if any).
    function getTechBusyTask(username, exceptId) {
        return state.tasks.find(t => t.status === 'In Progress' && t.id !== exceptId && isTaskAssignedTo(t, username)) || null;
    }

    // Resolves with the technician's current position, or null (after telling them why) when location is off.
    function updateTaskStatus(taskId, newStatus, amountReceived, paymentMethod, acceptPos) {
        state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
        state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;

        const task = state.tasks.find(item => item.id === taskId);
        if (!task) return;

        const isTaskManager = state.currentUser && (isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr');
        if (!isTaskManager && !isTaskAssignedTo(task, state.currentUser.username)) {
            showToast('You can only update your own assigned tasks.', 'error');
            renderAdminDashboard();
            return;
        }

        if (newStatus === 'Done' && task.orderType === 'Tech Fix Service' && getTaskPhase(task) !== 'withdraw' && getMissingRepairPhotoLabels(task).length) {
            showToast(L('Attach the required photos first.', 'أضف الصور المطلوبة أولاً.'), 'error');
            return;
        }

        const allowedMoves = { 'Open': ['In Progress'], 'In Progress': ['Open', 'Done'], 'Done': ['In Progress'] };
        const previousStatus = task.status;
        if (!(allowedMoves[previousStatus] || []).includes(newStatus)) {
            showToast(`Task ${taskId} can't move from ${previousStatus} to ${newStatus}.`, 'error');
            return;
        }

        // Technicians: one task at a time. Location is optional and never blocks accepting.
        if (newStatus === 'In Progress' && state.currentUser && state.currentUser.role === 'technician') {
            const busy = getTechBusyTask(state.currentUser.username, task.id);
            if (busy) {
                showToast(L(`You already have a task in progress (${acId(busy.id)}). Finish it before accepting another.`, `لديك مهمة قيد التنفيذ بالفعل (${acId(busy.id)}). أنهِها قبل قبول مهمة أخرى.`), 'error', 6000);
                return;
            }
        }

        const linkedOrder = task.orderId ? state.orders.find(o => o.id === task.orderId) : null;

        if (previousStatus === 'Done' && task.handedOff) {
            showToast(L('This step was already handed to a new task, so it can no longer be reopened.', 'تم تحويل هذه الخطوة إلى مهمة جديدة، لذلك لا يمكن إعادة فتحها.'), 'error');
            return;
        }

        // Once the customer has rated the job it really was finished, so it stays Done.
        if (previousStatus === 'Done' && linkedOrder && linkedOrder.customerFeedback) {
            showToast(L('The customer already sent feedback for this job, so it can no longer be reopened.', 'أرسل العميل تقييمه لهذه المهمة، لذلك لا يمكن إعادة فتحها.'), 'error');
            return;
        }

        task.status = newStatus;
        if (newStatus === 'In Progress' || newStatus === 'Done') task.delay = null; // work started or finished: no longer on hold
        if (newStatus === 'In Progress' && previousStatus === 'Open') {
            // Marks the moment the technician accepted it, so Home can float the
            // just-accepted task to the top of "In Progress" instead of sorting
            // it by how long it had been waiting before that.
            task.acceptedAt = new Date().toISOString();
            task.acceptedBy = state.currentUser ? state.currentUser.username : null;
            // Where the technician was when accepting - only if they are sharing their location right now
            if (acceptPos) task.acceptedLocation = acceptPos;
            else if (state.currentUser && locShare.status === 'on' && locShare.user === state.currentUser.username && locShare.lastPos) {
                task.acceptedLocation = { lat: locShare.lastPos.lat, lng: locShare.lastPos.lng, accuracy: 0, at: new Date().toISOString() };
            }
        }
        if (newStatus === 'Open') task.acceptedBy = null;
        if (newStatus === 'Done') {
            // Record the exact moment (date AND time) the task was marked Done.
            const doneNow = new Date();
            task.completedAt = doneNow.toISOString();
            task.completedDate = getLocalDateString(doneNow);
            if (amountReceived !== undefined) {
                task.amountReceived = Number(amountReceived) || 0;
                task.paymentStatus = task.amountReceived > 0 ? 'pending' : 'none'; // admin approves it on the Payments page
            }
            if (paymentMethod) task.paymentMethod = paymentMethod;
            if (window.__payRefFor && window.__payRefFor.id === taskId) { task.paymentRef = window.__payRefFor.ref; window.__payRefFor = null; }
        } else {
            task.completedAt = null;
            task.completedDate = null;
        }

        // Keep the linked order's status in sync with the task, so the customer
        // (My Orders) and the admin (Global Orders table) both see the same
        // real-time status: accepted -> "In Progress", finished -> "Delivered",
        // and back to the starting status if the technician undoes the accept.
        if (linkedOrder) {
            linkedOrder.status = getOrderStatusForTask(task, newStatus);
            if (newStatus === 'Done') linkedOrder.completedAt = task.completedAt;
            else delete linkedOrder.completedAt;
        }

        saveState();
        if (acceptPos && state.currentUser && state.currentUser.role === 'technician') {
            // The Accept button already obtained GPS permission by a user gesture;
            // immediately publish that first location and start the live watcher.
            if (!isLocationSharingPaused(state.currentUser.username)) {
                locShare.user = state.currentUser.username;
                onMyPosition({ coords: { latitude: acceptPos.lat, longitude: acceptPos.lng, accuracy: acceptPos.accuracy } });
                beginLocationWatch();
            }
        }
        const isUndo = (previousStatus === 'In Progress' && newStatus === 'Open') || (previousStatus === 'Done' && newStatus === 'In Progress');
        const isAccept = previousStatus === 'Open' && newStatus === 'In Progress';
        if (isAccept && state.currentUser && state.currentUser.role === 'technician') {
            showTaskPopup(L('Task accepted', 'تم قبول المهمة'), task.title, 'fa-circle-check', 'sky');
        } else {
            showToast(isUndo ? `Undone — task ${taskId} is back to ${newStatus}` : `Task ${taskId} updated to ${newStatus}`, 'success');
        }
        const current = getCurrentViewId();
        if (current === 'tech-home') renderTechHome();
        else if (current === 'tech-dashboard') renderTechDashboard();
        else renderAdminDashboard();
    }

    // Technician closes their step and sends the job on: repair -> replace / withdraw,
    // withdraw -> return. Pops a NEW unassigned task on the board for admin/Customer Services.
    // The customer keeps seeing "In Progress" (or "On The Way" for the return leg).
    function handOffTask(taskId, nextPhase) {
        state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
        state.allOrders = JSON.parse(localStorage.getItem('ca_orders')) || state.allOrders;

        const task = state.tasks.find(item => item.id === taskId);
        if (!task || !state.currentUser) return;

        const isTaskManager = isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr';
        if (!isTaskManager && !isTaskAssignedTo(task, state.currentUser.username)) {
            showToast('You can only update your own assigned tasks.', 'error');
            return;
        }
        if (task.status !== 'In Progress') {
            showToast(L('Accept the task first.', 'اقبل المهمة أولاً.'), 'error');
            return;
        }
        if (!(PHASE_NEXT[getTaskPhase(task)] || []).includes(nextPhase)) {
            showToast(L('That step is not available from here.', 'هذه الخطوة غير متاحة من هنا.'), 'error');
            return;
        }

        let note = '';
        if (nextPhase === 'replace') {
            const answer = window.prompt(L('Which piece is needed? (optional)', 'ما القطعة المطلوبة؟ (اختياري)'), '');
            if (answer === null) return;
            note = answer.trim();
        }

        const order = task.orderId ? state.orders.find(o => o.id === task.orderId) : null;
        const now = new Date();

        // Close this step (kept as history, but hidden from the board).
        task.status = 'Done';
        task.completedAt = now.toISOString();
        task.completedDate = getLocalDateString(now);
        task.handedOff = true;
        task.handedOffTo = nextPhase;
        task.delay = null;

        const itemTitle = order ? order.itemTitle : task.title;
        // A withdrawal is handed over as a "Get It" job that continues as a
        // Repair On-Site task for (another) technician to pick up.
        const handoffTitle = `${getPhaseLabel(nextPhase)}: ${itemTitle}`;
        const next = {
            id: createDateBasedId('TSK'),
            title: handoffTitle,
            description: `${task.description}${note ? ` Part needed: ${note}.` : ''} Continues ${task.id}.`,
            assignedTo: '',
            createdBy: `Technician @${state.currentUser.username} (from ${task.id})`,
            createdDate: getLocalDateString(now),
            createdAt: now.toISOString(),
            unassignedSince: now.toISOString(),
            dueDate: '',
            priority: 'High',
            status: 'Open',
            orderId: task.orderId,
            orderType: task.orderType,
            appliance: applianceOf(task), productType: task.productType || '',
            phase: nextPhase,
            parentTaskId: task.id,
            locationCoords: task.locationCoords || null,
            ...((task.source === 'arabi' || task.source === 'sheet') ? { source: task.source, customerName: task.customerName, phone: task.phone, address: task.address, fix: task.fix, notes: task.notes, folderId: task.folderId } : {})
        };
        state.allTasks.unshift(next);

        if (order) {
            order.status = getOrderStatusForTask(next, 'Open');
            delete order.completedAt;
        }

        saveState();
        showToast(L(`New task created: ${getPhaseLabel(nextPhase)}. Waiting for assignment.`, `تم إنشاء مهمة جديدة: ${getPhaseLabel(nextPhase)}. بانتظار التعيين.`), 'success');

        const current = getCurrentViewId();
        if (current === 'tech-home') renderTechHome();
        else if (current === 'tech-dashboard') renderTechDashboard();
        else renderAdminDashboard();
    }

    // Lets a technician turn down a task that was assigned to them before they've
    // accepted it. The task is unassigned and stays "Open" so it reappears in the
    // admin/Customer Services Task Board's "Needs Assignment" queue for reassignment — it simply
    // disappears from this technician's own list since it's no longer theirs.
    function declineTask(taskId) {
        const task = state.tasks.find(item => item.id === taskId);
        if (!task) return;

        if (!state.currentUser || state.currentUser.role !== 'technician' || !isTaskAssignedTo(task, state.currentUser.username)) {
            showToast('You can only decline your own assigned tasks.', 'error');
            return;
        }
        if (task.status !== 'Open') {
            showToast('Only a task you have not yet accepted can be declined.', 'error');
            return;
        }

        // Only this person leaves the task; the other one (technician / assistant) stays on it.
        if (task.assignedTo === state.currentUser.username) task.assignedTo = null;
        else task.assistantTo = '';
        if (isTaskUnassigned(task)) task.unassignedSince = new Date().toISOString(); // the "late" clock restarts
        if (isTaskUnassigned(task)) task.delay = null; // nobody left on it, so nobody is waiting on the customer
        saveState();
        showToast(`Task ${taskId} declined. It has been sent back for reassignment.`, 'info');

        const current = getCurrentViewId();
        if (current === 'tech-home') renderTechHome();
        else renderAdminDashboard();
    }

    function updateOrderStatus(orderId, newStatus) {
        const o = state.orders.find(item => item.id === orderId);
        if (o) {
            o.status = newStatus;
            saveState();
            showToast(`Order ${orderId} updated to ${newStatus}`, 'success');
            renderAdminDashboard();
        }
    }

    function handleContactSubmit(e) {
        e.preventDefault();
        showToast('Thank you! Your message has been routed to Cooling Art support.', 'success');
        e.target.reset();
    }

    function getStatusBadge(status) {
        const STATUS_AR = { 'Completed': 'مكتمل', 'Active / Verified': 'نشط / موثق', 'Delivered': 'تم التسليم', 'In Progress': 'قيد التنفيذ', 'On The Way': 'في الطريق', 'Pending Dispatch': 'قيد الإرسال', 'Open': 'مفتوح', 'Done': 'منجز', 'Approved': 'تمت الموافقة', 'Pending': 'بانتظار الموافقة', 'Rejected': 'مرفوض' };
        const label = escapeHtml((state.currentLang === 'ar' && STATUS_AR[status]) ? STATUS_AR[status] : status);
        if (status === 'Rejected') {
            return `<span class="bg-red-100 dark:bg-red-950 text-red-700 dark:text-red-400 text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase">${label}</span>`;
        }
        if (status === 'Completed' || status === 'Active / Verified' || status === 'Delivered' || status === 'Approved') {
            return `<span class="bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400 text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase">${label}</span>`;
        }
        if (status === 'In Progress' || status === 'On The Way') {
            return `<span class="bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-400 text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase">${label}</span>`;
        }
        return `<span class="bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-400 text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase">${label}</span>`;
    }

    function showToast(msg, type = 'info', duration = 3500) {
        const container = document.getElementById('toastContainer');
        const toast = document.createElement('div');

        let bg = 'bg-slate-900 text-white';
        if (type === 'success') bg = 'bg-sky-600 text-white shadow-sky-500/30';
        if (type === 'error') bg = 'bg-red-600 text-white';

        toast.className = `p-4 rounded-2xl shadow-xl text-xs font-bold ${bg} flex items-start gap-3 transition duration-300 max-w-xs pointer-events-auto`;
        toast.innerHTML = `<i class="fa-solid fa-snowflake mt-0.5 shrink-0"></i> <span></span>`;
        toast.querySelector('span').textContent = msg;

        container.appendChild(toast);
        setTimeout(() => toast.remove(), duration);
    }

    // Pop-up notification card for technicians / assistants. Closes by itself after about 10 seconds.
    function showTaskPopup(title, message, icon = 'fa-bell', tone = 'sky') {
        const tones = {
            sky: 'border-l-sky-500 text-sky-500',
            amber: 'border-l-amber-500 text-amber-500',
            teal: 'border-l-teal-500 text-teal-500'
        };
        const toneClass = tones[tone] || tones.sky;
        let box = document.getElementById('taskPopupContainer');
        if (!box) {
            box = document.createElement('div');
            box.id = 'taskPopupContainer';
            box.className = 'fixed top-20 right-4 left-4 sm:left-auto sm:w-80 z-[60] space-y-3 pointer-events-none';
            document.body.appendChild(box);
        }
        const card = document.createElement('div');
        card.className = `pointer-events-auto rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 ${toneClass.split(' ')[0]} shadow-2xl p-4 flex items-start gap-3`;
        card.innerHTML = `
            <i class="fa-solid ${icon} ${toneClass.split(' ')[1]} mt-0.5 shrink-0"></i>
            <div class="min-w-0 flex-1">
                <span class="block text-xs font-extrabold">${escapeHtml(title)}</span>
                <span class="block text-xs text-slate-500 dark:text-slate-400 mt-0.5 break-words">${escapeHtml(message)}</span>
            </div>
            <button type="button" class="text-slate-400 hover:text-slate-600 dark:hover:text-white shrink-0"><i class="fa-solid fa-xmark"></i></button>`;
        card.querySelector('button').addEventListener('click', () => card.remove());
        box.appendChild(card);
        setTimeout(() => card.remove(), 10000);
    }

    // Looks for things the technician / assistant should be told about and shows each once:
    // a task newly assigned to them, a teammate accepting a shared task, a delayed fix coming back.
    function checkTechNotifications() {
        const me = state.currentUser;
        if (!me || me.role !== 'technician') return;
        state.allTasks = JSON.parse(localStorage.getItem('ca_tasks')) || state.allTasks;
        const key = `ca_task_seen_${me.username}`;
        let seen = {};
        try { seen = JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { seen = {}; }

        const popups = [];
        state.tasks.forEach(task => {
            if (task.status === 'Done' || !isTaskAssignedTo(task, me.username)) return;
            const delayState = getDelayState(task);
            if (delayState === 'delayed') return; // hidden from workers while delayed
            let stamp;
            let popup = null;
            if (delayState === 'returned') {
                stamp = 'returned:' + task.delay.until;
                popup = [L('Delayed fix is due back', 'إصلاح مؤجل حان موعد عودته'), task.title, 'fa-calendar-check', 'teal'];
            } else if (task.status === 'Open') {
                stamp = 'assigned:' + (task.assignedAt || '');
                popup = [L('New task assigned to you', 'مهمة جديدة معيّنة لك'), task.title, 'fa-bell', 'amber'];
            } else {
                stamp = 'accepted:' + (task.acceptedAt || '');
                if (task.acceptedBy && task.acceptedBy !== me.username) {
                    popup = [L('Task accepted by your teammate', 'قبل زميلك المهمة'), `@${task.acceptedBy} — ${task.title}`, 'fa-hand', 'sky'];
                }
            }
            if (seen[task.id] === stamp) return;
            seen[task.id] = stamp;
            if (popup) popups.push(popup);
        });
        localStorage.setItem(key, JSON.stringify(seen));

        popups.slice(0, 3).forEach(p => showTaskPopup(...p));
        if (popups.length > 3) {
            showTaskPopup(L(`${popups.length - 3} more updates`, `${popups.length - 3} تحديثات أخرى`), L('Open Home to see all your tasks.', 'افتح الرئيسية لرؤية كل مهامك.'), 'fa-bell', 'sky');
        }
    }

    function renderApp() {
        applyLanguage();
        renderAuthBox();
        renderHomeGallery();
        renderProducts();
        renderTechServices();
        renderPolicies();
        applyRoleBasedNav();
        refreshQuickNav(getCurrentViewId());
        applySiteRename();
    }

    // Shows/hides nav items based on the logged-in account's role
    function applyRoleBasedNav() {
        const homeNav = document.getElementById('nav-home');
        const productsNav = document.getElementById('nav-products');
        const techFixNav = document.getElementById('nav-tech-fix');
        const contactNav = document.getElementById('nav-contact');
        const dashNav = document.getElementById('nav-dashboard');
        const customerLogNav = document.getElementById('nav-customer-log');
        const chatsNav = document.getElementById('nav-chats');
        const arabiNav = document.getElementById('nav-arabi');
        const mapNav = document.getElementById('nav-map');
        const insuranceNav = document.getElementById('nav-insurance');

        const role = state.currentUser ? state.currentUser.role : null;
        const isTechnician = role === 'technician';
        const isCustomerServices = role === 'hr';

        // Technicians get their own stripped-down nav: "Home" (their active
        // tasks — redirected transparently by navigateTo), "Dashboard" (their
        // completed-task log), Who Are We, and About & Policies. Everything
        // else — Products, Tech Fix, Contact, Customer Log, Chats — is hidden
        // for them. Head admin & Customer Services get Home/Products/Tech-Fix/
        // Contact as normal, plus Customer Log (and Chats for the support team);
        // the Dashboard nav link stays hidden since clicking their name
        // (top-right) already opens the dashboard.
        if (homeNav) homeNav.classList.remove('hidden');
        if (productsNav) productsNav.classList.toggle('hidden', isTechnician);
        if (techFixNav) techFixNav.classList.toggle('hidden', isTechnician || isCustomerServices);
        if (contactNav) contactNav.classList.toggle('hidden', isTechnician);
        if (dashNav) dashNav.classList.toggle('hidden', !isTechnician);
        if (customerLogNav) customerLogNav.classList.toggle('hidden', !(isTopAdmin(role) || isCustomerServices));
        if (chatsNav) chatsNav.classList.toggle('hidden', !(isTopAdmin(role) || isCustomerServices));
        if (arabiNav) arabiNav.classList.toggle('hidden', !(isTopAdmin(role) || isCustomerServices));
        if (mapNav) mapNav.classList.toggle('hidden', !(isTopAdmin(role) || isCustomerServices));
        if (insuranceNav) insuranceNav.classList.toggle('hidden', !(isTopAdmin(role) || isCustomerServices));
        const paymentsNav = document.getElementById('nav-payments');
        if (paymentsNav) paymentsNav.classList.toggle('hidden', !(isTopAdmin(role) || isCustomerServices));
        updatePaymentsBadge();
        if (typeof updateChatsBadge === 'function') updateChatsBadge();

        // Technicians and assistants share their live position while they are logged in.
        if (isTechnician) startLocationSharing();
        else if (locShare.user) stopLocationSharing();
    }

    // Brand logo click: everyone goes "home" — navigateTo transparently sends
    // technicians to their active-tasks Home instead of the marketing page.
    function goBrandHome() {
        navigateTo('home');
    }

    async function bootstrapCoolingArt() {
        if (window.__coolingArtBootstrapped) return;
        window.__coolingArtBootstrapped = true;
        await restoreSession();
        setInterval(checkLateTasks, 10000);
        setInterval(checkTechNotifications, 10000);
        // Keeps Customer Services / Head Admin's "Customer Chats" list live so a new
        // chat request (or a customer's new message) shows up without a manual refresh.
        setInterval(() => {
            if (!state.currentUser || !(isTopAdmin(state.currentUser.role) || state.currentUser.role === 'hr')) return;
            if (getCurrentViewId() === 'chats') renderAdminChats(); else updateChatsBadge();
        }, 3000);
        applyLanguage();
        renderApp();
        initContactBot();
        // Prefer the URL hash (works with browser back/forward), then fall back to the
        // last-visited view so a plain page refresh reopens where the person left off.
        const initialView = location.hash ? location.hash.replace('#', '') : (sessionStorage.getItem('ca_last_view') || 'home');
        navigateTo(initialView, true);
    }

    if (document.readyState === 'loading') {
        window.addEventListener('DOMContentLoaded', bootstrapCoolingArt);
    } else {
        bootstrapCoolingArt();
    }

    function openDeleteOrderModal(orderId, title) {
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
            showToast('Only the head admin can delete orders.', 'error');
            return;
        }

        orderToDeleteId = orderId;
        const modal = document.getElementById('deleteUserModal');
        const msg = document.getElementById('deleteUserModalMsg');
        if (msg) {
            msg.innerText = `Are you sure you want to delete order "${title}"?`;
        }
        modal.classList.remove('hidden');
    }

    function confirmDeleteOrder() {
        if (!orderToDeleteId) return;
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
            showToast('Only the head admin can delete orders.', 'error');
            closeDeleteUserModal();
            return;
        }

        purgeOrders(order => order.id === orderToDeleteId);
        saveState();
        orderToDeleteId = null;
        closeDeleteUserModal();
        showToast('Order successfully deleted!', 'success');
        renderAdminDashboard();
    }

    function confirmResetTotalRevenue() {
    if (nonAcView()) return;
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
            showToast('Only the head admin can reset revenue.', 'error');
            return;
        }
        document.getElementById('revenueResetModal').classList.remove('hidden');
    }

    function closeRevenueResetModal() {
        document.getElementById('revenueResetModal').classList.add('hidden');
    }

    function executeRevenueReset() {
    if (nonAcView()) return;
        closeRevenueResetModal();
        state.revenueResetBaseline = getAllRevenue();
        saveState();
        showToast('Total revenue has been reset.', 'success');
        renderAdminDashboard();
    }

    // ================= SITE -> WORSHA RENAME =================
    // Replaces any standalone "Site" label (never the compound "On-Site") with "Worsha".
    function applySiteRename() {
        if (!document.body) return;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
            if (n.nodeValue && /\bSite\b/.test(n.nodeValue) && !/On-Site/.test(n.nodeValue)) {
                n.nodeValue = n.nodeValue.replace(/(?<!On-)\bSite\b/g, 'Worsha');
            }
        }
    }

    // ================= STAFF RATINGS (Who We Are) =================
    // Average rating a staff member received: customer ratings left on orders whose
    // linked task was assigned to (and completed by) that person. Phone numbers are
    // no longer shown on this page — photo, name, role and ratings only.
    function renderStaffRating(username) {
        const ratings = state.orders
            .filter(o => o.customerFeedback && typeof o.customerFeedback.rating === 'number')
            .filter(o => {
                const task = getLinkedTaskForOrder(o.id);
                return task && isTaskAssignedTo(task, username);
            });
        if (!ratings.length) {
            return `<p class="text-[10px] text-slate-400 italic pt-0.5">${L('No ratings yet', 'لا توجد تقييمات بعد')}</p>`;
        }
        const avg = ratings.reduce((s, o) => s + o.customerFeedback.rating, 0) / ratings.length;
        return `<div class="flex items-center gap-1.5 pt-0.5">${renderStarRow(avg, 'text-xs')}<span class="text-[10px] text-slate-400 font-bold">${avg.toFixed(1)} (${ratings.length})</span></div>`;
    }

    // ================= SHARED DYNAMIC EDIT MODAL =================
    function openDynamicModal(html) {
        closeDynamicModal();
        const wrap = document.createElement('div');
        wrap.id = 'dynamicEditModal';
        wrap.className = 'fixed inset-0 bg-slate-900/70 backdrop-blur-sm z-50 flex items-center justify-center p-4';
        wrap.innerHTML = `<div class="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 max-w-lg w-full p-6 space-y-5 shadow-2xl max-h-[90vh] overflow-y-auto custom-scrollbar">${html}</div>`;
        wrap.addEventListener('click', e => { if (e.target === wrap) closeDynamicModal(); });
        document.body.appendChild(wrap);
    }

    function closeDynamicModal() {
        const m = document.getElementById('dynamicEditModal');
        if (m) m.remove();
    }

    const EDIT_INPUT_CLS = 'w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-3 focus:outline-none focus:ring-2 focus:ring-sky-500';
    const EDIT_LBL = txt => `<label class="block font-bold uppercase text-slate-500 mb-1">${txt}</label>`;

    // ================= EDIT PRODUCT (name / category / price / image / specs / stock) =================
    function openEditProductModal(id) {
        if (!canManageAreas()) return;
        const p = state.products.find(x => x.id === id);
        if (!p) return;
        openDynamicModal(`
        <div class="flex justify-between items-center border-b border-slate-100 dark:border-slate-800 pb-3">
            <h3 class="font-bold text-lg">${t('edit_product')}</h3>
            <button onclick="closeDynamicModal()" class="text-slate-400 hover:text-slate-600 dark:hover:text-white"><i class="fa-solid fa-xmark text-lg"></i></button>
        </div>
        <div class="space-y-3 text-xs">
            <div>${EDIT_LBL(t('item_details'))}<input type="text" id="editProdName" value="${escapeHtml(p.name)}" class="${EDIT_INPUT_CLS}"></div>
            <div>${EDIT_LBL(L('Category', 'الفئة'))}<input type="text" id="editProdCategory" value="${escapeHtml(p.category || '')}" class="${EDIT_INPUT_CLS}"></div>
            <div>${EDIT_LBL(t('price_egp'))}<input type="number" id="editProdPrice" min="0" step="any" value="${Number(p.price) || 0}" class="${EDIT_INPUT_CLS}"></div>
            ${imagePickFieldHtml('editProdImage', 'editProdImagePreview', 'previewEditProdImage', p.image)}
            <div>${EDIT_LBL(L('Specs / description', 'المواصفات / الوصف'))}<textarea id="editProdSpecs" rows="2" class="${EDIT_INPUT_CLS}">${escapeHtml(p.specs || '')}</textarea></div>
            <label class="flex items-center gap-2 font-bold text-red-500 cursor-pointer"><input type="checkbox" id="editProdOutOfStock" ${p.outOfStock ? 'checked' : ''} class="accent-red-500"> ${t('stock_label')}</label>
            <button onclick="saveProductEdit('${p.id}')" class="w-full bg-sky-500 hover:bg-sky-600 text-white font-bold py-3 rounded-xl text-xs uppercase tracking-wider transition">${t('save_changes')}</button>
        </div>`);
        pendingEditProdImage = p.image || null;
    }

    let pendingEditProdImage = null;
    let pendingEditSvcImage = null;
    const previewEditProdImage = makeImagePickHandler(v => pendingEditProdImage = v, 'editProdImagePreview');
    const previewEditSvcImage = makeImagePickHandler(v => pendingEditSvcImage = v, 'editSvcImagePreview');

    function saveProductEdit(id) {
        if (!canManageAreas()) return;
        const p = state.products.find(x => x.id === id);
        if (!p) return;
        const name = document.getElementById('editProdName').value.trim();
        const price = Number(document.getElementById('editProdPrice').value);
        if (!name || isNaN(price) || price < 0) {
            showToast(L('Please enter a valid name and price.', 'يرجى إدخال اسم وسعر صحيحين.'), 'error');
            return;
        }
        p.name = name;
        p.category = document.getElementById('editProdCategory').value.trim() || p.category;
        p.price = price;
        p.image = pendingEditProdImage || '';
        p.specs = document.getElementById('editProdSpecs').value.trim();
        p.outOfStock = document.getElementById('editProdOutOfStock').checked;
        saveState();
        closeDynamicModal();
        showToast(L('Product updated.', 'تم تحديث المنتج.'), 'success');
        renderProducts();
    }

    // ================= EDIT SERVICE / REPAIR (name / price / description / image) =================
    function openEditServiceModal(id) {
        if (!canManageAreas()) return;
        const s = state.services.find(x => x.id === id);
        if (!s) return;
        openDynamicModal(`
        <div class="flex justify-between items-center border-b border-slate-100 dark:border-slate-800 pb-3">
            <h3 class="font-bold text-lg">${t('edit_service')}</h3>
            <button onclick="closeDynamicModal()" class="text-slate-400 hover:text-slate-600 dark:hover:text-white"><i class="fa-solid fa-xmark text-lg"></i></button>
        </div>
        <div class="space-y-3 text-xs">
            <div>${EDIT_LBL(t('item_details'))}<input type="text" id="editSvcName" value="${escapeHtml(s.name)}" class="${EDIT_INPUT_CLS}"></div>
            <div>${EDIT_LBL(t('price_egp'))}<input type="number" id="editSvcPrice" min="0" step="any" value="${Number(s.price) || 0}" class="${EDIT_INPUT_CLS}"></div>
            ${imagePickFieldHtml('editSvcImage', 'editSvcImagePreview', 'previewEditSvcImage', s.image)}
            <div>${EDIT_LBL(L('Description', 'الوصف'))}<textarea id="editSvcDesc" rows="3" class="${EDIT_INPUT_CLS}">${escapeHtml(s.desc || '')}</textarea></div>
            <button onclick="saveServiceEdit('${s.id}')" class="w-full bg-sky-500 hover:bg-sky-600 text-white font-bold py-3 rounded-xl text-xs uppercase tracking-wider transition">${t('save_changes')}</button>
        </div>`);
        pendingEditSvcImage = s.image || null;
    }

    function saveServiceEdit(id) {
        if (!canManageAreas()) return;
        const s = state.services.find(x => x.id === id);
        if (!s) return;
        const name = document.getElementById('editSvcName').value.trim();
        const price = Number(document.getElementById('editSvcPrice').value);
        if (!name || isNaN(price) || price < 0) {
            showToast(L('Please enter a valid name and price.', 'يرجى إدخال اسم وسعر صحيحين.'), 'error');
            return;
        }
        s.name = name;
        s.price = price;
        s.image = pendingEditSvcImage || '';
        s.desc = document.getElementById('editSvcDesc').value.trim();
        saveState();
        closeDynamicModal();
        showToast(L('Service updated.', 'تم تحديث الخدمة.'), 'success');
        renderTechServices();
    }

    // ================= EDIT ORDER (item details / price / location / gateway / status) =================
    function openEditOrderModal(orderId) {
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) {
            showToast(L('Only the head admin can edit orders.', 'المسؤول الرئيسي فقط يمكنه تعديل الطلبات.'), 'error');
            return;
        }
        const o = state.orders.find(x => x.id === orderId);
        if (!o) return;
        const statuses = ['Pending Dispatch', 'Inspection Requested', 'In Progress', 'On The Way', 'Delivered', 'Completed', 'Active / Verified', 'Open', 'Done', 'Cancelled'];
        if (o.status && !statuses.includes(o.status)) statuses.unshift(o.status);
        openDynamicModal(`
        <div class="flex justify-between items-center border-b border-slate-100 dark:border-slate-800 pb-3">
            <h3 class="font-bold text-lg">${t('edit_order')} — ${escapeHtml(acId(o.id))}</h3>
            <button onclick="closeDynamicModal()" class="text-slate-400 hover:text-slate-600 dark:hover:text-white"><i class="fa-solid fa-xmark text-lg"></i></button>
        </div>
        <div class="space-y-3 text-xs">
            <div>${EDIT_LBL(t('item_details'))}<input type="text" id="editOrderItem" value="${escapeHtml(o.itemTitle || '')}" class="${EDIT_INPUT_CLS}"></div>
            <div>${EDIT_LBL(t('price_egp'))}<input type="number" id="editOrderAmount" min="0" step="any" value="${Number(o.amount) || 0}" class="${EDIT_INPUT_CLS}"></div>
            <div>${EDIT_LBL(escapeHtml(t('service_location_label')))}<input type="text" id="editOrderLocation" value="${escapeHtml(o.location || '')}" class="${EDIT_INPUT_CLS}"></div>
            <div>${EDIT_LBL(escapeHtml(t('th_gateway')))}<input type="text" id="editOrderGateway" value="${escapeHtml(o.gateway || '')}" class="${EDIT_INPUT_CLS}"></div>
            <div>${EDIT_LBL(t('status_label'))}<select id="editOrderStatus" class="${EDIT_INPUT_CLS}">${statuses.map(s => `<option value="${escapeHtml(s)}" ${s === o.status ? 'selected' : ''}>${escapeHtml(s)}</option>`).join('')}</select></div>
            <button onclick="saveOrderEdit('${o.id}')" class="w-full bg-sky-500 hover:bg-sky-600 text-white font-bold py-3 rounded-xl text-xs uppercase tracking-wider transition">${t('save_changes')}</button>
        </div>`);
    }

    function saveOrderEdit(orderId) {
        if (!state.currentUser || !isTopAdmin(state.currentUser.role)) return;
        const o = state.orders.find(x => x.id === orderId);
        if (!o) return;
        const item = document.getElementById('editOrderItem').value.trim();
        const amount = Number(document.getElementById('editOrderAmount').value);
        if (!item || isNaN(amount) || amount < 0) {
            showToast(L('Please enter valid item details and price.', 'يرجى إدخال تفاصيل وسعر صحيحين.'), 'error');
            return;
        }
        o.itemTitle = item;
        o.amount = amount;
        o.location = document.getElementById('editOrderLocation').value.trim();
        o.gateway = document.getElementById('editOrderGateway').value.trim();
        o.status = document.getElementById('editOrderStatus').value;
        saveState();
        closeDynamicModal();
        showToast(L('Order updated.', 'تم تحديث الطلب.'), 'success');
        renderAdminDashboard();
    }

    function openForgotPasswordModal() {
        showToast(L('Contact support to verify your identity and recover your account.',
            'تواصل مع الدعم للتحقق من هويتك واستعادة حسابك.'), 'info', 6000);
    }

    // ================= CONTACT US BOT (homepage assistant) =================
    // Floating "Contact Us" assistant: greets the visitor, collects name + phone,
    // then routes them to Orders / Repairs / Insurance — or hands the conversation
    // over to the Customer Services team (round-robin assignment).
    let botStep = 'closed';      // closed | ask_contact | menu | await_issue | in_chat | rate_cs | closed_notice
    let botName = '';
    let botPhone = '';
    let botChatId = null;
    let botMatchedUserId = null;
    let botRatingThen = null;    // optional callback to run once the customer rates (or skips) a CS chat
    let botRatingChatId = null;  // the chat the rating prompt on screen is about

    // ---- A customer's chat stays open until it is explicitly ended (by the customer or by an agent) ----
    function botSamePhone(a, b) {
        const x = intakePhoneDigits(a), y = intakePhoneDigits(b);
        return x.length >= 7 && x === y;
    }
    function csFindOpenChatFor(userId) {
        if (!userId) return null;
        return loadCsChats()
            .filter(c => c.status === 'open' && c.customerUserId === userId)
            .sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')))[0] || null;
    }
    // A chat the team closed while the customer was away and that was never rated or skipped (last 7 days).
    function csFindUnratedClosedChatFor(userId) {
        if (!userId) return null;
        const since = Date.now() - 7 * 24 * 3600 * 1000;
        return loadCsChats()
            .filter(c => c.status === 'closed' && c.customerUserId === userId && !c.customerRating && !c.ratingSkipped
                && new Date(c.closedAt || 0).getTime() > since)
            .sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')))[0] || null;
    }
    function botResumeChat(chat) {
        const box = document.getElementById('chatBotMessages');
        if (box) box.innerHTML = '';
        botHideMenu();
        botChatId = chat.id;
        botName = chat.customerName || botName;
        botPhone = chat.customerPhone || botPhone;
        botMatchedUserId = chat.customerUserId || botMatchedUserId;
        botStep = 'in_chat';
        renderBotMessages();
    }
    function botSyncHeader() {
        const end = document.getElementById('botEndBtn');
        if (end) end.classList.toggle('hidden', !(botStep === 'in_chat' && botChatId));
    }

    // Looks up the typed name against our registered accounts (case-insensitive,
    // matches full name, username, or first name so "ahmed" / "Ahmed" / "Ahmed Hassan"
    // all resolve to the same registered customer).
    function findRegisteredUserByName(nameInput) {
        const q = String(nameInput || '').trim().toLowerCase();
        if (!q) return null;
        return state.users.find(u => {
            const uName = String(u.name || '').trim().toLowerCase();
            const uUser = String(u.username || '').trim().toLowerCase();
            const uFirst = uName.split(' ')[0];
            return uName === q || uUser === q || uFirst === q;
        }) || null;
    }

    // Lets the visitor reset the assistant at any point (main menu, mid-issue, or
    // even a live CS conversation) and start a fresh conversation from scratch.
    function botStartNewChat() {
        botHideMenu();
        if (botStep === 'rate_cs') {
            // Leaving the rating prompt: count it as skipped so it is not asked again.
            csMarkRatingSkipped(botRatingChatId);
            botRatingThen = null;
            botChatId = null;
            startBotConversation();
            return;
        }
        if (botStep === 'in_chat' && botChatId) {
            const cur = loadCsChats().find(c => c.id === botChatId);
            if (cur && cur.status === 'open') {
                // An open chat is never ended by accident: it stays open until the customer taps End chat.
                botAddMessage('bot', L('Your chat is still open. Tap the stop icon at the top (End chat) when you are finished.', 'محادثتك ما زالت مفتوحة. اضغط على أيقونة الإيقاف بالأعلى (إنهاء المحادثة) عندما تنتهي.'));
                return;
            }
            const chatId = botChatId;
            botChatId = null;
            botAskCsRating(chatId, () => startBotConversation());
            return;
        }
        botChatId = null;
        startBotConversation();
    }

    // The customer ends the conversation on purpose: it moves to history, then they can rate it.
    function botEndChat() {
        if (botStep !== 'in_chat' || !botChatId) return;
        if (!confirm(L('End this chat? You will not be able to send more messages in it.', 'إنهاء هذه المحادثة؟ لن تتمكن من إرسال رسائل أخرى فيها.'))) return;
        const chats = loadCsChats();
        const chat = chats.find(c => c.id === botChatId);
        const chatId = botChatId;
        if (chat && chat.status === 'open') {
            const now = new Date().toISOString();
            chat.status = 'closed';
            chat.closedAt = now;
            chat.closedBy = 'customer';
            chat.messages.push({ from: 'system', text: 'Chat ended by the customer.', at: now });
            chat.lastActivity = now;
            saveCsChats(chats);
            if (getCurrentViewId() === 'chats') renderAdminChats(); else updateChatsBadge();
        }
        botAddMessage('bot', L('You ended this conversation. It is saved in our chat history.', 'لقد أنهيت هذه المحادثة. تم حفظها في سجل المحادثات لدينا.'));
        botAskCsRating(chatId);
    }

    function csMarkRatingSkipped(chatId) {
        if (!chatId) return;
        const chats = loadCsChats();
        const chat = chats.find(c => c.id === chatId);
        if (chat && !chat.customerRating && !chat.ratingSkipped) { chat.ratingSkipped = true; saveCsChats(chats); }
    }

    // Opens the sign-up form so an unregistered visitor can create an account.
    function botOpenSignup() {
        botHideMenu();
        const panel = document.getElementById('contactBotPanel');
        if (panel) panel.classList.add('hidden');
        toggleAuthMode('signup');
        openAuthModal();
    }

    // Invites the customer to rate the conversation (stars + optional comment). `andThen`
    // (optional) runs once they've rated or skipped.
    function botAskCsRating(chatId, andThen) {
        const chats = loadCsChats();
        const chat = chats.find(c => c.id === chatId);
        if (chat && (chat.customerRating || chat.ratingSkipped)) {
            // Already rated / skipped (e.g. re-triggered by a poll) — move straight on.
            botRatingChatId = chatId;
            botStep = 'rate_cs';
            botRatingThen = andThen || null;
            proceedAfterCsRating();
            return;
        }
        botStep = 'rate_cs';
        botRatingChatId = chatId;
        botRatingThen = andThen || null;
        botHideMenu();
        const stars = [1, 2, 3, 4, 5].map(n => `
        <button type="button" data-star="${n}" onclick="csPickStar(${n})" class="text-2xl px-1 text-slate-300 hover:scale-110 transition" aria-label="${n}">
            <i class="fa-solid fa-star"></i>
        </button>`).join('');
        botAddMessage('bot', `${L('How was your experience with our Customer Service team?', 'كيف كانت تجربتك مع فريق خدمة العملاء؟')}
        <div id="csRatingWidget" data-rating="0">
            <div class="flex gap-1 mt-2">${stars}</div>
            <input id="csRatingComment" type="text" maxlength="200" autocomplete="off" placeholder="${L('Add a comment (optional)', 'أضف تعليقاً (اختياري)')}" class="mt-2 w-full bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500">
            <button type="button" onclick="submitCsRating('${chatId}')" class="mt-2 w-full bg-sky-500 hover:bg-sky-600 text-white font-bold rounded-lg py-1.5 text-xs transition">${L('Send rating', 'إرسال التقييم')}</button>
        </div>`);
        botShowMenu([
            { icon: 'fa-forward', label: L('Skip', 'تخطي'), action: 'skipCsRating()' }
        ]);
    }

    function csPickStar(n) {
        const widget = document.getElementById('csRatingWidget');
        if (!widget) return;
        widget.dataset.rating = String(n);
        widget.querySelectorAll('[data-star]').forEach(b => {
            const on = Number(b.dataset.star) <= n;
            b.classList.toggle('text-amber-400', on);
            b.classList.toggle('text-slate-300', !on);
        });
    }

    // Saves the stars (and comment) against the chat so they show in the admin's history
    // and count toward the agents who answered.
    function submitCsRating(chatId) {
        if (botStep !== 'rate_cs') return;
        const widget = document.getElementById('csRatingWidget');
        const rating = widget ? Number(widget.dataset.rating) : 0;
        if (!rating) {
            showToast(L('Tap a star first.', 'اضغط على نجمة أولاً.'), 'error');
            return;
        }
        const comment = (document.getElementById('csRatingComment')?.value || '').trim().slice(0, 200);
        const chats = loadCsChats();
        const chat = chats.find(c => c.id === chatId);
        if (chat) {
            chat.customerRating = { rating, comment, submittedAt: new Date().toISOString() };
            saveCsChats(chats);
        }
        if (widget) {
            widget.outerHTML = `<p class="text-xs text-amber-400 mt-2">${'★'.repeat(rating)}${'☆'.repeat(5 - rating)} <span class="text-slate-400">${L('Thanks for rating us!', 'شكراً لتقييمك!')}</span></p>`;
        }
        proceedAfterCsRating();
    }

    function skipCsRating() {
        if (botStep !== 'rate_cs') return;
        csMarkRatingSkipped(botRatingChatId);
        proceedAfterCsRating();
    }

    function proceedAfterCsRating() {
        botHideMenu();
        const next = botRatingThen;
        botRatingThen = null;
        if (typeof next === 'function') next();
        else finishCsRating();
    }

    function finishCsRating() {
        botChatId = null;
        botStep = 'closed_notice';
        botAddMessage('bot', L('Thanks for chatting with us today!', 'شكراً لتواصلك معنا اليوم!'));
        botShowMenu([
            { icon: 'fa-rotate-right', label: L('Start new chat', 'بدء محادثة جديدة'), action: 'botStartNewChat()' }
        ]);
    }

    function initContactBot() {
        if (document.getElementById('contactBotBtn')) return;

        const btn = document.createElement('button');
        btn.id = 'contactBotBtn';
        btn.type = 'button';
        btn.title = L('Contact Us', 'تواصل معنا');
        btn.className = 'fixed right-4 z-[60] flex flex-col items-center gap-1.5 bg-transparent p-0';
        btn.innerHTML = `
        <span class="relative w-14 h-14 rounded-full bg-sky-500 hover:bg-sky-600 text-white shadow-lg shadow-sky-500/40 flex items-center justify-center transition hover:scale-105">
            <i class="fa-solid fa-headset text-xl"></i><span class="bot-dot">1</span>
        </span>
        <span class="text-[10px] font-extrabold uppercase tracking-wide text-white bg-sky-600/90 px-2.5 py-1 rounded-full shadow">${L('Contact Us', 'تواصل معنا')}</span>`;
        btn.onclick = toggleContactBot;
        document.body.appendChild(btn);

        // friendly nudge bubble (once per session)
        try {
            if (!sessionStorage.getItem('ca_bot_nudged')) setTimeout(() => {
                const p = document.getElementById('contactBotPanel');
                if ((p && !p.classList.contains('hidden')) || document.getElementById('contactBotNudge')) return;
                const n = document.createElement('div');
                n.id = 'contactBotNudge';
                n.innerHTML = `<span>${L('Need help? Ask me anything 👋', 'تحتاج مساعدة؟ اسألني أي شيء 👋')}</span><button type="button" aria-label="Close">×</button>`;
                n.onclick = e => { if (e.target.tagName === 'BUTTON') botDismissNudge(); else toggleContactBot(); };
                document.body.appendChild(n);
                sessionStorage.setItem('ca_bot_nudged', '1');
            }, 4500);
        } catch (e) { /* storage blocked: skip the nudge */ }

        const panel = document.createElement('div');
        panel.id = 'contactBotPanel';
        panel.className = 'hidden fixed right-4 z-[60] w-[calc(100vw-2.5rem)] max-w-sm bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col overflow-hidden';
        panel.innerHTML = `
        <div class="bg-gradient-to-r from-sky-600 to-cyan-500 text-white px-5 py-4 flex items-center justify-between shrink-0">
            <div class="flex items-center gap-3">
                <div class="w-9 h-9 rounded-xl bg-white/20 flex items-center justify-center"><i class="fa-solid fa-headset"></i></div>
                <div>
                    <span class="block text-sm font-extrabold">${L('Contact Us', 'تواصل معنا')}</span>
                    <span class="block text-[10px] text-sky-100"><span class="bot-online"></span>${L('Cooling Art Assistant · Online', 'مساعد كولينج آرت · متصل')}</span>
                </div>
            </div>
            <div class="flex items-center gap-3 shrink-0">
                <button type="button" id="botEndBtn" onclick="botEndChat()" title="${L('End chat', 'إنهاء المحادثة')}" class="hidden text-white/80 hover:text-white"><i class="fa-solid fa-circle-stop"></i></button>
                <button type="button" onclick="botStartNewChat()" title="${L('Start new chat', 'محادثة جديدة')}" class="text-white/80 hover:text-white"><i class="fa-solid fa-rotate-right"></i></button>
                <button type="button" onclick="toggleContactBot()" class="text-white/80 hover:text-white"><i class="fa-solid fa-xmark"></i></button>
            </div>
        </div>
        <div id="chatBotMessages" class="flex-1 min-h-[200px] max-h-[45vh] overflow-y-auto p-4 space-y-3 text-xs bg-slate-50 dark:bg-slate-950/50"></div>
        <div id="chatBotMenu" class="shrink-0 border-t border-slate-100 dark:border-slate-800 p-3 space-y-2 hidden"></div>
        <form id="chatBotForm" class="shrink-0 border-t border-slate-100 dark:border-slate-800 p-3 flex gap-2 bg-white dark:bg-slate-900">
            <input type="text" id="chatBotInput" autocomplete="off" maxlength="300" placeholder="${L('Type your message...', 'اكتب رسالتك...')}" class="flex-1 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2.5 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500">
            <button type="submit" class="w-10 h-10 rounded-xl bg-sky-500 hover:bg-sky-600 text-white flex items-center justify-center transition shrink-0"><i class="fa-solid fa-paper-plane"></i></button>
        </form>`;
        document.body.appendChild(panel);
        document.getElementById('chatBotForm').addEventListener('submit', e => { e.preventDefault(); handleBotInput(); });

        // While the customer is in a CS conversation and the panel is open, poll
        // for the agent's replies so they appear without refreshing.
        setInterval(() => {
            const p = document.getElementById('contactBotPanel');
            if (botStep === 'in_chat' && botChatId && p && !p.classList.contains('hidden')) renderBotMessages();
        }, 5000);
    }

    function toggleContactBot() {
        const panel = document.getElementById('contactBotPanel');
        const opening = panel.classList.contains('hidden');
        panel.classList.toggle('hidden');
        if (!opening) return;
        botDismissNudge();
        if (window.matchMedia && matchMedia('(hover: hover)').matches) setTimeout(() => { const i = document.getElementById('chatBotInput'); if (i) i.focus(); }, 80);
        if (botStep === 'closed' || botStep === 'ask_contact') startBotConversation();
        else if (botStep === 'menu') showBotMainMenu();
        else if (botStep === 'in_chat') renderBotMessages();
        else if (botStep === 'closed_notice') {
            botShowMenu([
                { icon: 'fa-rotate-right', label: L('Start new chat', 'بدء محادثة جديدة'), action: 'botStartNewChat()' }
            ]);
        }
    }

    let botInstant = false, botBusyUntil = 0, botMenuTimer = null;

    function botAddMessage(who, html) {
        const box = document.getElementById('chatBotMessages');
        if (!box) return;
        const row = document.createElement('div');
        const pop = botInstant ? '' : ' bot-msg';
        const bubble = h => `<div class="max-w-[85%] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl rounded-tl-sm px-3.5 py-2.5 leading-relaxed">${h}</div>`;
        if (who === 'bot') {
            row.className = 'flex justify-start' + pop;
            if (botInstant) {
                row.innerHTML = bubble(html);
            } else {
                // typing dots first, then the message (queued so several messages arrive one after another)
                const now = Date.now();
                const start = Math.max(now, botBusyUntil);
                const len = String(html).replace(/<[^>]+>/g, '').length;
                const end = start + Math.min(1100, 380 + len * 6);
                botBusyUntil = end;
                const dots = '<div class="bot-typing" aria-label="typing"><span></span><span></span><span></span></div>';
                if (start > now) { row.style.display = 'none'; setTimeout(() => { row.style.display = ''; row.innerHTML = dots; box.scrollTop = box.scrollHeight; }, start - now); }
                else row.innerHTML = dots;
                setTimeout(() => { if (!row.isConnected) return; row.innerHTML = bubble(html); box.scrollTop = box.scrollHeight; }, end - now);
            }
        } else {
            row.className = 'flex justify-end' + pop;
            row.innerHTML = `<div class="max-w-[85%] bg-sky-500 text-white rounded-2xl rounded-tr-sm px-3.5 py-2.5 leading-relaxed">${escapeHtml(html)}</div>`;
        }
        box.appendChild(row);
        box.scrollTop = box.scrollHeight;
        botSyncHeader();
    }

    function botShowMenu(buttons) {
        const menu = document.getElementById('chatBotMenu');
        if (!menu) return;
        clearTimeout(botMenuTimer);
        const render = () => {
            menu.innerHTML = buttons.map((b, i) => `
        <button type="button" onclick='${b.action}' style="animation-delay:${i * 70}ms" class="bot-chip w-full text-start bg-white dark:bg-slate-800 hover:bg-sky-50 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 font-bold transition flex items-center gap-2.5">
            <i class="fa-solid ${b.icon} text-sky-500"></i>${b.label}
        </button>`).join('');
            menu.classList.remove('hidden');
            const box = document.getElementById('chatBotMessages');
            if (box) box.scrollTop = box.scrollHeight;
        };
        const wait = botBusyUntil - Date.now();
        if (wait > 0 && !botInstant) { menu.classList.add('hidden'); botMenuTimer = setTimeout(render, wait); }
        else render();
    }

    function botHideMenu() {
        clearTimeout(botMenuTimer);
        const m = document.getElementById('chatBotMenu');
        if (m) m.classList.add('hidden');
        botSyncHeader();
    }

    function startBotConversation() {
        const box = document.getElementById('chatBotMessages');
        if (box) box.innerHTML = '';
        botBusyUntil = 0;
        botHideMenu();
        botStep = 'ask_contact';
        botName = '';
        botPhone = '';
        botMatchedUserId = null;
        botRatingThen = null;

        // If the user is already logged in, auto-fill their credentials and skip
        // straight to the main menu — no need to type name + phone.
        if (state.currentUser) {
            botName = state.currentUser.name || state.currentUser.username;
            botMatchedUserId = state.currentUser.id;
            botPhone = state.currentUser.phone || '';
            // A chat that is still open is picked up exactly where it was left.
            const openChat = csFindOpenChatFor(botMatchedUserId);
            if (openChat) { botResumeChat(openChat); return; }
            botStep = 'menu';
            botAddMessage('bot', `<strong>${L('Hello!', 'مرحباً!')} ${escapeHtml(botName)} 👋</strong><br>${L('Welcome back to Cooling Art. What can I help you with?', 'أهلاً بعودتك إلى كولينج آرت. كيف يمكنني مساعدتك؟')}`);
            const unrated = csFindUnratedClosedChatFor(botMatchedUserId);
            if (unrated) { botAskCsRating(unrated.id, () => showBotMainMenu()); return; }
            showBotMainMenu();
            return;
        }

        // Guest: show two separate input fields for name and phone
        botAddMessage('bot', `<strong>${L('Hello! Welcome to Cooling Art.', 'مرحباً! أهلاً بك في كولينج آرت.')}</strong><br>${L('To help you faster, please enter your name and phone number below.', 'لخدمتك بشكل أسرع، يرجى إدخال اسمك ورقم هاتفك أدناه.')}`);
        showBotCredentialForm();
    }

    function handleBotInput() {
        const input = document.getElementById('chatBotInput');
        const text = input.value.trim();
        if (!text) return;
        input.value = '';

        // In an open CS conversation, everything the customer types goes to the chat.
        if (botStep === 'in_chat' && botChatId) {
            botAddMessage('user', text);
            appendChatMessage(botChatId, 'customer', text);
            return;
        }

        botAddMessage('user', text);

        if (botStep === 'rate_cs') {
            botAddMessage('bot', L('Please tap a star above to rate us, or tap "Skip".', 'يرجى الضغط على نجمة بالأعلى لتقييمنا، أو الضغط على "تخطي".'));
            return;
        }

        if (botStep === 'closed_notice') {
            botAddMessage('bot', L('That conversation has ended. Tap "Start new chat" below to begin a new one.', 'انتهت تلك المحادثة. اضغط على "بدء محادثة جديدة" أدناه للبدء من جديد.'));
            botShowMenu([
                { icon: 'fa-rotate-right', label: L('Start new chat', 'بدء محادثة جديدة'), action: 'botStartNewChat()' }
            ]);
            return;
        }

        if (botStep === 'ask_contact') {
            // Guest typed into the free-text input while the credential form is shown;
            // just remind them to use the dedicated fields.
            botAddMessage('bot', L('Please use the Name and Phone fields below to identify yourself.', 'يرجى استخدام حقلَي الاسم والهاتف أدناه للتعريف بنفسك.'));
            showBotCredentialForm();
            return;
        }

        if (botStep === 'menu') { botIntentReply(text); return; }

        if (botStep === 'await_issue') {
            const chat = createCsChat({ name: botName, phone: botPhone, topic: text, userId: botMatchedUserId });
            if (!chat) {
                botAddMessage('bot', L('Sorry, no customer service agent is available right now. Please try again later or use the Contact Us page.', 'عذراً، لا يتوفر وكيل خدمة عملاء حالياً. يرجى المحاولة لاحقاً أو استخدام صفحة تواصل معنا.'));
                showBotMainMenu();
                return;
            }
            botChatId = chat.id;
            botStep = 'in_chat';
            botAddMessage('bot', L('Thank you! Your message has been passed to our customer service team. The first available agent will reply here — you can keep typing in this chat.', 'شكراً! تم تمرير رسالتك إلى فريق خدمة العملاء. سيرد عليك أول موظف متاح هنا — يمكنك الاستمرار في الكتابة في هذه المحادثة.'));
        }
    }

function botDismissNudge() {
        const n = document.getElementById('contactBotNudge'); if (n) n.remove();
        const d = document.querySelector('#contactBotBtn .bot-dot'); if (d) d.remove();
    }

    function botOpenInsurance() {
        const panel = document.getElementById('contactBotPanel');
        if (panel) panel.classList.add('hidden');
        if (typeof openInsuranceModal === 'function') openInsuranceModal();
    }

    function botOrderStatus(refRaw) {
        const ref = String(refRaw).toUpperCase().replace(/\s+/g, '-');
        if (!state.currentUser) {
            botAddMessage('bot', L('For privacy, please log in first, then send me your order number again.', 'للخصوصية، يرجى تسجيل الدخول أولاً ثم إرسال رقم الطلب مرة أخرى.'));
            return;
        }
        const me = state.currentUser;
        const o = (state.orders || []).find(x => String(x.id).toUpperCase() === ref);
        const allowed = o && (o.username === me.username || o.userId === (typeof getCurrentUserId === 'function' ? getCurrentUserId() : null) ||
            (typeof isStaffRole === 'function' && isStaffRole(me.role)));
        if (!allowed) {
            botAddMessage('bot', L(`I couldn't find an order <strong>${escapeHtml(ref)}</strong> on your account. Check the number and try again.`, `لم أجد طلباً بالرقم <strong>${escapeHtml(ref)}</strong> في حسابك. تحقق من الرقم وحاول مجدداً.`));
            return;
        }
        botAddMessage('bot', `📦 <strong>${escapeHtml(o.id)}</strong><br>${escapeHtml(o.itemTitle || '')}<br>${L('Status', 'الحالة')}: <strong>${escapeHtml(o.status || '—')}</strong>`);
    }

    // Free-text understanding (English + Arabic keywords) for the main-menu step.
    function botIntentReply(text) {
        const s = String(text).toLowerCase();
        const w = re => re.test(s);
        const egp = t('egp_symbol', 'EGP');
        const more = { icon: 'fa-list', label: L('More options', 'خيارات أخرى'), action: 'showBotMainMenu()' };
        const cs = { icon: 'fa-headset', label: L('Talk to Customer Service', 'التحدث إلى خدمة العملاء'), action: 'botTopic("cs")' };

        const ref = String(text).match(/\b(?:ORD|REP|INS)[-\s]?[A-Z0-9][A-Z0-9-]{3,}\b/i);
        if (ref) { botOrderStatus(ref[0]); botShowMenu([more, cs]); return; }

        if (w(/\b(hi|hello|hey|hola)\b|مرحب|أهلا|اهلا|السلام|صباح|مساء/)) {
            botAddMessage('bot', `${L('Hi', 'أهلاً')} ${escapeHtml(botName || '')} 👋 ${L('Ask me about prices, repairs, insurance, or send an order number to check its status.', 'اسألني عن الأسعار أو الصيانة أو التأمين، أو أرسل رقم الطلب لمعرفة حالته.')}`);
            showBotMainMenu(); return;
        }
        if (w(/\b(thanks|thank you|thx)\b|شكر/)) {
            botAddMessage('bot', L("You're welcome! 😊 Anything else I can help with?", 'على الرحب والسعة! 😊 هل تحتاج شيئاً آخر؟'));
            showBotMainMenu(); return;
        }
        if (w(/instapay|insta pay|vodafone|فودافون|انستا|إنستا|pay|دفع|ادفع/) && !w(/insur|تأمين|تامين/)) { botFaq('pay'); return; }
        if (w(/track|status|my order|طلباتي|حالة|تتبع/)) { botFaq('track'); return; }
        if (w(/insur|warrant|تأمين|تامين|ضمان/)) {
            botAddMessage('bot', `🛡️ ${L('Cooling Art Protection Insurance covers breakdowns, electrical failures and Freon leaks for <strong>100 EGP / month</strong>, paid by InstaPay or Vodafone Cash.', 'تأمين كولينج آرت يغطي الأعطال والمشاكل الكهربائية وتسريب الفريون مقابل <strong>100 جنيه شهرياً</strong> عبر إنستاباي أو فودافون كاش.')}`);
            botShowMenu([{ icon: 'fa-shield-heart', label: L('Open insurance plan', 'فتح خطة التأمين'), action: 'botOpenInsurance()' }, more, cs]); return;
        }
        if (w(/price|cost|how much|cheap|offer|سعر|اسعار|أسعار|بكام|كام|تكلف|عرض/)) {
            const pl = state.products.slice(0, 3).map(p => `• ${escapeHtml(p.name)} — <strong>${Number(p.price).toLocaleString()} ${egp}</strong>`).join('<br>');
            const sl = state.services.slice(0, 3).map(x => `• ${escapeHtml(x.name)} — <strong>${Number(x.price).toLocaleString()} ${egp}</strong>`).join('<br>');
            botAddMessage('bot', `${L('Here are some prices:', 'بعض الأسعار:')}<br>${pl}<br><br>${L('Repairs:', 'الصيانة:')}<br>${sl}`);
            botShowMenu([{ icon: 'fa-box', label: L('Open Products page', 'فتح صفحة المنتجات'), action: 'botNavigate("products")' }, more, cs]); return;
        }
        if (w(/repair|fix|freon|leak|broken|noise|not cooling|maint|technic|صيان|تصليح|عطل|فريون|تسريب|خربان|مش بيبرد|فني/)) { botTopic('repairs'); return; }
        if (w(/\b(buy|order|ac|unit|product|catalog)\b|تكييف|شراء|اشتري|اطلب|منتج|جهاز/)) { botTopic('orders'); return; }
        if (w(/contact|phone|call|whatsapp|email|number|hotline|تواصل|تليفون|هاتف|رقم|اتصال|واتس|ايميل|بريد/)) {
            const c = (typeof loadContactInfo === 'function') ? loadContactInfo() : { email: '', phone: '', whatsapp: '' };
            botAddMessage('bot', `📞 <strong>${escapeHtml(c.phone)}</strong><br>💬 WhatsApp: <strong>${escapeHtml(c.whatsapp)}</strong><br>✉️ ${escapeHtml(c.email)}`);
            botShowMenu([{ icon: 'fa-address-book', label: L('Open Contact page', 'فتح صفحة التواصل'), action: 'botNavigate("contact")' }, more, cs]); return;
        }
        if (w(/area|where|deliver|zone|cover|منطقة|مناطق|توصيل|فين|تغطية/)) {
            const names = (state.areas || []).map(a => escapeHtml(state.currentLang === 'ar' && a.nameAr ? a.nameAr : a.name)).join('، ');
            botAddMessage('bot', names ? `📍 ${L('We currently serve:', 'نخدم حالياً:')} ${names}` : L('Tell us your area when you book and we will confirm coverage.', 'أخبرنا بمنطقتك عند الحجز وسنؤكد التغطية.'));
            botShowMenu([more, cs]); return;
        }
        if (w(/agent|human|person|support|someone|complain|موظف|خدمة العملاء|شكوى|حد يكلمني/)) { botTopic('cs'); return; }

        botAddMessage('bot', L("I didn't quite get that 🤔 Try: <em>prices</em>, <em>repair</em>, <em>insurance</em>, <em>contact</em>, or an order number like ORD-…", 'لم أفهم تماماً 🤔 جرّب: <em>الأسعار</em> أو <em>صيانة</em> أو <em>تأمين</em> أو <em>تواصل</em> أو رقم طلب مثل ORD-…'));
        showBotMainMenu();
    }

    function showBotMainMenu() {
        botStep = 'menu';
        showBotCredentialForm(false); // hide credential form if still showing
        botShowMenu([
            { icon: 'fa-box', label: L('Orders — browse AC units', 'الطلبات — تصفح أجهزة التكييف'), action: 'botTopic("orders")' },
            { icon: 'fa-screwdriver-wrench', label: L('Repairs — book a technical fix', 'الصيانة — حجز خدمة فنية'), action: 'botTopic("repairs")' },
            { icon: 'fa-shield-heart', label: L('Insurance — plan & payment', 'التأمين — الخطة والدفع'), action: 'botFaq("ins")' },
            { icon: 'fa-wallet', label: L('Payment — InstaPay / Vodafone', 'الدفع — انستا باي / فودافون'), action: 'botFaq("pay")' },
            { icon: 'fa-location-dot', label: L('Track my orders & payments', 'تتبع طلباتي ومدفوعاتي'), action: 'botFaq("track")' },
            { icon: 'fa-map', label: L('Service areas & contact', 'مناطق الخدمة والتواصل'), action: 'botFaq("areas")' },
            { icon: 'fa-headset', label: L('Talk to Customer Service', 'التحدث إلى خدمة العملاء'), action: 'botTopic("cs")' }
        ]);
    }

    // Prepared answers: every answer ends with follow-up choices.
    function botFaq(key) {
        botHideMenu();
        const egp = t('egp_symbol', 'EGP');
        const back = { icon: 'fa-list', label: L('Main menu', 'القائمة الرئيسية'), action: 'showBotMainMenu()' };
        const cs = { icon: 'fa-headset', label: L('Talk to Customer Service', 'التحدث إلى خدمة العملاء'), action: 'botTopic("cs")' };
        const say = (en, ar) => botAddMessage('bot', L(en, ar));
        const c = (icon, en, ar, action) => ({ icon, label: L(en, ar), action });
        const insNum = 'coolingart@instapay', vfNum = '010 9876 5432';
        const T = {
            ins: () => { say('🛡️ Cooling Art Protection Insurance — what would you like to know?', '🛡️ تأمين كولينج آرت — عن ماذا تريد أن تسأل؟');
                botShowMenu([c('fa-circle-check', 'What is covered?', 'ماذا يغطي؟', 'botFaq("ins_cover")'), c('fa-coins', 'Price & how to pay', 'السعر وطريقة الدفع', 'botFaq("ins_pay")'), c('fa-shield-heart', 'Pay my insurance now', 'ادفع تأميني الآن', 'botOpenInsurance()'), back]); },
            ins_cover: () => { say('Covered: breakdowns, electrical failures and Freon leaks for your registered AC unit, as long as the monthly payment is approved.', 'يشمل: الأعطال والمشاكل الكهربائية وتسريب الفريون للوحدة المسجلة، طالما تمت الموافقة على الدفعة الشهرية.');
                botShowMenu([c('fa-coins', 'Price & how to pay', 'السعر وطريقة الدفع', 'botFaq("ins_pay")'), c('fa-shield-heart', 'Pay my insurance now', 'ادفع تأميني الآن', 'botOpenInsurance()'), back]); },
            ins_pay: () => { say(`Insurance costs <strong>100 ${egp} / month</strong>. Pay by InstaPay (<strong>${insNum}</strong>) or Vodafone Cash (<strong>${vfNum}</strong>), then enter the transaction reference. It shows as <strong>Pending</strong> in your dashboard until the admin approves it.`, `التأمين <strong>100 جنيه / شهر</strong>. ادفع عبر انستا باي (<strong>${insNum}</strong>) أو فودافون كاش (<strong>${vfNum}</strong>) ثم اكتب رقم العملية. تظهر <strong>بانتظار الموافقة</strong> في لوحتك حتى يوافق المسؤول.`);
                botShowMenu([c('fa-shield-heart', 'Pay my insurance now', 'ادفع تأميني الآن', 'botOpenInsurance()'), c('fa-clock', 'How long is approval?', 'كم تستغرق الموافقة؟', 'botFaq("pay_time")'), back]); },
            pay: () => { say('💳 Which payment method do you need help with?', '💳 أي طريقة دفع تريد المساعدة بها؟');
                botShowMenu([c('fa-building-columns', 'InstaPay steps', 'خطوات انستا باي', 'botFaq("pay_insta")'), c('fa-mobile-screen', 'Vodafone Cash steps', 'خطوات فودافون كاش', 'botFaq("pay_voda")'), c('fa-clock', 'How long is approval?', 'كم تستغرق الموافقة؟', 'botFaq("pay_time")'), c('fa-money-bill-wave', 'Pay the technician (repair)', 'الدفع للفني (الصيانة)', 'botFaq("pay_tech")'), back]); },
            pay_insta: () => { say(`1) Transfer the amount to <strong>${insNum}</strong>.<br>2) Copy the transaction reference.<br>3) Paste it in the order / insurance form and submit.<br>Status stays <strong>Pending</strong> until approved.`, `1) حوّل المبلغ إلى <strong>${insNum}</strong>.<br>2) انسخ رقم العملية.<br>3) ألصقه في نموذج الطلب / التأمين وأرسل.<br>تبقى الحالة <strong>بانتظار الموافقة</strong> حتى تتم الموافقة.`);
                botShowMenu([c('fa-location-dot', 'Track my payments', 'تتبع مدفوعاتي', 'botFaq("track")'), c('fa-wallet', 'Other payment help', 'مساعدة أخرى في الدفع', 'botFaq("pay")'), back]); },
            pay_voda: () => { say(`1) Send the amount to <strong>${vfNum}</strong>.<br>2) Enter your 11-digit sender phone number in the form.<br>3) Submit — status is <strong>Pending</strong> until approved.`, `1) أرسل المبلغ إلى <strong>${vfNum}</strong>.<br>2) اكتب رقم هاتفك المرسل (11 رقماً) في النموذج.<br>3) أرسل — الحالة <strong>بانتظار الموافقة</strong> حتى تتم الموافقة.`);
                botShowMenu([c('fa-location-dot', 'Track my payments', 'تتبع مدفوعاتي', 'botFaq("track")'), c('fa-wallet', 'Other payment help', 'مساعدة أخرى في الدفع', 'botFaq("pay")'), back]); },
            pay_time: () => { say('Every InstaPay / Vodafone payment is checked by the admin team. Once approved, your dashboard changes from <strong>Pending</strong> to <strong>Approved</strong>. Need it faster? Talk to Customer Service.', 'يراجع فريق الإدارة كل دفعة انستا باي / فودافون. بعد الموافقة تتغير حالتها في لوحتك من <strong>بانتظار الموافقة</strong> إلى <strong>تمت الموافقة</strong>. تحتاج أسرع؟ تحدث مع خدمة العملاء.');
                botShowMenu([c('fa-location-dot', 'Track my payments', 'تتبع مدفوعاتي', 'botFaq("track")'), cs, back]); },
            pay_tech: () => { say('For repairs you pay the technician after the job: Cash, InstaPay or Vodafone Cash. For InstaPay / Vodafone the technician records the payment number, and it appears in your dashboard as <strong>Pending</strong> until approved.', 'في الصيانة تدفع للفني بعد إنجاز العمل: نقداً أو انستا باي أو فودافون كاش. عند انستا باي / فودافون يسجل الفني رقم العملية وتظهر في لوحتك <strong>بانتظار الموافقة</strong> حتى تتم الموافقة.');
                botShowMenu([c('fa-screwdriver-wrench', 'Book a repair', 'احجز صيانة', 'botNavigate("tech-fix")'), back]); },
            track: () => {
                if (!state.currentUser) { say('Please log in first to see your orders and payments.', 'يرجى تسجيل الدخول أولاً لعرض طلباتك ومدفوعاتك.'); botShowMenu([back, cs]); return; }
                const mine = (state.orders || []).filter(o => String(o.username || '').toLowerCase() === state.currentUser.username.toLowerCase()).slice(0, 5);
                if (!mine.length) { say('You have no orders yet.', 'ليس لديك طلبات بعد.'); botShowMenu([c('fa-box', 'Browse AC units', 'تصفح الأجهزة', 'botNavigate("products")'), c('fa-screwdriver-wrench', 'Book a repair', 'احجز صيانة', 'botNavigate("tech-fix")'), back]); return; }
                const payTxt = o => { let st = ''; if (o.type === 'Insurance') st = o.status === 'Approved' ? 'approved' : o.status === 'Rejected' ? 'rejected' : 'pending'; else if (o.type === 'Tech Fix Service') { const k = getLinkedTaskForOrder(o.id); st = k && Number(k.amountReceived) > 0 ? k.paymentStatus : ''; } else st = o.paymentStatus; if (!st || st === 'none') return ''; return ' · ' + ({ pending: L('Payment pending', 'الدفع بانتظار الموافقة'), approved: L('Payment approved', 'تمت الموافقة على الدفع'), rejected: L('Payment rejected', 'تم رفض الدفع') }[st] || ''); };
                botAddMessage('bot', `${L('Your latest orders:', 'آخر طلباتك:')}<br>` + mine.map(o => `• <strong>${escapeHtml(o.id)}</strong> — ${escapeHtml(o.itemTitle || '')}<br>&nbsp;&nbsp;${escapeHtml(o.status || '—')}${payTxt(o)}`).join('<br>'));
                botShowMenu([c('fa-id-card', 'Open my dashboard', 'افتح لوحتي', 'botNavigate("customer-dashboard")'), back, cs]); },
            areas: () => { const names = (state.areas || []).map(a => escapeHtml(state.currentLang === 'ar' && a.nameAr ? a.nameAr : a.name)).join('، ');
                const ct = (typeof loadContactInfo === 'function') ? loadContactInfo() : { email: '', phone: '', whatsapp: '' };
                botAddMessage('bot', `${names ? '📍 ' + L('We serve:', 'نخدم:') + ' ' + names + '<br><br>' : ''}📞 <strong>${escapeHtml(ct.phone)}</strong><br>💬 WhatsApp: <strong>${escapeHtml(ct.whatsapp)}</strong><br>✉️ ${escapeHtml(ct.email)}`);
                botShowMenu([c('fa-address-book', 'Open Contact page', 'افتح صفحة التواصل', 'botNavigate("contact")'), cs, back]); },
            rep_book: () => { say('Booking a repair: 1) open Repairs, 2) pick the service, 3) choose your area and the unit to check, 4) confirm. A technician is dispatched, and you pay after the job.', 'حجز صيانة: 1) افتح الصيانة، 2) اختر الخدمة، 3) اختر منطقتك والوحدة المطلوب فحصها، 4) أكّد. يتم إرسال فني وتدفع بعد إنجاز العمل.');
                botShowMenu([c('fa-screwdriver-wrench', 'Open Repairs page', 'افتح صفحة الصيانة', 'botNavigate("tech-fix")'), c('fa-wallet', 'Payment help', 'مساعدة الدفع', 'botFaq("pay")'), back]); },
            rep_prices: () => { const items = state.services.slice(0, 5).map(x => `• ${escapeHtml(x.name)} — <strong>${Number(x.price).toLocaleString()} ${egp}</strong>`).join('<br>');
                botAddMessage('bot', `${L('Repair prices:', 'أسعار الصيانة:')}<br>${items}`);
                botShowMenu([c('fa-screwdriver-wrench', 'Book a repair', 'احجز صيانة', 'botNavigate("tech-fix")'), back]); },
            ord_how: () => { say('Buying a unit: 1) open Products, 2) tap Order, 3) pay by InstaPay or Vodafone Cash and paste the reference, 4) choose location. Your order shows <strong>Pending</strong> payment until approved.', 'شراء وحدة: 1) افتح المنتجات، 2) اضغط طلب، 3) ادفع بانستا باي أو فودافون كاش والصق رقم العملية، 4) اختر موقعك. يظهر طلبك بدفع <strong>بانتظار الموافقة</strong> حتى تتم الموافقة.');
                botShowMenu([c('fa-box', 'Open Products page', 'افتح صفحة المنتجات', 'botNavigate("products")'), c('fa-wallet', 'Payment help', 'مساعدة الدفع', 'botFaq("pay")'), back]); }
        };
        (T[key] || T.pay)();
    }
    window.botFaq = botFaq;

    // Shows (or hides) the two-field credential form inside the bot panel.
    // When show=true (default), renders name + phone inputs with a Submit button
    // into #chatBotMenu so it sits above the message input naturally.
    function showBotCredentialForm(show = true) {
        const menu = document.getElementById('chatBotMenu');
        if (!menu) return;
        if (!show) {
            if (!menu.querySelector('.bot-cred-form')) return; // not showing
            menu.classList.add('hidden');
            menu.innerHTML = '';
            return;
        }
        menu.innerHTML = `
        <div class="bot-cred-form space-y-2">
            <input type="text" id="botCredName" autocomplete="name" maxlength="60"
                placeholder="${L('Your full name', 'اسمك الكامل')}"
                class="w-full bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2.5 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500">
            <input type="tel" id="botCredPhone" autocomplete="tel" maxlength="20"
                placeholder="${L('Phone number (e.g. 01012345678)', 'رقم الهاتف (مثال: 01012345678)')}"
                class="w-full bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2.5 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500">
            <button type="button" onclick="submitBotCredentials()"
                class="w-full bg-sky-500 hover:bg-sky-600 text-white font-bold rounded-xl py-2.5 text-xs transition">
                ${L('Continue', 'متابعة')} <i class="fa-solid fa-arrow-right ms-1"></i>
            </button>
            <button type="button" onclick="botOpenSignup()"
                class="w-full text-xs text-sky-500 hover:underline text-center">
                ${L("Don't have an account? Sign up", 'ليس لديك حساب؟ إنشاء حساب')}
            </button>
        </div>`;
        menu.classList.remove('hidden');
        document.getElementById('botCredName')?.focus();
    }

    // Called when the guest presses Continue in the credential form.
    function submitBotCredentials() {
        const nameVal = (document.getElementById('botCredName')?.value || '').trim();
        const phoneVal = (document.getElementById('botCredPhone')?.value || '').replace(/[\s-]/g, '');

        if (!nameVal) {
            document.getElementById('botCredName')?.focus();
            botAddMessage('bot', L('Please enter your name.', 'يرجى إدخال اسمك.'));
            return;
        }
        if (!phoneVal || phoneVal.length < 10) {
            document.getElementById('botCredPhone')?.focus();
            botAddMessage('bot', L('Please enter a valid phone number.', 'يرجى إدخال رقم هاتف صحيح.'));
            return;
        }

        // Echo the submission as a user bubble
        botAddMessage('user', `${nameVal} — ${phoneVal}`);

        const matched = findRegisteredUserByName(nameVal);
        if (!matched) {
            botAddMessage('bot', `${L('Sorry, we couldn\'t find', 'عذراً، لم نتمكن من العثور على')} <strong>${escapeHtml(nameVal)}</strong> ${L('in our registered customers. Please check the name as it appears on your account, or sign up below.', 'ضمن عملائنا المسجلين. يرجى التحقق من الاسم كما هو مسجل في حسابك، أو أنشئ حساباً أدناه.')}`);
            showBotCredentialForm(); // keep form visible
            return;
        }

        botMatchedUserId = matched.id;
        botName = matched.name;
        botPhone = phoneVal;
        // Their chat is still open: continue it (only when the typed phone is the one on the chat or the account).
        const openChat = csFindOpenChatFor(matched.id);
        if (openChat && [openChat.customerPhone, matched.phone, matched.contactPhone, matched.whatsapp].some(x => botSamePhone(phoneVal, x))) {
            botResumeChat(openChat);
            return;
        }
        botStep = 'menu';
        botAddMessage('bot', `${L('Nice to meet you', 'سعيد بمعرفتك')} <strong>${escapeHtml(botName)}</strong>! ${L('What do you need help with?', 'بم يمكنني مساعدتك؟')}`);
        showBotMainMenu();
    }

    // Called whenever the auth state changes (login or logout) to reset the bot
    // so it reflects the new session state cleanly.
    function botResetForAuthChange() {
        botChatId = null;
        botRatingThen = null;
        startBotConversation();
        // Keep the panel closed — the reset happens silently in the background.
        // If it was already open, re-open it to show the fresh state.
        const panel = document.getElementById('contactBotPanel');
        if (panel && !panel.classList.contains('hidden')) {
            // panel is open — refresh its content now
        } else if (panel) {
            // panel is closed — just prime the state so next open is fresh
            botStep = 'closed';
        }
    }

    function botTopic(topic) {
        botHideMenu();
        const egp = t('egp_symbol', 'EGP');
        if (topic === 'orders') {
            const items = state.products.slice(0, 3).map(p => `• ${escapeHtml(p.name)} — <strong>${Number(p.price).toLocaleString()} ${egp}</strong>`).join('<br>');
            botAddMessage('bot', `${L('Here are some of our best-selling units:', 'إليك بعض أكثر الوحدات مبيعاً:')}<br>${items}<br><br>${L('Tap below to see the full catalog and place an order:', 'اضغط بالأسفل لعرض كامل المنتجات وتقديم طلب:')}`);
            botShowMenu([
                { icon: 'fa-arrow-right', label: L('Open Products page', 'فتح صفحة المنتجات'), action: 'botNavigate("products")' },
                { icon: 'fa-circle-question', label: L('How do I order & pay?', 'كيف أطلب وأدفع؟'), action: 'botFaq("ord_how")' },
                { icon: 'fa-list', label: L('Main menu', 'القائمة الرئيسية'), action: 'showBotMainMenu()' },
                { icon: 'fa-headset', label: L('Talk to Customer Service', 'التحدث إلى خدمة العملاء'), action: 'botTopic("cs")' }
            ]);
        } else if (topic === 'repairs') {
            const items = state.services.slice(0, 3).map(s => `• ${escapeHtml(s.name)} — <strong>${Number(s.price).toLocaleString()} ${egp}</strong>`).join('<br>');
            botAddMessage('bot', `${L('Our repair services:', 'خدمات الصيانة لدينا:')}<br>${items}<br><br>${L('Tap below to book a certified technician:', 'اضغط بالأسفل لحجز فني معتمد:')}`);
            botShowMenu([
                { icon: 'fa-arrow-right', label: L('Open Repairs page', 'فتح صفحة الصيانة'), action: 'botNavigate("tech-fix")' },
                { icon: 'fa-circle-question', label: L('How does booking work?', 'كيف يتم الحجز؟'), action: 'botFaq("rep_book")' },
                { icon: 'fa-tags', label: L('Repair prices', 'أسعار الصيانة'), action: 'botFaq("rep_prices")' },
                { icon: 'fa-wallet', label: L('How do I pay?', 'كيف أدفع؟'), action: 'botFaq("pay_tech")' },
                { icon: 'fa-list', label: L('Main menu', 'القائمة الرئيسية'), action: 'showBotMainMenu()' }
            ]);
        } else if (topic === 'cs') {
            const csUsers = state.users.filter(u => u.role === 'hr');
            if (!csUsers.length) {
                botAddMessage('bot', L('Sorry, no customer service agent is available right now. Please try again later.', 'عذراً، لا يتوفر وكيل خدمة عملاء حالياً. يرجى المحاولة لاحقاً.'));
                showBotMainMenu();
                return;
            }
            botStep = 'await_issue';
            botAddMessage('bot', L('Sure! Please type your question or describe what you need, and I will pass it to our customer service team right away.', 'بالتأكيد! اكتب سؤالك أو ما تحتاجه وسأقوم بتمريره إلى فريق خدمة العملاء فوراً.'));
        }
    }

    function botNavigate(view) {
        botHideMenu();
        const panel = document.getElementById('contactBotPanel');
        if (panel) panel.classList.add('hidden');
        navigateTo(view);
    }

    // Renders the customer's view of an open CS conversation (bot side of the chat).
    function renderBotMessages() {
        const box = document.getElementById('chatBotMessages');
        if (!box || !botChatId) return;
        const chats = loadCsChats();
        const chat = chats.find(c => c.id === botChatId);
        if (!chat) return;
        botInstant = true; // re-render of existing messages: no typing animation
        box.innerHTML = `<p class="text-center text-[10px] text-slate-400 font-bold uppercase tracking-wide">${L('Conversation with Customer Service', 'محادثة مع خدمة العملاء')}</p>`;
        // 'bot'-role bubbles render raw HTML (used for our own scripted messages), so an
        // agent's free-typed reply must be escaped here first or stray <, >, & can make
        // part of their message vanish or misrender. Customer-authored ('user') bubbles
        // already escape internally, so pass those through as-is.
        (chat.messages || []).forEach(m => {
            if (m.from === 'cs') botAddMessage('bot', escapeHtml(m.text));
            else if (m.from === 'system') box.insertAdjacentHTML('beforeend', `<p class="text-center text-[10px] text-slate-400 font-bold">${L('Chat ended by the customer.', 'أنهى العميل المحادثة.')}</p>`);
            else botAddMessage('user', m.text);
        });

        // The agent closed the chat from their side — let the customer know, stop
        // them from typing into a dead conversation, and invite them to rate it.
        if (chat.status === 'closed' && botStep === 'in_chat') {
            if (chat.closedBy !== 'customer') botAddMessage('bot', L('This conversation has been closed by our team. Thanks for reaching out!', 'تم إغلاق هذه المحادثة من قبل فريقنا. شكراً لتواصلك معنا!'));
            botAskCsRating(chat.id);
        }
        botInstant = false;
        botSyncHeader();
    }

    // ================= CUSTOMER SERVICE CHATS (no assignment: any agent can answer) =================
    function loadCsChats() {
        try {
            const stored = JSON.parse(localStorage.getItem('ca_cs_chats'));
            if (Array.isArray(stored)) return stored;
        } catch (e) { /* none saved yet */ }
        return [];
    }

    function saveCsChats(chats) {
        localStorage.setItem('ca_cs_chats', JSON.stringify(chats));
    }

    function createCsChat({ name, phone, topic, userId }) {
        const chats = loadCsChats();
        // Chats are not assigned to anyone: every Customer Services agent sees them and any of them can answer.
        if (!state.users.some(u => u.role === 'hr')) return null;
        const now = new Date().toISOString();
        const chat = {
            id: createDateBasedId('CHAT'),
            customerName: name || 'Customer',
            customerPhone: phone || '',
            customerUserId: userId || null,   // links back to the registered account, when known
            topic: String(topic || '').slice(0, 300),
            answeredBy: [],               // usernames of the agents who replied (filled in when they answer)
            status: 'open',
            createdAt: now,
            lastActivity: now,
            messages: [{ from: 'customer', text: String(topic || ''), at: now }]
        };
        chats.unshift(chat);
        saveCsChats(chats);
        if (getCurrentViewId() === 'chats') renderAdminChats(); else updateChatsBadge();
        return chat;
    }

    function appendChatMessage(chatId, from, text) {
        const chats = loadCsChats();
        const chat = chats.find(c => c.id === chatId);
        if (!chat) return;
        if (from === 'customer' && chat.status !== 'open') {
            if (botChatId === chatId) renderBotMessages();
            return;
        }
        let agent = '';
        if (from === 'cs') {
            const u = state.currentUser;
            if (!u || !(u.role === 'hr' || isTopAdmin(u.role)) || chat.status !== 'open') {
                showToast(L('Only Customer Services or the admin can reply to an open chat.', 'فقط خدمة العملاء أو المسؤول يمكنهم الرد على محادثة مفتوحة.'), 'error');
                return;
            }
            agent = u.username;
            if (!Array.isArray(chat.answeredBy)) chat.answeredBy = [];
            if (!chat.answeredBy.includes(agent)) chat.answeredBy.push(agent);
        }
        const msg = { from, text: String(text).slice(0, 500), at: new Date().toISOString() };
        if (agent) msg.by = agent;      // who wrote this reply
        chat.messages.push(msg);
        chat.lastActivity = new Date().toISOString();
        saveCsChats(chats);
        // Refresh just the chats card, not the whole dashboard — a full dashboard
        // rebuild would wipe out whatever an agent is mid-typing into a reply box.
        if (getCurrentViewId() === 'chats') renderAdminChats(); else updateChatsBadge();
        if (from === 'cs' && botChatId === chatId && botStep === 'in_chat') renderBotMessages();
    }

    // ================= CS CHATS PAGE: conversation list + chat window + history =================
    // Admin / Executive Director: sees every chat and can reply and close, the same as Customer Services.
    // Customer Services: sees every chat; any agent can open one, reply and close it.
    let csChatsTab = 'active';      // 'active' | 'history'
    let csFilters = { q: '', rating: 'all', agent: 'all', closer: 'all', from: '', to: '' };
    let csSelectedChatId = null;
    let csWindowKey = '';           // which chat/state the window frame was last built for

    function csIsStaff() {
        const u = state.currentUser;
        return !!u && (isTopAdmin(u.role) || u.role === 'hr');
    }
    function csCanReply() {
        return !!state.currentUser && (state.currentUser.role === 'hr' || isTopAdmin(state.currentUser.role));   // Customer Services + Admin / Executive Director
    }
    function csVisibleChats() {
        return csIsStaff() ? loadCsChats() : [];
    }
    // Agents who answered this chat (older chats fall back to their old fixed agent).
    function csChatAgents(c) {
        return Array.isArray(c.answeredBy) ? c.answeredBy : (c.assignedTo ? [c.assignedTo] : []);
    }
    function csAgentLabel(username) {
        const u = username ? state.users.find(x => x.username === username) : null;
        return u ? (u.name || u.username) : (username || L('Agent', 'موظف'));
    }
    function csAgentNames(c) {
        return csChatAgents(c).map(csAgentLabel).join(', ');
    }
    // Unread = the customer spoke last and this viewer hasn't opened the chat since.
    function csIsUnread(c) {
        const u = state.currentUser;
        const msgs = c.messages || [];
        const last = msgs[msgs.length - 1];
        if (!u || !last || last.from !== 'customer') return false;
        return !(c.seen && c.seen[u.username] === c.lastActivity);
    }
    function csMarkSeen(chatId) {
        const u = state.currentUser;
        if (!u) return;
        const chats = loadCsChats();
        const c = chats.find(x => x.id === chatId);
        if (!c) return;
        if (!c.seen) c.seen = {};
        if (c.seen[u.username] === c.lastActivity) return;
        c.seen[u.username] = c.lastActivity;
        saveCsChats(chats);
    }

    // Red counter on the "Chats" nav icon: open chats with something new for this viewer.
    function updateChatsBadge() {
        const badge = document.getElementById('navChatsBadge');
        if (!badge) return;
        const n = csIsStaff() ? csVisibleChats().filter(c => c.status === 'open' && csIsUnread(c)).length : 0;
        badge.textContent = n > 99 ? '99+' : String(n);
        badge.classList.toggle('hidden', n === 0);
    }

    // ---- history details: duration, who closed it, rating ----
    function csDurationMs(c) {
        const a = new Date(c.createdAt || 0).getTime();
        const b = new Date(c.closedAt || c.lastActivity || c.createdAt || 0).getTime();
        return Math.max(0, b - a);
    }
    function csFormatDuration(ms) {
        const m = Math.round(ms / 60000);
        if (m < 1) return L('< 1 min', 'أقل من دقيقة');
        if (m < 60) return L(`${m} min`, `${m} د`);
        const h = Math.floor(m / 60), r = m % 60;
        return r ? L(`${h} h ${r} min`, `${h} س ${r} د`) : L(`${h} h`, `${h} س`);
    }
    function csClosedByLabel(c) {
        if (c.status === 'open') return '';
        if (c.closedBy === 'customer') return L('Closed by customer', 'أنهاها العميل');
        return c.closedBy ? `${L('Closed by', 'أغلقها')} ${csAgentLabel(c.closedBy)}` : L('Closed', 'مغلقة');
    }
    function csRatingValue(c) {
        return c.customerRating && typeof c.customerRating.rating === 'number' ? c.customerRating.rating : null;
    }

    // ---- search + filters (the bar is built once so typing is never interrupted by the live refresh) ----
    function csChatMatches(c) {
        const f = csFilters;
        if (f.q) {
            const term = normalizeIntakeText(f.q);
            const digits = toAsciiDigits(f.q).replace(/\D/g, '');
            const text = normalizeIntakeText([c.customerName, c.topic, csAgentNames(c), ...(c.messages || []).map(m => m.text)].join(' '));
            if (!(text.includes(term) || (digits.length > 2 && toAsciiDigits(c.customerPhone || '').replace(/\D/g, '').includes(digits)))) return false;
        }
        if (csChatsTab !== 'history') return true;
        const r = csRatingValue(c);
        if (f.rating === 'unrated' && r !== null) return false;
        if (/^[1-5]$/.test(f.rating) && r !== Number(f.rating)) return false;
        if (f.agent !== 'all' && !csChatAgents(c).includes(f.agent)) return false;
        if (f.closer === 'customer' && c.closedBy !== 'customer') return false;
        if (f.closer === 'agent' && (!c.closedBy || c.closedBy === 'customer')) return false;
        const day = getLocalDateString(new Date(c.closedAt || c.createdAt || 0));
        if (f.from && day < f.from) return false;
        if (f.to && day > f.to) return false;
        return true;
    }
    function csApplyFilters(chats) { return chats.filter(csChatMatches); }

    function csFilterChange() {
        const val = id => { const el = document.getElementById(id); return el ? el.value : ''; };
        csFilters = {
            q: val('csSearch').trim(), rating: val('csFRating') || 'all', agent: val('csFAgent') || 'all',
            closer: val('csFCloser') || 'all', from: val('csFFrom'), to: val('csFTo')
        };

        renderAdminChats();
    }
    function csClearFilters() {
        csFilters = { q: '', rating: 'all', agent: 'all', closer: 'all', from: '', to: '' };
        const bar = document.getElementById('csFilterBar');
        if (bar) bar.dataset.built = '';
        renderAdminChats();
    }

    function csSyncFilterBar(history, shown) {
        const bar = document.getElementById('csFilterBar');
        if (!bar) return;
        const isHist = csChatsTab === 'history';
        const cls = 'w-full bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-1.5 text-[11px] focus:outline-none focus:ring-2 focus:ring-sky-500';
        if (bar.dataset.built !== state.currentLang) {
            bar.dataset.built = state.currentLang;
            bar.innerHTML = `
            <input id="csSearch" type="search" value="${escapeHtml(csFilters.q)}" oninput="csFilterChange()" autocomplete="off"
                placeholder="${L('Search chats by customer, phone, agent or message...', 'ابحث في المحادثات بالعميل أو الهاتف أو الموظف أو الرسالة...')}" class="${cls}">
            <div id="csHistFilters" class="grid grid-cols-2 gap-2 ${isHist ? '' : 'hidden'}">
                <select id="csFRating" onchange="csFilterChange()" class="${cls}">
                    <option value="all">${L('All ratings', 'كل التقييمات')}</option>
                    ${[5, 4, 3, 2, 1].map(n => `<option value="${n}">${'★'.repeat(n)}</option>`).join('')}
                    <option value="unrated">${L('Unrated', 'بدون تقييم')}</option>
                </select>
                <select id="csFCloser" onchange="csFilterChange()" class="${cls}">
                    <option value="all">${L('Anyone', 'أي طرف')}</option>
                    <option value="customer">${L('Closed by customer', 'أنهاها العميل')}</option>
                    <option value="agent">${L('Closed by agent', 'أغلقها الموظف')}</option>
                </select>
                <select id="csFAgent" onchange="csFilterChange()" class="${cls} col-span-2"></select>
                <input id="csFFrom" type="date" value="${csFilters.from}" onchange="csFilterChange()" class="${cls}" title="${L('From', 'من')}">
                <input id="csFTo" type="date" value="${csFilters.to}" onchange="csFilterChange()" class="${cls}" title="${L('To', 'إلى')}">
            </div>
            <div id="csHistBar" class="flex items-center justify-between gap-2 ${isHist ? '' : 'hidden'}">
                <p id="csHistStats" class="text-[10px] font-bold text-slate-400 min-w-0"></p>
                <span class="flex items-center gap-1 shrink-0">
                    <button type="button" onclick="csClearFilters()" class="text-[10px] font-extrabold px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-sky-100 dark:hover:bg-slate-700 transition">${L('Clear', 'مسح')}</button>
                    <button type="button" onclick="csExportHistory()" class="text-[10px] font-extrabold px-2 py-1 rounded-lg bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400 hover:bg-emerald-200 transition"><i class="fa-solid fa-file-csv me-1"></i>${L('Export CSV', 'تصدير CSV')}</button>
                </span>
            </div>`;
            const sel = bar.querySelector('#csFRating'); if (sel) sel.value = csFilters.rating;
            const cl = bar.querySelector('#csFCloser'); if (cl) cl.value = csFilters.closer;
            bar.dataset.agents = '';
        }
        bar.classList.remove('hidden');
        const hf = bar.querySelector('#csHistFilters'), hb = bar.querySelector('#csHistBar');
        if (hf) hf.classList.toggle('hidden', !isHist);
        if (hb) hb.classList.toggle('hidden', !isHist);
        if (!isHist) return;

        // agent list = everybody who ever answered a chat in the history
        const agents = Array.from(new Set(history.flatMap(csChatAgents))).sort();
        const sig = agents.join('|');
        const agentSel = bar.querySelector('#csFAgent');
        if (agentSel && bar.dataset.agents !== sig) {
            bar.dataset.agents = sig;
            agentSel.innerHTML = `<option value="all">${L('All agents', 'كل الموظفين')}</option>` +
                agents.map(a => `<option value="${escapeHtml(a)}">${escapeHtml(csAgentLabel(a))}</option>`).join('');
            agentSel.value = agents.includes(csFilters.agent) ? csFilters.agent : 'all';
        }
        const rated = shown.map(csRatingValue).filter(r => r !== null);
        const avg = rated.length ? (rated.reduce((a, b) => a + b, 0) / rated.length).toFixed(1) : '—';
        const dur = shown.length ? csFormatDuration(shown.reduce((a, c) => a + csDurationMs(c), 0) / shown.length) : '—';
        const stats = bar.querySelector('#csHistStats');
        if (stats) stats.textContent = `${shown.length} ${L('chats', 'محادثة')} · ★ ${avg} (${rated.length}) · ${L('avg', 'متوسط')} ${dur}`;
    }

    function csCsvCell(v) {
        const t = String(v === null || v === undefined ? '' : v).replace(/"/g, '""');
        return /^[=+\-@]/.test(t) ? `"'${t}"` : `"${t}"`;   // keeps Excel from running text as a formula
    }
    function csExportHistory() {
        const rows = csApplyFilters(csVisibleChats().filter(c => c.status !== 'open'))
            .sort((a, b) => String(b.closedAt || b.createdAt || '').localeCompare(String(a.closedAt || a.createdAt || '')));
        if (!rows.length) { showToast(L('No chats to export.', 'لا توجد محادثات للتصدير.'), 'error'); return; }
        const head = ['Chat ID', 'Customer', 'Phone', 'Started', 'Closed', 'Duration (min)', 'Closed by', 'Answered by', 'Messages', 'Rating', 'Comment', 'Transcript'];
        const lines = [head.map(csCsvCell).join(',')];
        rows.forEach(c => lines.push([
            c.id, c.customerName, c.customerPhone, formatDateTime(c.createdAt), formatDateTime(c.closedAt),
            Math.round(csDurationMs(c) / 60000), c.closedBy === 'customer' ? 'Customer' : csAgentLabel(c.closedBy),
            csAgentNames(c), (c.messages || []).filter(m => m.from !== 'system').length,
            csRatingValue(c) ?? '', (c.customerRating && c.customerRating.comment) || '',
            (c.messages || []).map(m => `[${formatDateTime(m.at)}] ${m.from === 'cs' ? csAgentLabel(m.by) : m.from === 'system' ? 'System' : 'Customer'}: ${m.text}`).join('\n')
        ].map(csCsvCell).join(',')));
        const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `chat-history-${getLocalDateString()}.csv`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }

    function csSetTab(tab) {
        csChatsTab = tab === 'history' ? 'history' : 'active';
        csSelectedChatId = null;
        csWindowKey = '';
        renderAdminChats();
    }
    function csSelectChat(id) {
        csSelectedChatId = id;
        csWindowKey = '';
        renderAdminChats();
    }
    function csBackToList() {
        csSelectedChatId = null;
        csWindowKey = '';
        renderAdminChats();
    }

    function renderAdminChats() {
        const section = document.getElementById('adminChatsSection');
        if (!section) return;
        const isManager = csIsStaff();
        section.classList.toggle('hidden', !isManager);
        updateChatsBadge();
        if (!isManager) return;

        // Opening a chat (while this page is on screen) marks it as seen.
        const onChatsPage = getCurrentViewId() === 'chats' && !document.hidden;
        if (onChatsPage && csSelectedChatId) {
            const sel = csVisibleChats().find(c => c.id === csSelectedChatId);
            if (sel && sel.status === 'open') { csMarkSeen(csSelectedChatId); updateChatsBadge(); }
        }

        const mine = csVisibleChats();
        const active = mine.filter(c => c.status === 'open');
        const history = mine.filter(c => c.status !== 'open');
        const byRecent = (a, b) => String(b.lastActivity || b.createdAt || '').localeCompare(String(a.lastActivity || a.createdAt || ''));
        const shown = csApplyFilters(csChatsTab === 'history' ? history : active).sort(byRecent);
        csSyncFilterBar(history, shown);
        if (csSelectedChatId && !shown.some(c => c.id === csSelectedChatId)) { csSelectedChatId = null; csWindowKey = ''; }

        const countEl = document.getElementById('adminChatsCount');
        if (countEl) countEl.textContent = active.length;
        const roTag = document.getElementById('chatsReadOnlyTag');
        if (roTag) roTag.classList.toggle('hidden', csCanReply());
        const tabA = document.getElementById('csTabActive');
        const tabH = document.getElementById('csTabHistory');
        if (tabA) tabA.classList.toggle('active', csChatsTab === 'active');
        if (tabH) tabH.classList.toggle('active', csChatsTab === 'history');
        section.classList.toggle('cs-has-sel', !!csSelectedChatId);

        const list = document.getElementById('adminChatsList');
        if (list) {
            list.innerHTML = shown.length
                ? shown.map(csListRow).join('')
                : `<p class="text-xs text-slate-400 text-center py-10 px-4 font-bold">${(csChatsTab === 'history' ? history : active).length
                    ? L('No chats match your search or filters.', 'لا توجد محادثات تطابق البحث أو الفلاتر.')
                    : csChatsTab === 'history'
                        ? L('No chat history yet.', 'لا يوجد سجل محادثات بعد.')
                        : L('No customer chats waiting for a response.', 'لا توجد محادثات عملاء بانتظار رد.')}</p>`;
        }
        csRenderWindow(shown.find(c => c.id === csSelectedChatId) || null);
    }

    function csListRow(c) {
        const msgs = c.messages || [];
        const last = msgs[msgs.length - 1];
        const me = state.currentUser;
        const preview = last ? (last.from === 'cs' ? (last.by && me && last.by === me.username ? L('You: ', 'أنت: ') : csAgentLabel(last.by) + ': ') : '') + last.text : '';
        const unread = c.status === 'open' && csIsUnread(c);
        const names = csAgentNames(c);
        const rating = c.customerRating && typeof c.customerRating.rating === 'number' ? c.customerRating.rating : null;
        return `
    <button type="button" onclick="csSelectChat('${c.id}')" class="cs-row ${c.id === csSelectedChatId ? 'selected' : ''}">
        <span class="w-9 h-9 rounded-xl bg-sky-100 dark:bg-sky-950 text-sky-500 flex items-center justify-center shrink-0"><i class="fa-solid fa-user"></i></span>
        <span class="min-w-0 flex-1 text-start">
            <span class="flex items-center justify-between gap-2">
                <span class="text-xs ${unread ? 'font-extrabold' : 'font-bold'} truncate">${escapeHtml(c.customerName)}</span>
                <span class="text-[9px] text-slate-400 shrink-0">${escapeHtml(formatDateTime(c.lastActivity || c.createdAt))}</span>
            </span>
            <span class="flex items-center justify-between gap-2 mt-0.5">
                <span class="text-[11px] truncate ${unread ? 'text-slate-700 dark:text-slate-200 font-bold' : 'text-slate-400'}">${escapeHtml(preview)}</span>
                ${unread ? '<span class="w-2.5 h-2.5 rounded-full bg-red-500 shrink-0"></span>' : ''}
            </span>
            <span class="flex items-center gap-2 mt-1 text-[9px] font-bold">
                ${names
                    ? `<span class="text-purple-600 dark:text-purple-400 truncate"><i class="fa-solid fa-headset me-1"></i>${escapeHtml(names)}</span>`
                    : (c.status === 'open' ? `<span class="text-amber-600 dark:text-amber-400"><i class="fa-regular fa-clock me-1"></i>${L('Waiting for an agent', 'بانتظار موظف')}</span>` : '')}
                ${rating !== null ? `<span class="text-amber-500"><i class="fa-solid fa-star me-0.5"></i>${rating}</span>` : ''}
            </span>
            ${c.status !== 'open' ? `<span class="flex items-center flex-wrap gap-x-2 mt-0.5 text-[9px] font-bold text-slate-400">
                <span>${escapeHtml(csClosedByLabel(c))}</span>
                <span><i class="fa-regular fa-clock me-0.5"></i>${escapeHtml(csFormatDuration(csDurationMs(c)))}</span>
                <span><i class="fa-regular fa-message me-0.5"></i>${(c.messages || []).filter(m => m.from !== 'system').length}</span>
                ${rating === null ? `<span class="text-slate-300 dark:text-slate-600">${L('Unrated', 'بدون تقييم')}</span>` : ''}
            </span>` : ''}
        </span>
    </button>`;
    }

    function csMessagesHtml(chat) {
        return (chat.messages || []).map(m => m.from === 'system' ? `
        <p class="text-center text-[10px] font-bold text-slate-400 py-1">${L('Chat ended by the customer.', 'أنهى العميل المحادثة.')} · ${escapeHtml(formatDateTime(m.at))}</p>` : `
        <div class="flex ${m.from === 'cs' ? 'justify-end' : 'justify-start'}">
            <div class="max-w-[80%] rounded-xl px-3 py-1.5 leading-relaxed text-xs ${m.from === 'cs' ? 'bg-sky-500 text-white' : 'bg-white dark:bg-slate-800 border border-slate-100 dark:border-slate-700'}">
                ${m.from === 'cs' ? `<span class="block text-[9px] font-extrabold opacity-80 mb-0.5">${escapeHtml(csAgentLabel(m.by))}</span>` : ''}${escapeHtml(m.text)}
                <span class="block text-[9px] opacity-70 mt-0.5">${escapeHtml(formatDateTime(m.at))}</span>
            </div>
        </div>`).join('');
    }

    // The separate window for the currently opened chat. The frame (header + reply box) is only
    // rebuilt when the chat/state changes, so a reply being typed survives the live refresh.
    function csRenderWindow(chat) {
        const pane = document.getElementById('csChatWindow');
        if (!pane) return;
        if (!chat) {
            csWindowKey = '';
            pane.innerHTML = `<div class="flex-1 flex flex-col items-center justify-center gap-2 text-slate-400 p-6 text-center">
                <i class="fa-regular fa-comments text-3xl"></i>
                <p class="text-xs font-bold">${L('Select a chat to open it', 'اختر محادثة لفتحها')}</p></div>`;
            return;
        }
        const me = state.currentUser;
        const writable = csCanReply() && chat.status === 'open';
        const key = [chat.id, chat.status, writable].join('|');
        let fresh = false;
        if (key !== csWindowKey) {
            fresh = true;
            csWindowKey = key;
            const open = chat.status === 'open';
            const footer = writable
                ? `<form onsubmit="csReplySubmit(event, '${chat.id}')" class="shrink-0 flex gap-2 p-3 border-t border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900">
                    <input type="text" id="csReplyInput" data-chat-id="${chat.id}" required maxlength="500" autocomplete="off" placeholder="${L('Type your reply...', 'اكتب ردك...')}" class="flex-1 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500">
                    <button type="submit" class="w-9 h-9 rounded-xl bg-sky-500 hover:bg-sky-600 text-white flex items-center justify-center transition shrink-0"><i class="fa-solid fa-paper-plane"></i></button>
                </form>`
                : `<div class="shrink-0 p-3 border-t border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900 text-center text-[11px] font-bold text-slate-400">
                    <i class="fa-solid fa-eye me-1"></i>${!open
                        ? L('This chat is closed.', 'هذه المحادثة مغلقة.')
                        : L('View only — admins cannot reply to customers.', 'عرض فقط — لا يمكن للمسؤول الرد على العملاء.')}</div>`;
            pane.innerHTML = `
            <div class="shrink-0 flex items-center justify-between gap-3 p-3 border-b border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900">
                <div class="flex items-center gap-2.5 min-w-0">
                    <button type="button" onclick="csBackToList()" class="md:hidden w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-500 flex items-center justify-center shrink-0" aria-label="Back"><i class="fa-solid fa-arrow-left rtl:rotate-180"></i></button>
                    <span class="w-9 h-9 rounded-xl bg-sky-100 dark:bg-sky-950 text-sky-500 flex items-center justify-center shrink-0"><i class="fa-solid fa-user"></i></span>
                    <div class="min-w-0">
                        <p class="text-xs font-extrabold truncate">${escapeHtml(chat.customerName)}${chat.customerPhone ? ` <span class="text-slate-400 font-mono font-normal" dir="ltr">${escapeHtml(chat.customerPhone)}</span>` : ''}</p>
                        <p class="text-[10px] text-slate-400 truncate">${escapeHtml(formatDateTime(chat.createdAt))}${chat.closedAt ? ' → ' + escapeHtml(formatDateTime(chat.closedAt)) : ''}</p>
                    </div>
                </div>
                <div class="flex items-center gap-2 text-[10px] font-extrabold uppercase shrink-0">
                    <span id="csAgentBadge" class="hidden"></span>
                    <span class="px-2.5 py-1 rounded-full ${open ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400' : 'bg-slate-200 text-slate-500 dark:bg-slate-800 dark:text-slate-400'}">${open ? L('Open', 'مفتوحة') : L('Closed', 'مغلقة')}</span>
                    ${writable ? `<button type="button" onclick="closeCsChat('${chat.id}')" class="px-2.5 py-1 rounded-full bg-slate-200 text-slate-500 hover:bg-emerald-200 hover:text-emerald-700 dark:bg-slate-800 dark:hover:bg-emerald-950 dark:hover:text-emerald-400 transition" title="${L('Close chat', 'إغلاق المحادثة')}"><i class="fa-solid fa-check"></i></button>` : ''}
                </div>
            </div>
            <div id="csInfoBar" class="hidden shrink-0 px-3 py-2 border-b border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 text-[10px] font-bold text-slate-500 dark:text-slate-400"></div>
            <div id="csMsgs" class="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-4 space-y-1.5"></div>
            ${footer}`;
        }
        // Who answered this chat: refreshed on every render without rebuilding the frame (so a reply being typed is kept).
        const badge = pane.querySelector('#csAgentBadge');
        if (badge) {
            const names = csAgentNames(chat);
            badge.className = names
                ? 'hidden sm:inline-block max-w-[12rem] truncate px-2.5 py-1 rounded-full bg-purple-100 text-purple-700 dark:bg-purple-950 dark:text-purple-400'
                : 'hidden sm:inline-block px-2.5 py-1 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400';
            badge.innerHTML = names
                ? `<i class="fa-solid fa-headset me-1"></i>${escapeHtml(names)}`
                : `<i class="fa-regular fa-clock me-1"></i>${L('Not answered yet', 'لم يتم الرد بعد')}`;
        }
        // Closed chats: summary line (who closed, how long, rating + comment). Refreshed every render, since the rating can arrive later.
        const info = pane.querySelector('#csInfoBar');
        if (info) {
            if (chat.status === 'open') { info.classList.add('hidden'); info.innerHTML = ''; }
            else {
                const r = csRatingValue(chat);
                const cm = chat.customerRating && chat.customerRating.comment;
                info.classList.remove('hidden');
                info.innerHTML = `<span class="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                    <span>${escapeHtml(csClosedByLabel(chat))}</span>
                    <span><i class="fa-regular fa-clock me-1"></i>${escapeHtml(csFormatDuration(csDurationMs(chat)))}</span>
                    <span><i class="fa-regular fa-message me-1"></i>${(chat.messages || []).filter(m => m.from !== 'system').length}</span>
                    <span class="${r !== null ? 'text-amber-500' : ''}">${r !== null ? '★'.repeat(r) + '☆'.repeat(5 - r) : L('Not rated', 'لم يتم التقييم')}</span>
                </span>${cm ? `<span class="block mt-1 font-normal text-slate-600 dark:text-slate-300">“${escapeHtml(cm)}”</span>` : ''}`;
            }
        }
        const box = pane.querySelector('#csMsgs');
        if (!box) return;
        const sig = (chat.messages || []).length + ':' + chat.lastActivity + ':' + (chat.customerRating ? chat.customerRating.rating : '');
        if (fresh || box.dataset.sig !== sig) {
            const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
            box.innerHTML = csMessagesHtml(chat);
            box.dataset.sig = sig;
            if (fresh || nearBottom) box.scrollTop = box.scrollHeight;
        }
        if (fresh && writable) {
            const inp = pane.querySelector('#csReplyInput');
            if (inp && window.matchMedia('(min-width: 768px)').matches) inp.focus();
        }
    }

    function csReplySubmit(e, chatId) {
        e.preventDefault();
        const input = e.target.querySelector('input');
        const text = input ? input.value.trim() : '';
        if (!text) return;
        if (input) input.value = '';
        appendChatMessage(chatId, 'cs', text);
    }

    function closeCsChat(chatId) {
        // Any Customer Services agent or admin can close a chat.
        if (!csCanReply()) return;
        const chats = loadCsChats();
        const chat = chats.find(c => c.id === chatId);
        if (!chat || chat.status !== 'open') return;
        chat.status = 'closed';
        chat.closedAt = new Date().toISOString();
        chat.closedBy = state.currentUser.username;
        saveCsChats(chats);
        showToast(L('Chat closed.', 'تم إغلاق المحادثة.'), 'success');
        renderAdminChats();
    }

    window.csFilterChange = csFilterChange;
    window.csClearFilters = csClearFilters;
    window.csExportHistory = csExportHistory;
    window.botEndChat = botEndChat;
    window.csPickStar = csPickStar;
    window.csSetTab = csSetTab;
    window.csSelectChat = csSelectChat;
    window.csBackToList = csBackToList;
    window.csReplySubmit = csReplySubmit;
    window.closeCsChat = closeCsChat;

    // ================= INSURANCE PAGE LOGIC =================
    function populateInsuranceLocations() {
        const select = document.getElementById('insuranceLocation');
        if (!select) return;
        const currentVal = select.value;
        select.innerHTML = '';
        const locs = (state.serviceAreas && state.serviceAreas.length > 0)
            ? state.serviceAreas
            : ['Cairo (El Nozha)', 'Cairo (Maadi)', 'Cairo (Nasr City)', 'Giza (Dokki)', 'Giza (6th of October)', 'Alexandria'];
        locs.forEach(loc => {
            const opt = document.createElement('option');
            opt.value = loc;
            opt.textContent = loc;
            select.appendChild(opt);
        });
        if (currentVal && locs.includes(currentVal)) {
            select.value = currentVal;
        }
    }

    function toggleGatewayDetails(method) {
        const instaDetails = document.getElementById('instapayDetails');
        const vodaDetails = document.getElementById('vodafoneDetails');
        const labelInsta = document.getElementById('labelInstapay');
        const labelVoda = document.getElementById('labelVodafone');

        const ACTIVE = ['border-2', 'border-sky-500', 'bg-sky-50/50', 'dark:bg-sky-950/40'];
        const INACTIVE = ['border', 'border-slate-200', 'dark:border-slate-700'];

        if (instaDetails && vodaDetails) {
            if (method === 'instapay') {
                instaDetails.classList.remove('hidden');
                vodaDetails.classList.add('hidden');
                if (labelInsta) { labelInsta.classList.remove(...INACTIVE); labelInsta.classList.add(...ACTIVE); }
                if (labelVoda) { labelVoda.classList.remove(...ACTIVE); labelVoda.classList.add(...INACTIVE); }
            } else {
                instaDetails.classList.add('hidden');
                vodaDetails.classList.remove('hidden');
                if (labelVoda) { labelVoda.classList.remove(...INACTIVE); labelVoda.classList.add(...ACTIVE); }
                if (labelInsta) { labelInsta.classList.remove(...ACTIVE); labelInsta.classList.add(...INACTIVE); }
            }
        }
    }

    function submitInsurancePayment(e) {
        if (e && e.preventDefault) e.preventDefault();
        if (!state.currentUser) {
            showToast(state.currentLang === 'ar' ? 'يرجى تسجيل الدخول أولاً!' : 'Please login to process insurance payment!', 'error');
            openAuthModal('login');
            return;
        }

        const location = document.getElementById('insuranceLocation')?.value.trim() || '';
        const unitRef = document.getElementById('insuranceUnitRef')?.value.trim() || '';
        const txRef = document.getElementById('insuranceTxRef')?.value.trim() || '';

        const serialErr = document.getElementById('insuranceUnitRefError');
        const serialErrText = document.getElementById('insuranceUnitRefErrorText');
        if (!unitRef) {
            if (serialErr && serialErrText) {
                serialErrText.textContent = state.currentLang === 'ar' ? 'يرجى إدخال رقم الوحدة / السيريال' : 'Please enter unit reference or serial number';
                serialErr.classList.remove('hidden');
            }
            document.getElementById('insuranceUnitRef')?.focus();
            return;
        }

        const selectedGwElem = document.querySelector('input[name="insuranceGateway"]:checked');
        const selectedGw = selectedGwElem ? selectedGwElem.value : 'InstaPay';
        if (!txRef) {
            const insErr = document.getElementById('insuranceTxRefError');
            const insErrText = document.getElementById('insuranceTxRefErrorText');
            if (insErr && insErrText) {
                insErrText.textContent = state.currentLang === 'ar' ? 'يرجى إدخال رقم مرجع المعاملة' : 'Please enter transaction reference number';
                insErr.classList.remove('hidden');
            }
            document.getElementById('insuranceTxRef')?.focus();
            return;
        }

        const monthEl = document.getElementById('insuranceMonth');
        const monthBox = document.getElementById('insuranceMonthBox');
        const alreadyPending = getPendingInsuranceOrders().some(o => String(o.username || '').toLowerCase() === state.currentUser.username.toLowerCase());
        if (monthEl && monthBox && !monthBox.classList.contains('hidden') && !monthEl.value) {
            showToast(alreadyPending
                ? L('Your payment is already waiting for admin approval.', 'دفعتك بانتظار موافقة المسؤول بالفعل.')
                : L('All months are already paid.', 'كل الأشهر مدفوعة بالفعل.'), 'info');
            return;
        }
        const month = monthEl ? monthEl.value : '';
        const duplicate = getPendingInsuranceOrders().some(o =>
            String(o.username || '').toLowerCase() === state.currentUser.username.toLowerCase() &&
            ((month && o.insuranceMonth === month) || o.transactionRef === txRef));
        if (duplicate) {
            showToast(L('This payment was already sent and is waiting for admin approval.', 'تم إرسال هذه الدفعة بالفعل وهي بانتظار موافقة المسؤول.'), 'info');
            return;
        }

        // The payment is only a request until an admin approves it (see approveInsurance).
        const newOrder = {
            id: createDateBasedId('INS'),
            orderRef: 'INS-' + Math.floor(100000 + Math.random() * 900000),
            user: state.currentUser.name || state.currentUser.username,
            username: state.currentUser.username,
            itemTitle: `Protection Insurance (${unitRef})`,
            amount: 100,
            gateway: selectedGw,
            transactionRef: txRef,
            status: 'Pending',
            date: getLocalDateString(),
            createdAt: new Date().toISOString(),
            type: 'Insurance',
            location: location,
            insuranceMonth: month,
            insuranceUnitRef: unitRef,
            insurancePaid: 'Waiting for admin approval'
        };

        state.allOrders.unshift(newOrder);
        saveState();

        if (document.getElementById('insuranceUnitRef')) document.getElementById('insuranceUnitRef').value = '';
        if (document.getElementById('insuranceTxRef')) document.getElementById('insuranceTxRef').value = '';

        showToast(L('Payment sent. It will be added to your insurance once the admin approves it.', 'تم إرسال الدفعة. ستُضاف إلى تأمينك بعد موافقة المسؤول.'), 'success', 6000);
        closeInsuranceModal();
        navigateTo('customer-dashboard');
    }

    function openInsuranceModal() {
        const modal = document.getElementById('insuranceModal');
        if (!modal) return;
        const sel = document.getElementById('insuranceLocation');
        if (sel) sel.innerHTML = getLocationOptionsHtml();
        try { populateInsuranceMonths(); } catch (e) { console.warn('[Insurance] month list failed', e); }
        modal.classList.remove('hidden');
        document.body.style.overflow = 'hidden';
        modal.onclick = function (e) { if (e.target === modal) closeInsuranceModal(); };
    }

    function closeInsuranceModal() {
        const modal = document.getElementById('insuranceModal');
        if (!modal) return;
        modal.classList.add('hidden');
        document.body.style.overflow = '';
    }


// ================= MOBILE LEFT SLIDE-IN MENU =================
function refreshQuickNav(view) {
    const dock = document.getElementById('quickNav');
    if (!dock) return;
    dock.hidden = !!state.currentUser && state.currentUser.role !== 'customer';
    dock.querySelectorAll('button').forEach(button => {
        button.querySelector('span').textContent = L(button.dataset.en, button.dataset.ar);
        if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
    });
}
function openMobileMenu() {
    document.body.classList.add('mobile-menu-open');
    document.querySelector('.mobile-drawer-head button')?.focus();
    const h = document.getElementById('siteHeader'); if (h) h.classList.add('menu-open');
    const b = document.getElementById('mobileMenuBtn'); if (b) b.setAttribute('aria-expanded', 'true');
}
function closeMobileMenu() {
    if (!document.body.classList.contains('mobile-menu-open')) return;
    document.body.classList.remove('mobile-menu-open');
    document.getElementById('mobileMenuBtn')?.focus({ preventScroll: true });
    const h = document.getElementById('siteHeader'); if (h) h.classList.remove('menu-open');
    const b = document.getElementById('mobileMenuBtn'); if (b) b.setAttribute('aria-expanded', 'false');
}
function toggleMobileMenu() {
    document.body.classList.contains('mobile-menu-open') ? closeMobileMenu() : openMobileMenu();
}
document.addEventListener('click', e => {
    if (e.target.closest && e.target.closest('#mainNav a.nav-link')) closeMobileMenu();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMobileMenu(); });
window.addEventListener('resize', () => { if (window.innerWidth >= 1024) closeMobileMenu(); });


// Load the shared gallery from the cloud as soon as the page is ready
window.addEventListener('DOMContentLoaded', () => { syncHomeGalleryFromCloud(true); });


// ================= LIVE VISUALS: falling snowflakes, mouse parallax, scroll progress =================
(function () {
    function init() {
        const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
        const bg = document.getElementById('ambientBg');
        if (bg && !calm && !bg.querySelector('.amb-flake')) {
            const n = window.innerWidth < 640 ? 8 : 16;
            for (let i = 0; i < n; i++) {
                const f = document.createElement('i');
                f.className = 'fa-solid fa-snowflake amb-flake';
                f.style.cssText = `--x:${(Math.random() * 100).toFixed(1)}%;--s:${(10 + Math.random() * 16).toFixed(0)}px;--t:${(14 + Math.random() * 16).toFixed(1)}s;--d:${(-Math.random() * 24).toFixed(1)}s;--dx:${(Math.random() * 80 - 40).toFixed(0)}px`;
                bg.appendChild(f);
            }
            let raf = 0;
            window.addEventListener('mousemove', e => {
                if (raf) return;
                raf = requestAnimationFrame(() => {
                    raf = 0;
                    bg.style.setProperty('--mx', (e.clientX / window.innerWidth - 0.5).toFixed(3));
                    bg.style.setProperty('--my', (e.clientY / window.innerHeight - 0.5).toFixed(3));
                });
            }, { passive: true });
        }
        if (!document.getElementById('scrollProgress')) {
            const bar = document.createElement('div');
            bar.id = 'scrollProgress';
            document.body.appendChild(bar);
            const upd = () => {
                const h = document.documentElement;
                const max = h.scrollHeight - h.clientHeight;
                bar.style.transform = `scaleX(${max > 0 ? Math.min(1, h.scrollTop / max) : 0})`;
            };
            window.addEventListener('scroll', upd, { passive: true });
            window.addEventListener('resize', upd);
            upd();
        }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();


// ================= LIVE VISUALS 2: list stagger on scroll-in, click ripple, header depth =================
(function () {
    const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    function init() {
        if (calm) return;
        // lists animate once each time they scroll into view (never on re-render, so typing in search never flickers)
        const GRIDS = ['techServicesGrid', 'techHomeTaskGrid', 'adminHeroStats', 'adminAnalyticsGrid', 'techHomeStatsGrid', 'techStatsGrid', 'contactCards', 'manageTeamGrid', 'whoStats'];
        if ('IntersectionObserver' in window) {
            const io = new IntersectionObserver(entries => {
                entries.forEach(en => {
                    const g = en.target;
                    if (!en.isIntersecting) { g._seen = false; return; }
                    if (g._seen || !g.children.length) return;
                    g._seen = true;
                    [...g.children].slice(0, 14).forEach((c, i) => c.style.setProperty('--i', i));
                    g.classList.remove('stagger'); void g.offsetWidth; g.classList.add('stagger');
                    setTimeout(() => g.classList.remove('stagger'), 1400);
                });
            }, { threshold: 0.05 });
            GRIDS.forEach(id => { const el = document.getElementById(id); if (el) io.observe(el); });
        }
        // click ripple (separate element, so buttons and images are never touched)
        document.addEventListener('pointerdown', e => {
            if (!e.target.closest || !e.target.closest('button, .nav-link')) return;
            const r = document.createElement('span');
            r.className = 'click-ripple';
            r.style.left = e.clientX + 'px'; r.style.top = e.clientY + 'px';
            document.body.appendChild(r);
            setTimeout(() => r.remove(), 600);
        }, { passive: true });
    }
    // header shadow after scrolling
    function headerDepth() {
        const h = document.getElementById('siteHeader');
        if (!h) return;
        const upd = () => h.classList.toggle('scrolled', window.scrollY > 8);
        window.addEventListener('scroll', upd, { passive: true });
        upd();
    }
    function boot() { init(); headerDepth(); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();


// ================= VIDEOS: no download / no right-click save =================
document.addEventListener('contextmenu', e => { if (e.target && e.target.closest && e.target.closest('video')) e.preventDefault(); });
(function () {
    function lock(root) {
        (root || document).querySelectorAll('video:not([data-nodl])').forEach(v => {
            v.setAttribute('controlsList', 'nodownload noremoteplayback');
            v.setAttribute('disablePictureInPicture', '');
            v.setAttribute('data-nodl', '1');
        });
    }
    // covers videos added later (new cards, re-renders)
    new MutationObserver(() => lock()).observe(document.documentElement, { childList: true, subtree: true });
    lock();
})();

// Money / number fields: type the value directly. The mouse wheel must never roll the number up or down.
document.addEventListener('wheel', e => {
    const el = document.activeElement;
    if (el && el.tagName === 'INPUT' && el.type === 'number') el.blur();
}, { passive: true });
document.addEventListener('keydown', e => {
    const el = e.target;
    if (el && el.tagName === 'INPUT' && el.type === 'number' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) e.preventDefault();
});
