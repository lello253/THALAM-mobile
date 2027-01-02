// ============================================================================
// THALAM // DUAL-MODE NATIVE STORAGE BRIDGE (ANDROID CAPACITOR + WEB PWA)
// ============================================================================
// Accesses Capacitor plugins via window.Capacitor.Plugins (injected by
// Capacitor's native-bridge.js) so this ES module runs natively both in the
// Android APK and in standard browsers with zero JS bundler.

export const NATIVE_VAULT_FILE = 'thalam-vault.json';
const NATIVE_VAULT_TMP_FILE = 'thalam-vault.tmp.json';
const EXPORT_SUBDIR = 'THALAM';

const DIR_DATA = 'DATA';
const DIR_DOCUMENTS = 'DOCUMENTS';
const DIR_EXTERNAL = 'EXTERNAL';
const DIR_CACHE = 'CACHE';
const ENCODING_UTF8 = 'utf8';

let writeChain = Promise.resolve();

export function isNativeCapacitor() {
    try {
        return Boolean(
            typeof window !== 'undefined' &&
            window.Capacitor &&
            typeof window.Capacitor.isNativePlatform === 'function' &&
            window.Capacitor.isNativePlatform()
        );
    } catch {
        return false;
    }
}

export function getFilesystemPlugin() {
    if (!isNativeCapacitor()) return null;
    return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Filesystem) || null;
}

export function getSharePlugin() {
    if (!isNativeCapacitor()) return null;
    return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Share) || null;
}

export function getAppPlugin() {
    if (!isNativeCapacitor()) return null;
    return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App) || null;
}

async function readJsonFileFromData(path) {
    const fs = getFilesystemPlugin();
    if (!fs) return null;
    try {
        const res = await fs.readFile({
            path,
            directory: DIR_DATA,
            encoding: ENCODING_UTF8
        });
        if (!res || typeof res.data !== 'string' || !res.data.trim()) return null;
        const parsed = JSON.parse(res.data);
        if (!parsed || typeof parsed !== 'object') return null;
        return parsed;
    } catch {
        return null;
    }
}

function normalizeNativeSnapshot(parsed) {
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.neurons)) {
        return null;
    }
    const meta = parsed.meta && typeof parsed.meta === 'object' ? { ...parsed.meta } : {};
    if (parsed.subareas && typeof parsed.subareas === 'object' && !meta.subareas) {
        meta.subareas = parsed.subareas;
    }
    return {
        ...parsed,
        meta,
        subareas: (parsed.subareas && typeof parsed.subareas === 'object')
            ? parsed.subareas
            : (meta.subareas && typeof meta.subareas === 'object' ? meta.subareas : {})
    };
}

/**
 * Reads the native Vault mirror from Directory.Data/thalam-vault.json
 * (falling back to the atomic temp file if the main file is absent/corrupted).
 */
export async function readNativeVaultSnapshot() {
    if (!isNativeCapacitor()) return null;
    const primary = normalizeNativeSnapshot(await readJsonFileFromData(NATIVE_VAULT_FILE));
    if (primary) {
        return primary;
    }
    const backupTmp = normalizeNativeSnapshot(await readJsonFileFromData(NATIVE_VAULT_TMP_FILE));
    if (backupTmp) {
        return backupTmp;
    }
    return null;
}

/**
 * Serializes and atomically writes the Vault mirror into Directory.Data.
 * Writes to thalam-vault.tmp.json first and renames to thalam-vault.json so
 * abrupt termination never truncates the vault file.
 */
export function writeNativeVaultSnapshot(snapshotObj) {
    const fs = getFilesystemPlugin();
    if (!fs) return Promise.resolve(false);

    const metaObj = snapshotObj?.meta && typeof snapshotObj.meta === 'object' ? snapshotObj.meta : {};
    const subareasObj = snapshotObj?.subareas && typeof snapshotObj.subareas === 'object'
        ? snapshotObj.subareas
        : (metaObj.subareas && typeof metaObj.subareas === 'object' ? metaObj.subareas : {});

    const payload = {
        schemaVersion: 2,
        app: 'THALAM_NATIVE_VAULT',
        updatedAt: new Date().toISOString(),
        subareas: subareasObj,
        neurons: Array.isArray(snapshotObj?.neurons) ? snapshotObj.neurons : [],
        meta: metaObj
    };
    const jsonText = JSON.stringify(payload);

    writeChain = writeChain
        .catch(() => {})
        .then(async () => {
            await fs.writeFile({
                path: NATIVE_VAULT_TMP_FILE,
                data: jsonText,
                directory: DIR_DATA,
                encoding: ENCODING_UTF8
            });
            try {
                await fs.rename({
                    from: NATIVE_VAULT_TMP_FILE,
                    to: NATIVE_VAULT_FILE,
                    directory: DIR_DATA
                });
            } catch {
                // Fallback if destination overwrite via rename is restricted on a device
                await fs.writeFile({
                    path: NATIVE_VAULT_FILE,
                    data: jsonText,
                    directory: DIR_DATA,
                    encoding: ENCODING_UTF8
                });
                await fs.deleteFile({
                    path: NATIVE_VAULT_TMP_FILE,
                    directory: DIR_DATA
                }).catch(() => {});
            }
            return true;
        })
        .catch((err) => {
            console.warn('[THALAM NativeStorage] Mirror write failed:', err);
            return false;
        });

    return writeChain;
}

export async function getNativeVaultStat() {
    const fs = getFilesystemPlugin();
    if (!fs) return null;
    try {
        return await fs.stat({
            path: NATIVE_VAULT_FILE,
            directory: DIR_DATA
        });
    } catch {
        return null;
    }
}

/**
 * Checks and (if needed) requests publicStorage permission cleanly before
 * attempting writes to Directory.Documents. Never throws if denied or blocked
 * by OEM policies (e.g. Xiaomi HyperOS Scoped Storage).
 */
async function ensureDocumentsPermission(fs, { promptUser = true } = {}) {
    try {
        if (typeof fs.checkPermissions === 'function') {
            const status = await fs.checkPermissions();
            if (status && status.publicStorage === 'granted') {
                return true;
            }
            if (status && status.publicStorage === 'denied') {
                return false;
            }
        }
        if (promptUser && typeof fs.requestPermissions === 'function') {
            const req = await fs.requestPermissions();
            return Boolean(req && req.publicStorage === 'granted');
        }
    } catch (err) {
        console.warn('[THALAM NativeStorage] Public storage permission check failed:', err);
        return false;
    }
    return false;
}

function isUserShareCancel(err) {
    if (!err) return false;
    const msg = String(err.message || err).toLowerCase();
    return err.name === 'AbortError' || msg.includes('cancel') || msg.includes('dismiss');
}

/**
 * Writes a file into Directory.Cache and opens the native Android Share sheet
 * using Capacitor's FileProvider content:// URI.
 */
export async function shareFileNative({ filename, data, isBase64 = false, title = 'THALAM', text = '', dialogTitle = 'Condividi file' }) {
    const fs = getFilesystemPlugin();
    const share = getSharePlugin();
    if (!fs || !share) {
        return { ok: false, reason: 'unavailable' };
    }

    const writeOpts = {
        path: filename,
        data,
        directory: DIR_CACHE
    };
    if (!isBase64) {
        writeOpts.encoding = ENCODING_UTF8;
    }

    try {
        const writeRes = await fs.writeFile(writeOpts);
        let uri = writeRes && writeRes.uri ? writeRes.uri : '';
        if (!uri) {
            const uriRes = await fs.getUri({ path: filename, directory: DIR_CACHE });
            uri = uriRes && uriRes.uri ? uriRes.uri : '';
        }
        if (!uri) {
            return { ok: false, reason: 'no-uri' };
        }

        await share.share({
            title,
            text,
            files: [uri],
            dialogTitle
        });

        return { ok: true, mode: 'share', uri, path: filename };
    } catch (err) {
        if (isUserShareCancel(err)) {
            return { ok: false, aborted: true };
        }
        console.warn('[THALAM NativeStorage] Native share failed:', err);
        return { ok: false, error: err };
    }
}

/**
 * Saves an exported file (JSON backup or PDF) on Android with clean permission
 * checks and HyperOS-safe fallback chain:
 *   1. Directory.Documents/THALAM/<filename> (after permission check)
 *   2. Directory.External/THALAM/<filename> (app external storage, zero perms)
 *   3. Native Android Share sheet (Directory.Cache + FileProvider)
 */
export async function saveUserFileNative({
    filename,
    data,
    isBase64 = false,
    shareTitle = 'THALAM',
    shareText = '',
    dialogTitle = 'Salva o condividi file'
}) {
    const fs = getFilesystemPlugin();
    if (!fs) {
        return { ok: false, reason: 'unavailable' };
    }

    const relPath = `${EXPORT_SUBDIR}/${filename}`;
    const baseOpts = {
        path: relPath,
        data,
        recursive: true
    };
    if (!isBase64) {
        baseOpts.encoding = ENCODING_UTF8;
    }

    // 1. Try public Documents/THALAM/ after cleanly verifying permissions
    const hasDocsPerm = await ensureDocumentsPermission(fs, { promptUser: true });
    if (hasDocsPerm) {
        try {
            const res = await fs.writeFile({
                ...baseOpts,
                directory: DIR_DOCUMENTS
            });
            return {
                ok: true,
                mode: 'documents',
                path: `Documents/${relPath}`,
                uri: res?.uri || ''
            };
        } catch (err) {
            console.warn('[THALAM NativeStorage] Documents write blocked (falling back to External/Share):', err);
        }
    }

    // 2. Fallback to Directory.External/THALAM/ (no runtime permissions needed, safe on HyperOS)
    try {
        const res = await fs.writeFile({
            ...baseOpts,
            directory: DIR_EXTERNAL
        });
        return {
            ok: true,
            mode: 'external',
            path: `Android/data/com.thalam.mobile/files/${relPath}`,
            uri: res?.uri || ''
        };
    } catch (err) {
        console.warn('[THALAM NativeStorage] External write failed (falling back to Share sheet):', err);
    }

    // 3. Last-resort fallback: open native Android Share sheet so the user can save anywhere
    return shareFileNative({
        filename,
        data,
        isBase64,
        title: shareTitle,
        text: shareText,
        dialogTitle
    });
}

/**
 * Silent background auto-backup for Android: writes to Documents/THALAM/ if
 * permitted and writable, otherwise falls back silently to Directory.External/THALAM/.
 * Never opens permission prompts or Share sheets in the background.
 */
export async function saveSilentBackupNative({ filename, data }) {
    const fs = getFilesystemPlugin();
    if (!fs) {
        return { ok: false, reason: 'unavailable' };
    }

    const relPath = `${EXPORT_SUBDIR}/${filename}`;
    const baseOpts = {
        path: relPath,
        data,
        encoding: ENCODING_UTF8,
        recursive: true
    };

    const hasDocsPerm = await ensureDocumentsPermission(fs, { promptUser: false });
    if (hasDocsPerm) {
        try {
            const res = await fs.writeFile({
                ...baseOpts,
                directory: DIR_DOCUMENTS
            });
            return {
                ok: true,
                mode: 'documents',
                path: `Documents/${relPath}`,
                uri: res?.uri || ''
            };
        } catch (err) {
            console.warn('[THALAM NativeStorage] Silent Documents backup blocked, using External fallback:', err);
        }
    }

    try {
        const res = await fs.writeFile({
            ...baseOpts,
            directory: DIR_EXTERNAL
        });
        return {
            ok: true,
            mode: 'external',
            path: `Android/data/com.thalam.mobile/files/${relPath}`,
            uri: res?.uri || ''
        };
    } catch (err) {
        console.warn('[THALAM NativeStorage] Silent External backup failed:', err);
        return { ok: false, error: err };
    }
}

/**
 * Registers the native Android hardware/gesture Back button listener via
 * window.Capacitor.Plugins.App (zero-bundler safe).
 */
export function registerNativeBackButton(handler) {
    const app = getAppPlugin();
    if (!app || typeof app.addListener !== 'function') {
        return null;
    }
    try {
        return app.addListener('backButton', (event) => {
            try {
                handler(event, app);
            } catch (err) {
                console.warn('[THALAM NativeStorage] backButton handler error:', err);
            }
        });
    } catch (err) {
        console.warn('[THALAM NativeStorage] Failed to attach backButton listener:', err);
        return null;
    }
}

export function exitNativeApp() {
    const app = getAppPlugin();
    if (app && typeof app.exitApp === 'function') {
        app.exitApp();
    }
}

/**
 * Converts a Blob into a raw Base64 string (without data: prefix) safely
 * in chunks for binary writes via Capacitor Filesystem.
 */
export async function blobToBase64(blob) {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const chunkSize = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
        parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
    }
    return btoa(parts.join(''));
}

/**
 * Cleans up any Service Worker registrations and stale PWA caches when running
 * inside the native Capacitor APK so bundled APK assets are never shadowed by
 * an old Service Worker cache. Never touches IndexedDB or Directory.Data.
 */
export async function cleanupServiceWorkerOnNative() {
    if (!isNativeCapacitor()) return;
    try {
        if ('serviceWorker' in navigator && navigator.serviceWorker.getRegistrations) {
            const regs = await navigator.serviceWorker.getRegistrations();
            await Promise.all(regs.map((r) => r.unregister().catch(() => {})));
        }
    } catch {
        // Ignore if WebView disables SW APIs
    }

    try {
        if ('caches' in window && window.caches) {
            const keys = await window.caches.keys();
            const thalamCaches = keys.filter((k) => k.startsWith('thalam-vault-'));
            await Promise.all(thalamCaches.map((k) => window.caches.delete(k).catch(() => {})));
        }
    } catch {
        // Ignore Cache API errors
    }
}
