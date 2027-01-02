// ============================================================================
// THALAM // DATABASE INDEXEDDB, COSTANTI ANATOMICHE, TEMI & HELPER BACKUP
// ============================================================================

import {
    isNativeCapacitor,
    readNativeVaultSnapshot,
    writeNativeVaultSnapshot
} from './native-storage.js';

export const DEFAULT_LOBE_CONFIG = {
    CORTEX_FRONTAL: { key: 'CORTEX_FRONTAL', name: 'Lobo Frontale', subtitle: 'Area Principale 1', hex: '#38bdf8', rgb: [56, 189, 248], rgbStr: '56,189,248' },
    CORTEX_TEMPORAL: { key: 'CORTEX_TEMPORAL', name: 'Lobo Temporale', subtitle: 'Appunti & Idee', hex: '#c084fc', rgb: [192, 132, 252], rgbStr: '192,132,252' },
    CORTEX_PARIETAL: { key: 'CORTEX_PARIETAL', name: 'Lobo Parietale', subtitle: 'Schemi & Analisi', hex: '#2dd4bf', rgb: [45, 212, 191], rgbStr: '45,212,191' },
    CORTEX_OCCIPITAL: { key: 'CORTEX_OCCIPITAL', name: 'Lobo Occipitale', subtitle: 'Mappe & Disegni', hex: '#fbbf24', rgb: [251, 191, 36], rgbStr: '251,191,36' },
    CEREBELLUM_FOLIA: { key: 'CEREBELLUM_FOLIA', name: 'Cervelletto', subtitle: 'Esercizi & Ripasso', hex: '#d946ef', rgb: [217, 70, 239], rgbStr: '217,70,239' },
    SPINAL_LONGTERM: { key: 'SPINAL_LONGTERM', name: 'Midollo Spinale', subtitle: 'Archivio Storico', hex: '#fb7185', rgb: [251, 113, 133], rgbStr: '251,113,133' }
};

export const LOBE_CONFIG = JSON.parse(JSON.stringify(DEFAULT_LOBE_CONFIG));

export const LOBE_ORDER = [
    'CORTEX_FRONTAL',
    'CORTEX_PARIETAL',
    'CORTEX_TEMPORAL',
    'CORTEX_OCCIPITAL',
    'CEREBELLUM_FOLIA',
    'SPINAL_LONGTERM'
];

export const THEMES = {
    aether: { primary: '#7dd3fc', secondary: '#c084fc', rgb1: [125, 211, 252], rgb2: [192, 132, 252] },
    solaris: { primary: '#fbbf24', secondary: '#fb923c', rgb1: [251, 191, 36], rgb2: [251, 146, 60] },
    abyss: { primary: '#2dd4bf', secondary: '#6ee7b7', rgb1: [45, 212, 191], rgb2: [110, 231, 183] },
    singularity: { primary: '#fb7185', secondary: '#f43f5e', rgb1: [251, 113, 133], rgb2: [244, 63, 94] }
};

export const PAPER_THEMES = {
    obsidian: {
        key: 'obsidian',
        name: 'Ossidiana',
        bg: '#030408',
        swatch: '#030408',
        isLight: false,
        dotColor: null,
        lineColor: null
    },
    paper: {
        key: 'paper',
        name: 'Carta Bianca',
        bg: '#ffffff',
        swatch: '#ffffff',
        isLight: true,
        dotColor: 'rgba(15, 23, 42, 0.22)',
        lineColor: 'rgba(15, 23, 42, 0.09)'
    },
    ivory: {
        key: 'ivory',
        name: 'Avorio',
        bg: '#f8f3e8',
        swatch: '#f8f3e8',
        isLight: true,
        dotColor: 'rgba(120, 98, 70, 0.24)',
        lineColor: 'rgba(120, 98, 70, 0.11)'
    },
    slate: {
        key: 'slate',
        name: 'Ardesia',
        bg: '#182234',
        swatch: '#182234',
        isLight: false,
        dotColor: 'rgba(226, 232, 240, 0.22)',
        lineColor: 'rgba(226, 232, 240, 0.10)'
    }
};

export const PAPER_THEME_ORDER = ['obsidian', 'paper', 'ivory', 'slate'];

export const DEFAULT_PALETTE = [
    '#7dd3fc',
    '#c084fc',
    '#2dd4bf',
    '#fbbf24',
    '#fb7185'
];

export const EXTENDED_INK_COLORS = [
    '#7dd3fc',
    '#38bdf8',
    '#818cf8',
    '#c084fc',
    '#2dd4bf',
    '#4ade80',
    '#fbbf24',
    '#fb923c',
    '#fb7185',
    '#f8fafc',
    '#94a3b8'
];

export const TEXT_FONTS = [
    { key: 'Plus Jakarta Sans', label: 'Jakarta', tag: 'Sans pulito', stack: '"Plus Jakarta Sans", "Inter", -apple-system, sans-serif' },
    { key: 'Inter', label: 'Inter', tag: 'Sans UI', stack: '"Inter", -apple-system, BlinkMacSystemFont, sans-serif' },
    { key: 'JetBrains Mono', label: 'Mono', tag: 'Tecnico', stack: '"JetBrains Mono", monospace' },
    { key: 'Space Grotesk', label: 'Grotesk', tag: 'Geometrico', stack: '"Space Grotesk", "Inter", sans-serif' },
    { key: 'Lora', label: 'Lora', tag: 'Serif', stack: '"Lora", Georgia, serif' },
    { key: 'Merriweather', label: 'Merriweather', tag: 'Serif editoriale', stack: '"Merriweather", Georgia, serif' },
    { key: 'Caveat', label: 'Caveat', tag: 'Appunti', stack: '"Caveat", cursive' },
    { key: 'Kalam', label: 'Kalam', tag: 'Handwriting', stack: '"Kalam", "Caveat", cursive' }
];

export function getTextFontStack(fontFamily) {
    const found = TEXT_FONTS.find((f) => f.key === fontFamily);
    return found ? found.stack : TEXT_FONTS[0].stack;
}

export function getCanvasFontSpec(fontFamily, fontSize = 16, scale = 1) {
    const key = TEXT_FONTS.some((f) => f.key === fontFamily) ? fontFamily : 'Plus Jakarta Sans';
    const px = fontSize * scale;
    let weight = fontSize >= 20 ? 600 : 400;
    if (key === 'Caveat' || key === 'Kalam') weight = fontSize >= 20 ? 700 : 400;
    const stack = getTextFontStack(key);
    return `${weight} ${px}px ${stack}`;
}

export const BACKUP_REMINDER_DAYS = 7;
export const BACKUP_REMINDER_MS = BACKUP_REMINDER_DAYS * 24 * 60 * 60 * 1000;

export function getLobeStyle(regionOrLobe) {
    if (regionOrLobe === 'CORTEX_FRONTAL' || regionOrLobe === 'MOTOR_CORTEX_M1') return LOBE_CONFIG.CORTEX_FRONTAL;
    if (regionOrLobe === 'CORTEX_TEMPORAL') return LOBE_CONFIG.CORTEX_TEMPORAL;
    if (regionOrLobe === 'CORTEX_PARIETAL') return LOBE_CONFIG.CORTEX_PARIETAL;
    if (regionOrLobe === 'CORTEX_OCCIPITAL') return LOBE_CONFIG.CORTEX_OCCIPITAL;
    if (regionOrLobe === 'CEREBELLUM_FOLIA') return LOBE_CONFIG.CEREBELLUM_FOLIA;
    if (
        regionOrLobe === 'SPINAL_LONGTERM' ||
        (regionOrLobe && (
            regionOrLobe.startsWith('SPINAL_') ||
            regionOrLobe.includes('GANGLION') ||
            regionOrLobe.includes('CAUDA') ||
            regionOrLobe.includes('CONUS') ||
            regionOrLobe.includes('RECEPTOR')
        ))
    ) {
        return LOBE_CONFIG.SPINAL_LONGTERM;
    }
    return null;
}

export function escapeHTML(str) {
    return String(str).replace(/[&<>'"]/g, (tag) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        "'": '&#39;',
        '"': '&quot;'
    }[tag]));
}

export function hasMeaningfulVaultContent(neurons) {
    return (neurons || []).some((n) =>
        n.id !== 'mem_welcome' ||
        (Array.isArray(n.strokes) && n.strokes.length > 0) ||
        (Array.isArray(n.images) && n.images.length > 0) ||
        (Array.isArray(n.cards) && n.cards.length > 1)
    );
}

export function getDaysSinceLastBackup(lastBackupTimestamp) {
    if (!lastBackupTimestamp) return null;
    return Math.floor((Date.now() - lastBackupTimestamp) / (24 * 60 * 60 * 1000));
}

export function isBackupOverdue(neurons, lastBackupTimestamp, dismissedThisSession) {
    if (dismissedThisSession) return false;
    if (!hasMeaningfulVaultContent(neurons)) return false;
    if (!lastBackupTimestamp) return true;
    return (Date.now() - lastBackupTimestamp) >= BACKUP_REMINDER_MS;
}

export function formatLastBackupLabel(lastBackupTimestamp) {
    if (!lastBackupTimestamp) return 'Ultimo backup: mai effettuato';
    const days = getDaysSinceLastBackup(lastBackupTimestamp);
    const dateStr = new Date(lastBackupTimestamp).toLocaleDateString('it-IT', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
    });
    if (days === 0) return `Ultimo backup: oggi (${dateStr})`;
    if (days === 1) return `Ultimo backup: ieri (${dateStr})`;
    return `Ultimo backup: ${days} giorni fa (${dateStr})`;
}

export function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function createEmptySubareasMap() {
    const map = {};
    LOBE_ORDER.forEach((k) => { map[k] = []; });
    return map;
}

export function normalizeSubareasMap(raw) {
    const map = createEmptySubareasMap();
    if (!raw || typeof raw !== 'object') return map;

    LOBE_ORDER.forEach((lobeKey) => {
        const list = Array.isArray(raw[lobeKey]) ? raw[lobeKey] : [];
        const seenIds = new Set();
        const cleaned = [];
        for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const id = String(item.id || '').trim();
            const name = String(item.name || '').trim();
            if (!id || !name || seenIds.has(id)) continue;
            seenIds.add(id);
            cleaned.push({ id, name: name.slice(0, 48) });
        }
        map[lobeKey] = cleaned;
    });
    return map;
}

export function mergeSubareasMaps(existingMap, incomingMap) {
    const base = normalizeSubareasMap(existingMap);
    const inc = normalizeSubareasMap(incomingMap);

    LOBE_ORDER.forEach((lobeKey) => {
        const list = [...base[lobeKey]];
        const idSet = new Set(list.map((s) => s.id));
        const nameSet = new Set(list.map((s) => s.name.toLowerCase()));
        for (const item of inc[lobeKey]) {
            if (idSet.has(item.id)) continue;
            if (nameSet.has(item.name.toLowerCase())) continue;
            list.push({ id: item.id, name: item.name });
            idSet.add(item.id);
            nameSet.add(item.name.toLowerCase());
        }
        base[lobeKey] = list;
    });
    return base;
}

function getNeuronTimestampMs(n) {
    const raw = n && (n.updatedAt || n.timestamp);
    if (!raw) return 0;
    const t = Date.parse(raw);
    return Number.isFinite(t) ? t : 0;
}

function getNeuronContentFingerprint(n) {
    return JSON.stringify({
        title: n.title || '',
        lobe: n.lobe || 'CORTEX_FRONTAL',
        subareaId: n.subareaId || null,
        linked_neurons: n.linked_neurons || [],
        strokes: n.strokes || [],
        cards: n.cards || [],
        images: n.images || []
    });
}

/**
 * Unisce le lavagne di un backup JSON con quelle locali senza mai eliminare dati esistenti:
 * - aggiunge le lavagne mancanti
 * - aggiorna quelle esistenti solo se la versione del backup è più recente
 * - crea una copia "(Backup)" se locale è più recente o in conflitto con contenuto diverso
 */
export function mergeBackupNeurons(existingNeurons, backupNeurons) {
    const localMap = new Map();
    for (const loc of (existingNeurons || [])) {
        if (loc && loc.id) localMap.set(loc.id, loc);
    }

    const toWrite = [];
    let added = 0;
    let updated = 0;
    let conflicts = 0;
    let unchanged = 0;

    const nowTag = Date.now().toString(36);
    const list = Array.isArray(backupNeurons) ? backupNeurons : [];

    list.forEach((raw, idx) => {
        if (!raw || !raw.id || !raw.title) return;
        const existing = localMap.get(raw.id);
        if (!existing) {
            toWrite.push(raw);
            localMap.set(raw.id, raw);
            added++;
            return;
        }

        if (getNeuronContentFingerprint(existing) === getNeuronContentFingerprint(raw)) {
            unchanged++;
            return;
        }

        const backupMs = getNeuronTimestampMs(raw);
        const localMs = getNeuronTimestampMs(existing);

        if (backupMs > localMs) {
            toWrite.push(raw);
            localMap.set(raw.id, raw);
            updated++;
        } else {
            const copyId = `${raw.id}_bak_${nowTag}_${idx}`;
            const baseTitle = String(raw.title).replace(/\s*\(Backup\)$/i, '');
            const conflictCopy = {
                ...raw,
                id: copyId,
                node_code: null,
                title: `${baseTitle} (Backup)`
            };
            toWrite.push(conflictCopy);
            localMap.set(copyId, conflictCopy);
            conflicts++;
        }
    });

    return { toWrite, added, updated, conflicts, unchanged };
}

// Database offline illimitato (schema ThalamVaultDB_v1 invariato e 100% retrocompatibile)
// Su Android APK (Capacitor) mantiene un mirror atomico in Directory.Data/thalam-vault.json
// con migrazione automatica da IndexedDB al primo avvio e ripristino automatico se la cache WebView viene pulita.
export const ThalamDB = {
    db: null,
    _mirrorTimer: null,
    _lifecycleBound: false,
    _reconciling: false,

    async init() {
        await new Promise((resolve, reject) => {
            const req = indexedDB.open('ThalamVaultDB_v1', 1);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains('neurons')) {
                    db.createObjectStore('neurons', { keyPath: 'id' });
                }
                if (!db.objectStoreNames.contains('meta')) {
                    db.createObjectStore('meta', { keyPath: 'key' });
                }
            };
            req.onsuccess = () => {
                this.db = req.result;
                resolve();
            };
            req.onerror = () => reject(req.error);
        });

        if (isNativeCapacitor()) {
            this._bindNativeLifecycleFlush();
            await this._reconcileNativeMirrorOnStartup();
        }
    },

    _bindNativeLifecycleFlush() {
        if (this._lifecycleBound || typeof window === 'undefined') return;
        this._lifecycleBound = true;
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                this.flushNativeMirrorNow();
            }
        });
        window.addEventListener('pagehide', () => {
            this.flushNativeMirrorNow();
        });
    },

    async _putNeuronRaw(neuron) {
        return new Promise((resolve, reject) => {
            const tx = this.db.transaction('neurons', 'readwrite');
            tx.objectStore('neurons').put(neuron);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    },

    async _clearNeuronsRaw() {
        return new Promise((resolve, reject) => {
            const tx = this.db.transaction('neurons', 'readwrite');
            tx.objectStore('neurons').clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    },

    async _setMetaRaw(key, value) {
        return new Promise((resolve, reject) => {
            const tx = this.db.transaction('meta', 'readwrite');
            tx.objectStore('meta').put({ key, value });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    },

    async _reconcileNativeMirrorOnStartup() {
        this._reconciling = true;
        try {
            const [idbNeurons, idbMeta, nativeSnap] = await Promise.all([
                this.getAllNeurons(),
                this.getAllMeta(),
                readNativeVaultSnapshot()
            ]);

            if (!nativeSnap) {
                // Primo avvio dopo aggiornamento: migra i dati esistenti di IndexedDB in Directory.Data
                await writeNativeVaultSnapshot({ neurons: idbNeurons, meta: idbMeta });
                return;
            }

            const nativeNeurons = Array.isArray(nativeSnap.neurons) ? nativeSnap.neurons : [];
            const nativeMeta = nativeSnap.meta && typeof nativeSnap.meta === 'object' ? nativeSnap.meta : {};

            const idbEmptyOrDefault = idbNeurons.length === 0 || !hasMeaningfulVaultContent(idbNeurons);
            const nativeHasData = nativeNeurons.length > 0 && (hasMeaningfulVaultContent(nativeNeurons) || idbNeurons.length === 0);

            if (idbEmptyOrDefault && nativeHasData) {
                // Ripristino automatico da Directory.Data (es. pulizia cache/WebView da parte di Android/HyperOS)
                await this._clearNeuronsRaw();
                for (const n of nativeNeurons) {
                    if (n && n.id) {
                        await this._putNeuronRaw(n);
                    }
                }
                for (const [k, v] of Object.entries(nativeMeta)) {
                    await this._setMetaRaw(k, v);
                }
                return;
            }

            // IndexedDB intatto: ripristina eventuali meta mancanti dal file nativo e mantieni allineato il mirror
            let metaBackfilled = false;
            for (const [k, v] of Object.entries(nativeMeta)) {
                if (!(k in idbMeta) && v !== null && v !== undefined) {
                    await this._setMetaRaw(k, v);
                    idbMeta[k] = v;
                    metaBackfilled = true;
                }
            }
            if (metaBackfilled || idbNeurons.length !== nativeNeurons.length) {
                await writeNativeVaultSnapshot({ neurons: idbNeurons, meta: idbMeta });
            }
        } catch (err) {
            console.warn('[ThalamDB] Native mirror startup reconcile failed:', err);
        } finally {
            this._reconciling = false;
        }
    },

    scheduleNativeMirrorSync(immediate = false) {
        if (!isNativeCapacitor() || !this.db || this._reconciling) return;
        clearTimeout(this._mirrorTimer);
        if (immediate) {
            this._mirrorTimer = null;
            this.flushNativeMirrorNow();
            return;
        }
        this._mirrorTimer = setTimeout(() => {
            this._mirrorTimer = null;
            this.flushNativeMirrorNow();
        }, 350);
    },

    async flushNativeMirrorNow() {
        if (!isNativeCapacitor() || !this.db || this._reconciling) return false;
        clearTimeout(this._mirrorTimer);
        this._mirrorTimer = null;
        try {
            const [neurons, meta] = await Promise.all([
                this.getAllNeurons(),
                this.getAllMeta()
            ]);
            return await writeNativeVaultSnapshot({ neurons, meta });
        } catch (err) {
            console.warn('[ThalamDB] Native mirror flush failed:', err);
            return false;
        }
    },

    async getAllNeurons() {
        return new Promise((resolve) => {
            const tx = this.db.transaction('neurons', 'readonly');
            const req = tx.objectStore('neurons').getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => resolve([]);
        });
    },
    async putNeuron(neuron) {
        await this._putNeuronRaw(neuron);
        this.scheduleNativeMirrorSync(false);
    },
    async deleteNeuron(id) {
        await new Promise((resolve, reject) => {
            const tx = this.db.transaction('neurons', 'readwrite');
            tx.objectStore('neurons').delete(id);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        this.scheduleNativeMirrorSync(true);
    },
    async clearNeurons() {
        await this._clearNeuronsRaw();
        this.scheduleNativeMirrorSync(true);
    },
    async getAllMeta() {
        return new Promise((resolve) => {
            const tx = this.db.transaction('meta', 'readonly');
            const req = tx.objectStore('meta').getAll();
            req.onsuccess = () => {
                const map = {};
                for (const item of (req.result || [])) {
                    if (item && typeof item.key === 'string') {
                        map[item.key] = item.value;
                    }
                }
                resolve(map);
            };
            req.onerror = () => resolve({});
        });
    },
    async getMeta(key) {
        return new Promise((resolve) => {
            const tx = this.db.transaction('meta', 'readonly');
            const req = tx.objectStore('meta').get(key);
            req.onsuccess = () => resolve(req.result ? req.result.value : null);
            req.onerror = () => resolve(null);
        });
    },
    async setMeta(key, value) {
        await this._setMetaRaw(key, value);
        this.scheduleNativeMirrorSync(false);
    }
};
