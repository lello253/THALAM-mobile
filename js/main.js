// ============================================================================
// THALAM // A SECOND MIND — ORCHESTRATORE PRINCIPALE (ES MODULES)
// ============================================================================

import {
    DEFAULT_LOBE_CONFIG,
    LOBE_CONFIG,
    LOBE_ORDER,
    THEMES,
    PAPER_THEMES,
    DEFAULT_PALETTE,
    ThalamDB,
    BACKUP_REMINDER_MS,
    hasMeaningfulVaultContent,
    createEmptySubareasMap,
    normalizeSubareasMap,
    mergeSubareasMaps,
    getLobeStyle,
    escapeHTML,
    getDaysSinceLastBackup,
    isBackupOverdue,
    formatLastBackupLabel,
    formatBytes,
    mergeBackupNeurons
} from './db.js';
import { createBrain3DEngine } from './brain3d.js';
import { createBoardController } from './board.js';
import { exportBoardToPDF } from './pdf-export.js';
import {
    openPdfDocument,
    parsePageRangeExpression,
    renderPdfPageThumbnail,
    capturePdfPageRawImageData,
    renderTransparentPreviewToCanvas,
    importPdfPagesToBoard
} from './pdf-import.js';
import { createSplitReferenceController } from './split-reference.js';
import { testGeminiApiKey } from './ocr-engine.js';
import {
    isNativeCapacitor,
    saveUserFileNative,
    saveSilentBackupNative,
    shareFileNative,
    getNativeVaultStat,
    registerNativeBackButton,
    exitNativeApp,
    cleanupServiceWorkerOnNative
} from './native-storage.js';

const appState = {
    activeView: 'brain', // 'brain' | 'board'
    theme: 'aether',
    cortexOpen: false,
    zenMode: false,
    dockSide: 'right',
    paperTheme: 'obsidian',
    inputMode: 'pen-touch',
    spineExtension: 0.35,
    activeNeuronId: null,
    selectedNodeCode: null,
    linkedNeuronIds: [],
    searchQuery: '',
    searchLobeFilter: 'ALL',
    searchSubareaFilter: 'ALL', // 'ALL' | '__NONE__' | subareaId
    searchSort: 'recent', // 'recent' | 'alpha'
    isolatedLobe: null, // null | chiave in LOBE_ORDER
    archiveSubareaFilter: 'ALL', // 'ALL' | '__NONE__' | subareaId
    snapDelayMs: 450,
    gridStyle: 'dots',
    preferredFontFamily: 'Plus Jakarta Sans',
    preferredTextColor: 'ink-auto',
    customPalette: [...DEFAULT_PALETTE],
    palette: { ...THEMES.aether },
    ocrPrefs: { geminiApiKey: '', useAiVision: false, modelId: '', availableModels: [] },
    autoBackupEnabled: true,
    subareas: createEmptySubareasMap(),
    cortexSubareaFilter: {}, // { [lobeKey]: subareaId | null }
    activeBoardContext: { title: '', lobeLabel: '' },
    searchHighlightNodeIds: new Set()
};

let backendNeurons = [];
let backendSynapses = [];
let lastBackupTimestamp = null;
let backupReminderDismissedThisSession = false;
let saveTimer = null;
let isRenamingInline = false;
let pendingBackupImport = null;
let pdfImportSession = null;
let pdfImportDefaults = { lobeKey: null, subareaId: null };
let swRegistration = null;
let swReloading = false;

let brainEngine = null;
let boardCtrl = null;
let splitRefCtrl = null;

// ----------------------------------------------------------------------------
// TOAST & PREFERENZE PERSISTENTI
// ----------------------------------------------------------------------------
function showToast(msg) {
    const el = document.getElementById('snap-toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('opacity-0');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add('opacity-0'), 1800);
}

async function persistBoardPrefs() {
    if (!ThalamDB.db) return;
    await ThalamDB.setMeta('board_prefs', {
        snapDelayMs: appState.snapDelayMs,
        gridStyle: appState.gridStyle,
        paperTheme: appState.paperTheme,
        inputMode: appState.inputMode,
        dockSide: appState.dockSide,
        isolatedLobe: appState.isolatedLobe,
        preferredFontFamily: appState.preferredFontFamily,
        preferredTextColor: appState.preferredTextColor
    });
}

const SHORT_LOBE_NAMES = {
    CORTEX_FRONTAL: 'Frontale',
    CORTEX_PARIETAL: 'Parietale',
    CORTEX_TEMPORAL: 'Temporale',
    CORTEX_OCCIPITAL: 'Occipitale',
    CEREBELLUM_FOLIA: 'Cervelletto',
    SPINAL_LONGTERM: 'Midollo'
};

function getEffectiveLobe(mem) {
    return mem && LOBE_ORDER.includes(mem.lobe) ? mem.lobe : 'CORTEX_FRONTAL';
}

function getLobeDisplayLabel(lobeKey) {
    const cfg = LOBE_CONFIG[lobeKey];
    const def = DEFAULT_LOBE_CONFIG[lobeKey];
    if (!cfg) return lobeKey || 'Frontale';
    const customSub = (cfg.subtitle || '').trim();
    const defaultSub = (def && def.subtitle ? def.subtitle : '').trim();
    if (customSub && customSub !== defaultSub) return customSub;
    return SHORT_LOBE_NAMES[lobeKey] || cfg.name;
}

function getNeuronSortDate(mem) {
    return (mem && (mem.updatedAt || mem.timestamp)) || '';
}

function formatRelativeTime(isoStr) {
    if (!isoStr) return '';
    const ts = Date.parse(isoStr);
    if (!Number.isFinite(ts)) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return 'ora';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m fa`;
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) return `${diffHours}h fa`;
    const diffDays = Math.floor(diffHours / 24);
    if (diffDays < 7) return `${diffDays}g fa`;
    const d = new Date(ts);
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm}`;
}

async function persistLobeSubtitles() {
    const map = {};
    LOBE_ORDER.forEach((k) => { map[k] = LOBE_CONFIG[k].subtitle; });
    await ThalamDB.setMeta('lobe_subtitles', map);
}

async function persistOcrPrefs() {
    if (!ThalamDB.db) return;
    await ThalamDB.setMeta('ocr_prefs', {
        geminiApiKey: String(appState.ocrPrefs.geminiApiKey || '').trim(),
        useAiVision: Boolean(appState.ocrPrefs.useAiVision),
        modelId: String(appState.ocrPrefs.modelId || '').trim(),
        availableModels: Array.isArray(appState.ocrPrefs.availableModels)
            ? appState.ocrPrefs.availableModels.slice(0, 20)
            : []
    });
}

// ----------------------------------------------------------------------------
// NAVIGAZIONE DUAL-VIEW FULLSCREEN (3D <-> LAVAGNA) & ZEN MODE
// ----------------------------------------------------------------------------
let pauseBrainTimeout = null;

function switchView(nextView) {
    if (nextView !== 'brain' && nextView !== 'board') return;
    appState.activeView = nextView;

    const track = document.getElementById('views-track');
    if (track) track.dataset.activeView = nextView;

    closeBoardPopovers();
    closeSearchPalette();
    toggleSynapsePicker(null, false);

    clearTimeout(pauseBrainTimeout);
    if (nextView === 'board') {
        if (boardCtrl) {
            setTimeout(() => boardCtrl.resize(), 40);
        }
        pauseBrainTimeout = setTimeout(() => {
            if (appState.activeView === 'board' && brainEngine) {
                brainEngine.setPaused(true);
            }
        }, 380);
    } else {
        setZenMode(false);
        toggleArchiveDrawer(false);
        if (splitRefCtrl && splitRefCtrl.isOpen()) splitRefCtrl.close();
        if (boardCtrl) {
            boardCtrl.hideCardFormatToolbar();
            boardCtrl.closeOcrPreviewModal();
        }
        if (brainEngine) {
            brainEngine.setPaused(false);
            brainEngine.resize();
        }
        updateEdgeTabUI();
    }
}

function setZenMode(forceState) {
    const next = typeof forceState === 'boolean' ? forceState : !appState.zenMode;
    appState.zenMode = next;
    const viewBoard = document.getElementById('view-board');
    if (viewBoard) viewBoard.classList.toggle('zen-mode', next);
    if (next) {
        closeBoardPopovers();
        toggleSynapsePicker(null, false);
        toggleArchiveDrawer(false);
    }
}

const ICON_PEN_ONLY_SVG = `<svg class="thalam-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19 19 12 22 15 15 22 12 19z"/><path d="M18 13 16.5 5.5 2 2 5.5 16.5 13 18l5-5z"/><path d="m2 2 7.586 7.586"/><circle cx="11" cy="11" r="2"/></svg>`;
const ICON_PEN_TOUCH_SVG = `<svg class="thalam-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-4 0"/><path d="M14 10V4a2 2 0 0 0-4 0v2"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>`;
const ICON_BOLT_XS = `<svg style="width:12px;height:12px;flex-shrink:0;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>`;
const ICON_PEN_XS = `<svg style="width:11px;height:11px;flex-shrink:0;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19 19 12 22 15 15 22 12 19z"/><path d="M18 13 16.5 5.5 2 2 5.5 16.5 13 18l5-5z"/></svg>`;
const ICON_DUPLICATE_XS = `<svg style="width:11px;height:11px;flex-shrink:0;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;

// ----------------------------------------------------------------------------
// SOTTO-AREE PER LOBO (META 'subareas' + NEURON.subareaId RETROCOMPATIBILE)
// ----------------------------------------------------------------------------
async function persistSubareas() {
    if (!ThalamDB.db) return;
    appState.subareas = normalizeSubareasMap(appState.subareas);
    await ThalamDB.setMeta('subareas', appState.subareas);
}

function getSubareasForLobe(lobeKey) {
    if (!lobeKey || !appState.subareas) return [];
    const list = appState.subareas[lobeKey];
    return Array.isArray(list) ? list : [];
}

function getEffectiveSubareaId(mem, lobeOverride = null) {
    if (!mem || !mem.subareaId) return null;
    const lobeKey = lobeOverride || getEffectiveLobe(mem);
    const list = getSubareasForLobe(lobeKey);
    return list.some((s) => s.id === mem.subareaId) ? mem.subareaId : null;
}

function getSubareaName(lobeKey, subareaId) {
    if (!subareaId) return '';
    const found = getSubareasForLobe(lobeKey).find((s) => s.id === subareaId);
    return found ? found.name : '';
}

function syncActiveSubareaSelect(mem = null) {
    const sel = document.getElementById('active-subarea-select');
    if (!sel) return;
    const targetMem = mem || backendNeurons.find((n) => n.id === appState.activeNeuronId);
    if (!targetMem) {
        sel.classList.add('hidden');
        return;
    }
    const lobeKey = getEffectiveLobe(targetMem);
    const list = getSubareasForLobe(lobeKey);
    if (list.length === 0) {
        sel.classList.add('hidden');
        sel.innerHTML = '<option value="">Generale</option>';
        sel.value = '';
        return;
    }
    const currentId = getEffectiveSubareaId(targetMem, lobeKey) || '';
    sel.innerHTML = `<option value="">Generale</option>` + list
        .map((s) => `<option value="${escapeHTML(s.id)}">${escapeHTML(s.name)}</option>`)
        .join('');
    sel.value = currentId;
    sel.classList.remove('hidden');
}

async function createSubarea(lobeKey, rawName) {
    if (!LOBE_ORDER.includes(lobeKey)) return null;
    const name = String(rawName || '').trim().slice(0, 48);
    if (!name) return null;

    const list = getSubareasForLobe(lobeKey);
    const existing = list.find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (existing) {
        showToast(`Sotto-area "${existing.name}" già esistente`);
        return existing;
    }

    const item = {
        id: 'sub_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
        name
    };
    appState.subareas[lobeKey] = [...list, item];
    await persistSubareas();
    syncActiveSubareaSelect();
    if (appState.cortexOpen) renderCortexLanes();
    renderArchiveList();
    const searchPopCreate = document.getElementById('search-results-popover');
    if (searchPopCreate && !searchPopCreate.classList.contains('hidden')) {
        renderSearchSubareaFilters();
        renderSearchResults();
    }
    showToast(`✓ Sotto-area "${name}" creata`);
    return item;
}

async function renameSubarea(lobeKey, subareaId, rawName) {
    const name = String(rawName || '').trim().slice(0, 48);
    if (!name || !subareaId) return false;
    const list = getSubareasForLobe(lobeKey);
    const target = list.find((s) => s.id === subareaId);
    if (!target || target.name === name) return false;

    target.name = name;
    await persistSubareas();
    syncActiveSubareaSelect();
    if (appState.cortexOpen) renderCortexLanes();
    renderArchiveList();
    const searchPop = document.getElementById('search-results-popover');
    if (searchPop && !searchPop.classList.contains('hidden')) {
        renderSearchSubareaFilters();
        renderSearchResults();
    }
    showToast(`✓ Rinominata in "${name}"`);
    return true;
}

async function deleteSubarea(lobeKey, subareaId) {
    const list = getSubareasForLobe(lobeKey);
    const target = list.find((s) => s.id === subareaId);
    if (!target) return;

    appState.subareas[lobeKey] = list.filter((s) => s.id !== subareaId);
    if (appState.cortexSubareaFilter[lobeKey] === subareaId) {
        appState.cortexSubareaFilter[lobeKey] = null;
    }
    if (appState.searchSubareaFilter === subareaId) {
        appState.searchSubareaFilter = 'ALL';
    }
    if (appState.archiveSubareaFilter === subareaId) {
        appState.archiveSubareaFilter = 'ALL';
    }

    for (const mem of backendNeurons) {
        if (getEffectiveLobe(mem) === lobeKey && mem.subareaId === subareaId) {
            mem.subareaId = null;
            await ThalamDB.putNeuron(mem);
        }
    }

    await persistSubareas();
    syncActiveSubareaSelect();
    if (appState.cortexOpen) renderCortexLanes();
    renderArchiveList();
    const searchPop = document.getElementById('search-results-popover');
    if (searchPop && !searchPop.classList.contains('hidden')) {
        renderSearchSubareaFilters();
        renderSearchResults();
    }
    showToast(`Sotto-area "${target.name}" rimossa (lavagne conservate in Tutte)`);
}

async function setNeuronSubarea(neuronId, subareaId) {
    const idx = backendNeurons.findIndex((n) => n.id === neuronId);
    if (idx === -1) return;
    const mem = backendNeurons[idx];
    const effLobe = getEffectiveLobe(mem);
    const validId = subareaId && getSubareasForLobe(effLobe).some((s) => s.id === subareaId)
        ? subareaId
        : null;
    if ((mem.subareaId || null) === validId) return;

    mem.subareaId = validId;
    mem.timestamp = new Date().toISOString();
    await ThalamDB.putNeuron(mem);

    if (appState.activeNeuronId === neuronId) {
        syncActiveSubareaSelect(mem);
    }
    if (appState.cortexOpen) renderCortexLanes();
    renderArchiveList();
    const searchPop = document.getElementById('search-results-popover');
    if (searchPop && !searchPop.classList.contains('hidden')) {
        renderSearchSubareaFilters();
        renderSearchResults();
    }
}

function closeSubareaQuickPopover() {
    const pop = document.getElementById('subarea-quick-popover');
    if (pop) {
        pop.classList.add('hidden');
        pop.innerHTML = '';
    }
}

function openSubareaQuickPopover(anchorEl, mem) {
    const pop = document.getElementById('subarea-quick-popover');
    if (!pop || !anchorEl || !mem) return;

    const lobeKey = getEffectiveLobe(mem);
    const list = getSubareasForLobe(lobeKey);
    const currentId = getEffectiveSubareaId(mem, lobeKey);
    const cfg = LOBE_CONFIG[lobeKey];
    const accent = cfg ? cfg.hex : 'var(--accent-primary)';

    pop.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'text-9 font-mono-code uppercase tracking-wider text-slate-400 px-2 py-1 border-b-10 mb-0-5';
    title.textContent = `Sotto-area · ${getLobeDisplayLabel(lobeKey)}`;
    pop.appendChild(title);

    const noneBtn = document.createElement('button');
    noneBtn.type = 'button';
    noneBtn.className = `subarea-quick-opt ${!currentId ? 'is-selected' : ''}`;
    noneBtn.innerHTML = `<span>Generale (nessuna)</span>${!currentId ? '<span>✓</span>' : ''}`;
    noneBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        closeSubareaQuickPopover();
        await setNeuronSubarea(mem.id, null);
    });
    pop.appendChild(noneBtn);

    list.forEach((sub) => {
        const selected = currentId === sub.id;
        const opt = document.createElement('button');
        opt.type = 'button';
        opt.className = `subarea-quick-opt ${selected ? 'is-selected' : ''}`;
        opt.innerHTML = `<span class="truncate">${escapeHTML(sub.name)}</span>${selected ? '<span>✓</span>' : ''}`;
        opt.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            closeSubareaQuickPopover();
            await setNeuronSubarea(mem.id, sub.id);
        });
        pop.appendChild(opt);
    });

    const addRow = document.createElement('div');
    addRow.className = 'pt-1 mt-0-5 border-t-10 flex items-center gap-1';
    addRow.innerHTML = `
        <input type="text" placeholder="+ Nuova sotto-area..." class="flex-1 min-w-0 bg-glass-6 border-1 rounded-lg px-2 py-1 text-10 font-mono-code text-white focus-border select-text">
        <button type="button" class="px-2 py-1 rounded-lg text-10 font-mono-code font-bold cursor-pointer" style="background:${accent};color:#030408;">+</button>
    `;
    const addInp = addRow.querySelector('input');
    const addBtn = addRow.querySelector('button');
    const commitQuickCreate = async () => {
        const created = await createSubarea(lobeKey, addInp.value);
        if (created) {
            closeSubareaQuickPopover();
            await setNeuronSubarea(mem.id, created.id);
        }
    };
    addBtn.addEventListener('click', (ev) => { ev.stopPropagation(); commitQuickCreate(); });
    addInp.addEventListener('click', (ev) => ev.stopPropagation());
    addInp.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); commitQuickCreate(); }
        else if (ev.key === 'Escape') { ev.preventDefault(); closeSubareaQuickPopover(); }
    });
    pop.appendChild(addRow);

    pop.classList.remove('hidden');
    const rect = anchorEl.getBoundingClientRect();
    const popW = pop.offsetWidth || 210;
    const popH = pop.offsetHeight || 180;
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - popW - 10));
    const top = (rect.bottom + 6 + popH <= window.innerHeight - 10)
        ? (rect.bottom + 6)
        : Math.max(10, rect.top - popH - 6);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
}
const ICON_ISOLATE_SM = `<svg style="width:14px;height:14px;flex-shrink:0;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/></svg>`;
const ICON_ARROW_LEFT_SM = `<svg style="width:14px;height:14px;flex-shrink:0;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg>`;
const ICON_IMAGE_XS = `<svg style="width:11px;height:11px;flex-shrink:0;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>`;

function updateIsolatedLobeUI() {
    const iso = appState.isolatedLobe;
    const brainBadge = document.getElementById('brain-isolated-badge');
    const brainDot = document.getElementById('brain-isolated-dot');
    const brainLbl = document.getElementById('brain-isolated-label');
    const boardBadge = document.getElementById('board-isolated-badge');
    const boardDot = document.getElementById('board-isolated-dot');
    const boardLbl = document.getElementById('board-isolated-label');
    const newBoardBtn = document.getElementById('btn-new-board');

    if (!iso || !LOBE_CONFIG[iso]) {
        if (brainBadge) brainBadge.classList.add('hidden');
        if (boardBadge) boardBadge.classList.add('hidden');
        if (newBoardBtn) newBoardBtn.title = 'Crea nuova lavagna';
    } else {
        const cfg = LOBE_CONFIG[iso];
        const label = getLobeDisplayLabel(iso);
        if (brainBadge) {
            brainBadge.style.setProperty('--iso-color', cfg.hex);
            if (brainDot) brainDot.style.background = cfg.hex;
            if (brainLbl) brainLbl.textContent = label;
            brainBadge.classList.remove('hidden');
        }
        if (boardBadge) {
            boardBadge.style.setProperty('--iso-color', cfg.hex);
            if (boardDot) boardDot.style.background = cfg.hex;
            if (boardLbl) boardLbl.textContent = label;
            boardBadge.title = `Ambiente isolato: ${label}`;
            boardBadge.classList.remove('hidden');
        }
        if (newBoardBtn) newBoardBtn.title = `Crea nuova lavagna in ${label}`;
    }
    requestAnimationFrame(updateCortexLayoutSpacing);
}

function setIsolatedLobe(lobeKey, { persist = true, silent = false } = {}) {
    const next = LOBE_ORDER.includes(lobeKey) ? lobeKey : null;
    const changed = appState.isolatedLobe !== next;
    appState.isolatedLobe = next;
    if (changed) appState.archiveSubareaFilter = 'ALL';

    if (brainEngine) brainEngine.setIsolatedLobe(next);
    updateIsolatedLobeUI();
    renderArchiveList();

    if (appState.cortexOpen) {
        renderCortexLanes();
    }

    const searchPop = document.getElementById('search-results-popover');
    if (searchPop && !searchPop.classList.contains('hidden')) {
        renderSearchLobeFilters();
        renderSearchIsolateBar();
        renderSearchResults();
    }

    if (persist) persistBoardPrefs();

    if (!silent && changed) {
        if (next) showToast(`Ambiente isolato: ${getLobeDisplayLabel(next)}`);
        else showToast('Tutti gli ambienti visibili');
    }
}

function updateEdgeTabUI() {
    const tab = document.getElementById('board-edge-tab');
    if (!tab) return;
    const mem = backendNeurons.find((n) => n.id === appState.activeNeuronId);
    const label = mem ? `Apri lavagna: ${String(mem.title || 'Lavagna').replace(/_/g, ' ')}` : 'Apri lavagna attiva';
    tab.title = label;
    tab.setAttribute('aria-label', label);
}

function setDockSide(side, persist = true) {
    const next = side === 'left' ? 'left' : 'right';
    appState.dockSide = next;
    const viewBoard = document.getElementById('view-board');
    if (viewBoard) viewBoard.dataset.dockSide = next;
    if (persist) {
        persistBoardPrefs();
        showToast(next === 'left' ? 'Dock spostata a sinistra (mancini)' : 'Dock spostata a destra (destrorsi)');
    }
}

function updateInputModeUI() {
    const btn = document.getElementById('btn-toggle-input-mode');
    const icon = document.getElementById('input-mode-icon');
    const badge = document.getElementById('input-mode-badge');
    if (!btn || !icon || !badge) return;

    const isPenOnly = appState.inputMode === 'pen-only';
    btn.classList.toggle('is-active', isPenOnly);
    icon.innerHTML = isPenOnly ? ICON_PEN_ONLY_SVG : ICON_PEN_TOUCH_SVG;
    badge.textContent = isPenOnly ? 'PEN' : 'ALL';
    btn.title = isPenOnly
        ? 'Palm Rejection ATTIVO: Solo Penna scrive, dita fanno Pan/Zoom'
        : 'Modalità Penna + Dita: tocca per attivare Solo Penna';
}

function setInputMode(mode, persist = true) {
    appState.inputMode = mode === 'pen-only' ? 'pen-only' : 'pen-touch';
    if (boardCtrl) boardCtrl.setInputMode(appState.inputMode);
    updateInputModeUI();
    if (persist) {
        persistBoardPrefs();
        showToast(appState.inputMode === 'pen-only'
            ? 'Solo Penna attivo (dita = Pan & Zoom)'
            : 'Modalità Penna + Dita attiva');
    }
}

function updatePaperThemeUI() {
    document.querySelectorAll('.paper-theme-btn').forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.paper === appState.paperTheme);
    });
    document.querySelectorAll('.quick-grid-btn').forEach((btn) => {
        const active = btn.dataset.grid === appState.gridStyle;
        btn.className = active
            ? 'quick-grid-btn px-2 py-1 rounded-lg text-10 font-mono-code bg-glass-20 text-white cursor-pointer'
            : 'quick-grid-btn px-2 py-1 rounded-lg text-10 font-mono-code bg-glass-5 text-slate-300 cursor-pointer';
    });
}

function setPaperTheme(themeKey, persist = true) {
    if (!PAPER_THEMES[themeKey]) return;
    appState.paperTheme = themeKey;
    if (boardCtrl) boardCtrl.setPaperTheme(themeKey);
    if (splitRefCtrl) splitRefCtrl.refresh();
    updatePaperThemeUI();
    if (persist) {
        persistBoardPrefs();
        showToast(`Sfondo: ${PAPER_THEMES[themeKey].name}`);
    }
}

function setGridStyle(style, persist = true) {
    appState.gridStyle = style || 'dots';
    if (boardCtrl) boardCtrl.setGridStyle(appState.gridStyle);
    updatePaperThemeUI();
    if (persist) persistBoardPrefs();
}

function closeBoardPopovers() {
    const colPop = document.getElementById('color-picker-popover');
    const paperPop = document.getElementById('paper-theme-popover');
    if (colPop) colPop.classList.add('hidden');
    if (paperPop) paperPop.classList.add('hidden');
}

// ----------------------------------------------------------------------------
// TEMI THALAM (Aether / Solaris / Abyss / Singularity)
// ----------------------------------------------------------------------------
function setTheme(themeName, persist = true) {
    if (!THEMES[themeName]) return;
    appState.theme = themeName;
    appState.palette = THEMES[themeName];

    if (themeName === 'aether') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', themeName);

    document.querySelectorAll('.theme-orb').forEach((orb) => {
        if (orb.dataset.orb === themeName) {
            orb.classList.add('ring-2-white');
            orb.classList.remove('opacity-75');
        } else {
            orb.classList.remove('ring-2-white');
            orb.classList.add('opacity-75');
        }
    });

    if (brainEngine) brainEngine.rebuildSprites();
    if (boardCtrl) boardCtrl.render();
    if (persist && ThalamDB.db) ThalamDB.setMeta('theme', themeName);
}

// ----------------------------------------------------------------------------
// SINAPSI & BINDING CONNETTOMA
// ----------------------------------------------------------------------------
function rebuildSynapsesFromNeurons() {
    const syn = [];
    const seen = new Set();
    for (const n of backendNeurons) {
        for (const targetId of (n.linked_neurons || [])) {
            const pairKey = [n.id, targetId].sort().join('::');
            if (!seen.has(pairKey) && backendNeurons.some((x) => x.id === targetId)) {
                seen.add(pairKey);
                syn.push({ source: n.id, target: targetId });
            }
        }
    }
    backendSynapses = syn;
}

function syncConnectomeAndViews() {
    if (brainEngine) brainEngine.bindData(backendNeurons, backendSynapses);
    renderArchiveList();
    updateEdgeTabUI();
    updateIsolatedLobeUI();
    if (splitRefCtrl) splitRefCtrl.refresh();
    if (appState.cortexOpen) renderCortexLanes();
    const searchPop = document.getElementById('search-results-popover');
    if (searchPop && !searchPop.classList.contains('hidden')) {
        renderSearchLobeFilters();
        renderSearchIsolateBar();
        renderSearchResults();
    }
}

// ----------------------------------------------------------------------------
// PROMEMORIA BACKUP 7 GIORNI
// ----------------------------------------------------------------------------
function updateBackupReminderUI() {
    const pill = document.getElementById('vault-backup-pill');
    const badge = document.getElementById('backup-reminder-badge');
    const badgeText = document.getElementById('backup-reminder-text');
    if (!pill || !badge || !badgeText) return;

    if (isBackupOverdue(backendNeurons, lastBackupTimestamp, backupReminderDismissedThisSession)) {
        const days = getDaysSinceLastBackup(lastBackupTimestamp);
        badgeText.textContent = days === null ? 'Salva backup' : `Backup (${days}g fa)`;
        badge.classList.remove('hidden');
        pill.classList.add('backup-due-pill');
    } else {
        badge.classList.add('hidden');
        pill.classList.remove('backup-due-pill');
    }
}

function updateActiveBoardContext(mem) {
    if (!mem) {
        appState.activeBoardContext = { title: '', lobeLabel: '' };
        return;
    }
    const effLobe = getEffectiveLobe(mem);
    const cfg = LOBE_CONFIG[effLobe];
    const lobeLabel = cfg ? `${cfg.name} (${cfg.subtitle})` : getLobeDisplayLabel(effLobe);
    appState.activeBoardContext = {
        title: String(mem.title || '').replace(/_/g, ' ').trim(),
        lobeLabel
    };
}

function buildVaultBackupObject() {
    const payload = {
        app: 'THALAM_VAULT',
        exportedAt: new Date().toISOString(),
        lobeSubtitles: Object.fromEntries(LOBE_ORDER.map((k) => [k, LOBE_CONFIG[k].subtitle])),
        subareas: normalizeSubareasMap(appState.subareas),
        boardPrefs: {
            snapDelayMs: appState.snapDelayMs,
            gridStyle: appState.gridStyle,
            paperTheme: appState.paperTheme,
            inputMode: appState.inputMode,
            dockSide: appState.dockSide,
            isolatedLobe: appState.isolatedLobe,
            preferredFontFamily: appState.preferredFontFamily,
            preferredTextColor: appState.preferredTextColor
        },
        customPalette: appState.customPalette,
        neurons: backendNeurons
    };
    const jsonText = JSON.stringify(payload, null, 2);
    const filename = `THALAM_backup_${new Date().toISOString().slice(0, 10)}.json`;
    const blob = new Blob([jsonText], { type: 'application/json' });
    return { filename, blob, jsonText };
}

async function markBackupCompleted() {
    lastBackupTimestamp = Date.now();
    backupReminderDismissedThisSession = false;
    if (ThalamDB.db) {
        await ThalamDB.setMeta('last_backup_at', lastBackupTimestamp);
        await ThalamDB.flushNativeMirrorNow();
    }
    updateBackupReminderUI();
    const lbl = document.getElementById('settings-last-backup-label');
    if (lbl) lbl.textContent = formatLastBackupLabel(lastBackupTimestamp);
}

function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function exportVaultBackup() {
    const { filename, blob, jsonText } = buildVaultBackupObject();

    if (isNativeCapacitor()) {
        const res = await saveUserFileNative({
            filename,
            data: jsonText,
            isBase64: false,
            shareTitle: 'THALAM Backup',
            shareText: `Backup THALAM (${backendNeurons.length} lavagne)`,
            dialogTitle: 'Salva o condividi backup THALAM'
        });
        if (res.ok) {
            await markBackupCompleted();
            if (res.mode === 'documents') {
                showToast('✓ Backup salvato in Documents/THALAM');
            } else if (res.mode === 'external') {
                showToast('✓ Backup salvato in cartella app THALAM');
            } else {
                showToast('✓ Backup condiviso');
            }
            return;
        }
        if (res.aborted) return;
        showToast('Errore durante il salvataggio del backup');
        return;
    }

    triggerBlobDownload(blob, filename);
    await markBackupCompleted();
    showToast('✓ Backup esportato in Download');
}

async function shareVaultBackup() {
    const { filename, blob, jsonText } = buildVaultBackupObject();

    if (isNativeCapacitor()) {
        const res = await shareFileNative({
            filename,
            data: jsonText,
            isBase64: false,
            title: 'THALAM Backup',
            text: `Backup THALAM (${backendNeurons.length} lavagne)`,
            dialogTitle: 'Condividi backup THALAM'
        });
        if (res.ok) {
            await markBackupCompleted();
            showToast('✓ Backup condiviso');
            return;
        }
        if (res.aborted) return;
        // Fallback al salvataggio locale nativo se lo share sheet non è disponibile
        await exportVaultBackup();
        return;
    }

    try {
        const file = new File([blob], filename, { type: 'application/json' });
        if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
            await navigator.share({
                title: 'THALAM Backup',
                text: `Backup THALAM (${backendNeurons.length} lavagne)`,
                files: [file]
            });
            await markBackupCompleted();
            showToast('✓ Backup condiviso');
            return;
        }
    } catch (err) {
        if (err && err.name === 'AbortError') return;
    }
    // Fallback automatico al download su browser desktop / senza Web Share API file
    triggerBlobDownload(blob, filename);
    await markBackupCompleted();
    showToast('✓ Backup scaricato (condivisione non supportata su questo browser)');
}

async function maybeRunWeeklyAutoBackup() {
    if (!isNativeCapacitor() || !appState.autoBackupEnabled) return;
    if (!hasMeaningfulVaultContent(backendNeurons)) return;
    if (lastBackupTimestamp && (Date.now() - lastBackupTimestamp) < BACKUP_REMINDER_MS) return;

    try {
        const { jsonText } = buildVaultBackupObject();
        const autoFilename = `THALAM_auto_backup_${new Date().toISOString().slice(0, 10)}.json`;
        const res = await saveSilentBackupNative({
            filename: autoFilename,
            data: jsonText
        });
        if (res && res.ok) {
            await markBackupCompleted();
            if (res.mode === 'documents') {
                showToast('✓ Auto-backup salvato in Documents/THALAM');
            } else {
                showToast('✓ Auto-backup salvato in cartella app THALAM');
            }
        }
    } catch (err) {
        console.warn('[THALAM] Weekly auto-backup skipped:', err);
    }
}

function isElementOpen(id) {
    const el = document.getElementById(id);
    return Boolean(el && !el.classList.contains('hidden'));
}

function handleNativeBackButton() {
    // 1. Chiudi eventuali modali, drawer o popover aperti
    if (isElementOpen('subarea-quick-popover')) {
        closeSubareaQuickPopover();
        return;
    }
    if (isElementOpen('pdf-import-modal')) {
        closePdfImportModal();
        return;
    }
    if (isElementOpen('import-backup-modal')) {
        closeImportBackupModal();
        return;
    }
    if (isElementOpen('settings-modal')) {
        closeSettingsModal();
        return;
    }
    if (isElementOpen('ocr-preview-modal')) {
        const closeOcrBtn = document.getElementById('btn-close-ocr-modal');
        if (closeOcrBtn) closeOcrBtn.click();
        else document.getElementById('ocr-preview-modal')?.classList.add('hidden');
        return;
    }
    if (isElementOpen('archive-drawer')) {
        toggleArchiveDrawer(false);
        return;
    }
    if (isElementOpen('synapse-picker-popover')) {
        toggleSynapsePicker(null, false);
        return;
    }
    if (isElementOpen('color-picker-popover') || isElementOpen('paper-theme-popover')) {
        closeBoardPopovers();
        return;
    }
    if (isElementOpen('search-results-popover')) {
        closeSearchPalette();
        return;
    }
    if (splitRefCtrl && splitRefCtrl.isOpen()) {
        splitRefCtrl.close();
        return;
    }
    if (isRenamingInline) {
        commitInlineRename();
        return;
    }

    // 2. Se in modalità Zen, esci dalla modalità Zen
    if (appState.activeView === 'board' && appState.zenMode) {
        setZenMode(false);
        return;
    }

    // 3. Se dentro una lavagna, torna alla vista 3D
    if (appState.activeView === 'board') {
        switchView('brain');
        return;
    }

    // 4. Se la vista CORTEX è aperta sulla home, chiudila tornando al 3D
    if (appState.cortexOpen) {
        toggleCortexView(false);
        return;
    }

    // 5. Già nella home 3D: esci dall'app
    exitNativeApp();
}

function setupNativeBackButton() {
    if (!isNativeCapacitor()) return;
    registerNativeBackButton(() => {
        handleNativeBackButton();
    });
}

// ----------------------------------------------------------------------------
// IMPORTAZIONE LAVAGNE DA FILE PDF (PATCH B.1 — PDF.JS CLIENT-SIDE)
// ----------------------------------------------------------------------------
function populatePdfImportSubareaSelect(lobeKey, preselectId = null) {
    const subSel = document.getElementById('pdf-import-subarea');
    if (!subSel) return;
    const list = getSubareasForLobe(lobeKey);
    subSel.innerHTML = `<option value="">Generale</option>` + list.map((s) =>
        `<option value="${escapeHTML(s.id)}">${escapeHTML(s.name)}</option>`
    ).join('');
    if (preselectId && list.some((s) => s.id === preselectId)) {
        subSel.value = preselectId;
    } else {
        subSel.value = '';
    }
}

function getSelectedPdfPagesFromModal() {
    if (!pdfImportSession) return [];
    const total = pdfImportSession.numPages || 0;
    if (pdfImportSession.mode === 'all') {
        return Array.from({ length: total }, (_, i) => i + 1);
    }
    if (pdfImportSession.mode === 'range') {
        const rangeInput = document.getElementById('pdf-range-input');
        const parsed = parsePageRangeExpression(rangeInput ? rangeInput.value : '', total);
        return parsed.pages;
    }
    return Array.from(pdfImportSession.pickedPages).sort((a, b) => a - b);
}

function updatePdfImportSelectionSummary() {
    const infoEl = document.getElementById('pdf-import-selection-info');
    const hintEl = document.getElementById('pdf-range-hint');
    const confirmBtn = document.getElementById('btn-pdf-import-confirm');
    if (!pdfImportSession) return;

    const total = pdfImportSession.numPages || 0;
    const pages = getSelectedPdfPagesFromModal();
    if (infoEl) {
        infoEl.textContent = pages.length === 1
            ? `1 pagina selezionata (su ${total})`
            : `${pages.length} pagine selezionate (su ${total})`;
    }
    if (hintEl && pdfImportSession.mode === 'range') {
        const rangeInput = document.getElementById('pdf-range-input');
        const parsed = parsePageRangeExpression(rangeInput ? rangeInput.value : '', total);
        if (parsed.invalid && rangeInput && rangeInput.value.trim()) {
            hintEl.textContent = `Alcuni numeri sono fuori intervallo (1–${total}) o non validi.`;
            hintEl.className = 'text-10 text-amber-300';
        } else {
            hintEl.textContent = `Intervallo valido da 1 a ${total} (es. 1-${Math.min(5, total)}).`;
            hintEl.className = 'text-10 text-slate-400';
        }
    }
    if (confirmBtn && !pdfImportSession.importing) {
        confirmBtn.disabled = pages.length === 0;
        confirmBtn.style.opacity = pages.length === 0 ? '0.45' : '';
    }
}

function setPdfImportMode(mode) {
    if (!pdfImportSession) return;
    pdfImportSession.mode = mode;
    document.querySelectorAll('.pdf-mode-tab').forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.pdfMode === mode);
    });
    const rangeBox = document.getElementById('pdf-range-box');
    const pickBox = document.getElementById('pdf-pick-box');
    if (rangeBox) rangeBox.classList.toggle('hidden', mode !== 'range');
    if (pickBox) pickBox.classList.toggle('hidden', mode !== 'pick');
    updatePdfImportSelectionSummary();

    if (mode === 'pick' && !pdfImportSession.thumbsLoaded && pdfImportSession.numPages <= 24) {
        loadPdfModalThumbnails(pdfImportSession);
    }
}

async function loadPdfModalThumbnails(session) {
    if (!session || session.thumbsLoaded) return;
    session.thumbsLoaded = true;
    const grid = document.getElementById('pdf-pages-grid');
    if (!grid) return;

    for (let p = 1; p <= session.numPages; p++) {
        if (pdfImportSession !== session || session.aborted) return;
        const imgEl = grid.querySelector(`img[data-thumb-page="${p}"]`);
        if (!imgEl) continue;
        try {
            const url = await renderPdfPageThumbnail(session.pdfDoc, p, 110);
            if (pdfImportSession !== session || session.aborted) return;
            imgEl.src = url;
            imgEl.classList.remove('hidden');
        } catch {
            // mantieni il badge numerico se una miniatura fallisce
        }
    }
}

function renderPdfPickGrid(session) {
    const grid = document.getElementById('pdf-pages-grid');
    if (!grid || !session) return;
    const showThumbs = session.numPages <= 24;
    let html = '';
    for (let p = 1; p <= session.numPages; p++) {
        const selected = session.pickedPages.has(p);
        html += `
            <button type="button" data-pick-page="${p}" class="pdf-page-chip ${selected ? 'is-selected' : ''}">
                ${showThumbs ? `<img data-thumb-page="${p}" alt="Pag. ${p}" class="pdf-page-thumb hidden">` : ''}
                <span>Pag. ${p}</span>
            </button>
        `;
    }
    grid.innerHTML = html;
    grid.querySelectorAll('[data-pick-page]').forEach((btn) => {
        btn.addEventListener('click', () => {
            if (!pdfImportSession || pdfImportSession.importing) return;
            const pageNum = parseInt(btn.dataset.pickPage, 10);
            if (pdfImportSession.pickedPages.has(pageNum)) {
                pdfImportSession.pickedPages.delete(pageNum);
                btn.classList.remove('is-selected');
            } else {
                pdfImportSession.pickedPages.add(pageNum);
                btn.classList.add('is-selected');
            }
            updatePdfImportSelectionSummary();
        });
    });
}

function triggerPdfImportPicker({ lobeKey = null, subareaId = null } = {}) {
    pdfImportDefaults = {
        lobeKey: LOBE_ORDER.includes(lobeKey) ? lobeKey : (appState.isolatedLobe || null),
        subareaId: subareaId || null
    };
    const inp = document.getElementById('pdf-import-input');
    if (!inp) return;
    inp.value = '';
    inp.click();
}

function closePdfImportModal() {
    const session = pdfImportSession;
    pdfImportSession = null;
    if (session) {
        session.aborted = true;
        if (session.abortCtrl) {
            try { session.abortCtrl.abort(); } catch {}
        }
        if (typeof session.cleanup === 'function') {
            session.cleanup();
        }
    }
    const modal = document.getElementById('pdf-import-modal');
    if (modal) modal.classList.add('hidden');
}

async function openPdfImportModalFromFile(file) {
    if (!file) return;
    if (!/\.pdf$/i.test(file.name || '') && file.type && file.type !== 'application/pdf') {
        showToast('Seleziona un file PDF valido (.pdf)');
        return;
    }

    showToast('Lettura PDF in corso...');
    let docHandle = null;
    try {
        docHandle = await openPdfDocument(file);
    } catch (err) {
        console.error('Errore apertura PDF:', err);
        showToast('Impossibile leggere questo PDF');
        return;
    }

    if (!docHandle || docHandle.numPages <= 0) {
        if (docHandle) await docHandle.cleanup();
        showToast('Il file PDF non contiene pagine');
        return;
    }

    closePdfImportModal();
    toggleArchiveDrawer(false);

    const session = {
        ...docHandle,
        mode: 'all',
        renderMode: 'vector', // 'vector' | 'raster-transparent'
        whiteThreshold: 220,
        previewRawImageData: null,
        pickedPages: new Set(Array.from({ length: docHandle.numPages }, (_, i) => i + 1)),
        thumbsLoaded: false,
        importing: false,
        aborted: false,
        abortCtrl: null
    };
    pdfImportSession = session;

    const modal = document.getElementById('pdf-import-modal');
    const nameEl = document.getElementById('pdf-import-filename');
    const titleInp = document.getElementById('pdf-import-title');
    const lobeSel = document.getElementById('pdf-import-lobe');
    const rangeInp = document.getElementById('pdf-range-input');
    const progressBox = document.getElementById('pdf-progress-box');
    const progressFill = document.getElementById('pdf-progress-fill');
    const confirmBtn = document.getElementById('btn-pdf-import-confirm');
    const adaptDarkChk = document.getElementById('pdf-adapt-dark-ink');
    const thrSlider = document.getElementById('pdf-white-threshold');
    const thrVal = document.getElementById('pdf-white-threshold-val');
    const previewStage = document.getElementById('pdf-preview-stage');

    const isDarkPaper = appState.paperTheme === 'obsidian' || appState.paperTheme === 'slate';
    if (nameEl) nameEl.textContent = `${docHandle.fileName} · ${docHandle.numPages} ${docHandle.numPages === 1 ? 'pagina' : 'pagine'}`;
    if (titleInp) titleInp.value = docHandle.defaultTitle;
    if (rangeInp) rangeInp.value = `1-${Math.min(10, docHandle.numPages)}`;
    if (adaptDarkChk) adaptDarkChk.checked = isDarkPaper;
    if (thrSlider) thrSlider.value = '220';
    if (thrVal) thrVal.textContent = '220';
    if (previewStage) previewStage.classList.toggle('is-light-grid', !isDarkPaper);

    if (lobeSel) {
        lobeSel.innerHTML = LOBE_ORDER.map((k) =>
            `<option value="${k}">${escapeHTML(getLobeDisplayLabel(k))}</option>`
        ).join('');
        const defaultLobe = (pdfImportDefaults.lobeKey && LOBE_ORDER.includes(pdfImportDefaults.lobeKey))
            ? pdfImportDefaults.lobeKey
            : (appState.isolatedLobe && LOBE_ORDER.includes(appState.isolatedLobe) ? appState.isolatedLobe : 'CORTEX_FRONTAL');
        lobeSel.value = defaultLobe;

        let defaultSub = pdfImportDefaults.subareaId;
        if (!defaultSub && appState.isolatedLobe === defaultLobe && appState.archiveSubareaFilter && appState.archiveSubareaFilter !== 'ALL' && appState.archiveSubareaFilter !== '__NONE__') {
            defaultSub = appState.archiveSubareaFilter;
        }
        populatePdfImportSubareaSelect(defaultLobe, defaultSub);
    }

    if (progressBox) progressBox.classList.add('hidden');
    if (progressFill) progressFill.style.width = '0%';
    if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Importa';
        confirmBtn.style.opacity = '';
    }

    renderPdfPickGrid(session);
    setPdfImportRenderMode('vector');
    setPdfImportMode('all');

    if (modal) modal.classList.remove('hidden');

    // Carica in background il raw ImageData di pag. 1 per anteprima live a 60fps dello slider soglia
    capturePdfPageRawImageData(session.pdfDoc, 1, 320).then((rawData) => {
        if (pdfImportSession !== session || session.aborted) return;
        session.previewRawImageData = rawData;
        updatePdfWhiteRemovalPreview();
    }).catch(() => {});
}

function updatePdfWhiteRemovalPreview() {
    const session = pdfImportSession;
    const canvasEl = document.getElementById('pdf-preview-canvas');
    const thrSlider = document.getElementById('pdf-white-threshold');
    const thrVal = document.getElementById('pdf-white-threshold-val');
    const adaptDarkChk = document.getElementById('pdf-adapt-dark-ink');

    const thr = thrSlider ? (parseInt(thrSlider.value, 10) || 220) : 220;
    if (thrVal) thrVal.textContent = String(thr);
    if (session) session.whiteThreshold = thr;

    if (!session || !session.previewRawImageData || !canvasEl) return;
    renderTransparentPreviewToCanvas(session.previewRawImageData, canvasEl, {
        whiteThreshold: thr,
        adaptDarkInk: adaptDarkChk ? Boolean(adaptDarkChk.checked) : false,
        stripEdgeBorderPx: 2
    });
}

function setPdfImportRenderMode(renderMode) {
    const next = renderMode === 'raster-transparent' ? 'raster-transparent' : 'vector';
    if (pdfImportSession) pdfImportSession.renderMode = next;
    document.querySelectorAll('[data-pdf-render-mode]').forEach((btn) => {
        const active = btn.dataset.pdfRenderMode === next;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
    const footerHint = document.getElementById('pdf-import-footer-hint');
    if (footerHint) {
        footerHint.textContent = next === 'vector'
            ? 'Estrazione vettoriale modificabile · fallback PNG trasparente se PDF immagine'
            : 'PNG trasparente lossless · rimozione bianco/grigio con soglia regolabile';
    }
}

async function executePdfImport() {
    const session = pdfImportSession;
    if (!session || session.importing) return;

    const pages = getSelectedPdfPagesFromModal();
    if (pages.length === 0) {
        showToast('Seleziona almeno una pagina PDF');
        return;
    }

    const titleInp = document.getElementById('pdf-import-title');
    const lobeSel = document.getElementById('pdf-import-lobe');
    const subSel = document.getElementById('pdf-import-subarea');
    const adaptDarkChk = document.getElementById('pdf-adapt-dark-ink');
    const thrSlider = document.getElementById('pdf-white-threshold');
    const progressBox = document.getElementById('pdf-progress-box');
    const progressLbl = document.getElementById('pdf-progress-label');
    const progressSize = document.getElementById('pdf-progress-size');
    const progressFill = document.getElementById('pdf-progress-fill');
    const confirmBtn = document.getElementById('btn-pdf-import-confirm');

    const boardTitle = (titleInp ? titleInp.value.trim() : '') || session.defaultTitle || `PDF_${backendNeurons.length + 1}`;
    const lobe = (lobeSel && LOBE_ORDER.includes(lobeSel.value)) ? lobeSel.value : 'CORTEX_FRONTAL';
    const rawSubId = subSel ? subSel.value : '';
    const subareaId = rawSubId && getSubareasForLobe(lobe).some((s) => s.id === rawSubId) ? rawSubId : null;
    const renderMode = session.renderMode === 'raster-transparent' ? 'raster-transparent' : 'vector';
    const adaptDarkInk = adaptDarkChk ? Boolean(adaptDarkChk.checked) : false;
    const whiteThreshold = thrSlider ? (parseInt(thrSlider.value, 10) || 220) : 220;

    session.importing = true;
    session.abortCtrl = new AbortController();
    if (progressBox) progressBox.classList.remove('hidden');
    if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Importazione...';
    }

    try {
        const result = await importPdfPagesToBoard(session.pdfDoc, pages, {
            mode: renderMode,
            maxPixelWidth: 1160,
            maxPixelHeight: 1800,
            displayWidth: 720,
            pageGap: 36,
            whiteThreshold,
            adaptDarkInk,
            signal: session.abortCtrl.signal,
            onProgress: ({ current, total, pageNum, totalBytes, strokeCount, cardCount }) => {
                const pct = Math.round(((current - 1) / Math.max(1, total)) * 100);
                if (progressLbl) {
                    progressLbl.textContent = renderMode === 'vector'
                        ? `Estrazione pag. ${current}/${total} (PDF #${pageNum}) — ${strokeCount} tratti · ${cardCount} testi`
                        : `Pulizia sfondo pag. ${current}/${total} (PDF #${pageNum})...`;
                }
                if (progressSize) progressSize.textContent = formatBytes(totalBytes);
                if (progressFill) progressFill.style.width = `${pct}%`;
            }
        });

        if (pdfImportSession !== session || session.aborted) return;

        if (progressFill) progressFill.style.width = '100%';
        if (progressSize) progressSize.textContent = formatBytes(result.totalBytes);
        if (progressLbl) progressLbl.textContent = 'Salvataggio lavagna nel Vault...';

        const newMem = {
            id: 'mem_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
            title: boardTitle,
            lobe,
            subareaId,
            node_code: null,
            timestamp: new Date().toISOString(),
            linked_neurons: [],
            strokes: result.strokes || [],
            cards: result.cards || [],
            images: result.images || [],
            viewport: result.initialViewport
        };

        backendNeurons.push(newMem);
        await ThalamDB.putNeuron(newMem);
        syncConnectomeAndViews();
        updateBackupReminderUI();

        closePdfImportModal();
        if (appState.cortexOpen) toggleCortexView(false);
        openExistingNeuron(newMem, newMem._mappedNodeCode || 'NODE', true);

        if (renderMode === 'vector') {
            if (result.fallbackRasterPages > 0 && newMem.strokes.length === 0) {
                showToast('PDF basato su immagine: applicata rimozione sfondo bianco');
            } else if (result.fallbackRasterPages > 0) {
                showToast(`PDF misto: ${newMem.strokes.length} tratti + ${result.fallbackRasterPages} pag. senza sfondo bianco`);
            } else {
                const parts = [];
                if (newMem.strokes.length) parts.push(`${newMem.strokes.length} tratti`);
                if (newMem.cards.length) parts.push(`${newMem.cards.length} testi`);
                showToast(`✓ PDF vettoriale importato (${parts.join(' · ') || 'pronto'})`);
            }
        } else {
            showToast(`✓ PDF trasparente (${newMem.images.length} pag. · ${formatBytes(result.totalBytes)})`);
        }
    } catch (err) {
        if (err && err.name === 'AbortError') {
            showToast('Importazione PDF annullata');
            return;
        }
        console.error('Errore importazione PDF:', err);
        showToast('Errore durante l\'importazione del PDF');
        if (pdfImportSession === session) {
            session.importing = false;
            if (confirmBtn) {
                confirmBtn.disabled = false;
                confirmBtn.textContent = 'Importa';
            }
        }
    }
}

function closeImportBackupModal() {
    pendingBackupImport = null;
    const modal = document.getElementById('import-backup-modal');
    if (modal) modal.classList.add('hidden');
}

function openImportBackupModal(parsed, list, filename) {
    pendingBackupImport = { parsed, list, filename };
    const modal = document.getElementById('import-backup-modal');
    const summaryEl = document.getElementById('import-backup-summary');
    if (!modal || !summaryEl) return;

    const existingIds = new Set(backendNeurons.map((n) => n.id));
    let newCount = 0;
    let existingCount = 0;
    for (const n of list) {
        if (!n || !n.id || !n.title) continue;
        if (existingIds.has(n.id)) existingCount++;
        else newCount++;
    }

    summaryEl.textContent =
        `File "${filename}": ${newCount + existingCount} lavagne trovate (${newCount} nuove, ${existingCount} già presenti sul dispositivo).`;
    modal.classList.remove('hidden');
}

async function executeBackupImport(mode) {
    if (!pendingBackupImport) return;
    const { parsed, list } = pendingBackupImport;
    closeImportBackupModal();

    try {
        let toastMsg = '';
        if (mode === 'replace') {
            await ThalamDB.clearNeurons();
            let count = 0;
            for (const n of list) {
                if (n && n.id && n.title) {
                    await ThalamDB.putNeuron(n);
                    count++;
                }
            }
            toastMsg = `✓ Ripristinate ${count} lavagne`;
        } else {
            const merged = mergeBackupNeurons(backendNeurons, list);
            for (const n of merged.toWrite) {
                await ThalamDB.putNeuron(n);
            }
            const parts = [];
            if (merged.added > 0) parts.push(`+${merged.added} nuove`);
            if (merged.updated > 0) parts.push(`${merged.updated} aggiornate`);
            if (merged.conflicts > 0) parts.push(`${merged.conflicts} copie conflitto`);
            toastMsg = parts.length > 0
                ? `✓ Backup unito: ${parts.join(', ')}`
                : '✓ Nessuna nuova modifica da unire';
        }

        if (parsed.lobeSubtitles) {
            LOBE_ORDER.forEach((k) => {
                if (parsed.lobeSubtitles[k]) LOBE_CONFIG[k].subtitle = parsed.lobeSubtitles[k];
            });
            await persistLobeSubtitles();
            syncLobeSelectOptions();
        }
        if (parsed.subareas && typeof parsed.subareas === 'object') {
            appState.subareas = mode === 'replace'
                ? normalizeSubareasMap(parsed.subareas)
                : mergeSubareasMaps(appState.subareas, parsed.subareas);
            await persistSubareas();
        }
        if (Array.isArray(parsed.customPalette) && parsed.customPalette.length > 0) {
            appState.customPalette = parsed.customPalette.slice(0, 10);
            if (boardCtrl) boardCtrl.setCustomPalette(appState.customPalette);
            await ThalamDB.setMeta('custom_palette', appState.customPalette);
        }
        if (parsed.boardPrefs) {
            if (parsed.boardPrefs.paperTheme && PAPER_THEMES[parsed.boardPrefs.paperTheme]) {
                setPaperTheme(parsed.boardPrefs.paperTheme, false);
            }
            if (parsed.boardPrefs.gridStyle) setGridStyle(parsed.boardPrefs.gridStyle, false);
            if (parsed.boardPrefs.inputMode) setInputMode(parsed.boardPrefs.inputMode, false);
            if (parsed.boardPrefs.dockSide) setDockSide(parsed.boardPrefs.dockSide, false);
            if (parsed.boardPrefs.snapDelayMs) {
                appState.snapDelayMs = parsed.boardPrefs.snapDelayMs;
                if (boardCtrl) boardCtrl.setSnapDelay(appState.snapDelayMs);
            }
            if ('isolatedLobe' in parsed.boardPrefs) {
                setIsolatedLobe(parsed.boardPrefs.isolatedLobe, { persist: false, silent: true });
            }
            if (parsed.boardPrefs.preferredFontFamily) {
                appState.preferredFontFamily = parsed.boardPrefs.preferredFontFamily;
            }
            if (parsed.boardPrefs.preferredTextColor) {
                appState.preferredTextColor = parsed.boardPrefs.preferredTextColor;
            }
            if (boardCtrl) {
                boardCtrl.setTextPrefs({
                    fontFamily: appState.preferredFontFamily,
                    textColor: appState.preferredTextColor
                });
            }
            await persistBoardPrefs();
        }

        await ThalamDB.flushNativeMirrorNow();
        backendNeurons = await ThalamDB.getAllNeurons();
        rebuildSynapsesFromNeurons();
        syncConnectomeAndViews();
        updateBackupReminderUI();
        if (backendNeurons.length > 0) {
            const targetMem = backendNeurons.find((n) => n.id === appState.activeNeuronId) || backendNeurons[0];
            openExistingNeuron(targetMem, targetMem._mappedNodeCode || 'NODE', false);
        }
        showToast(toastMsg);
    } catch (err) {
        console.error(err);
        showToast('Errore durante il ripristino del backup');
    }
}

async function importVaultBackup(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
        const parsed = JSON.parse(await file.text());
        const list = Array.isArray(parsed) ? parsed : (parsed.neurons || []);
        if (!Array.isArray(list)) {
            alert('File backup non valido.');
            return;
        }
        openImportBackupModal(parsed, list, file.name);
    } catch {
        alert('File backup non valido.');
    } finally {
        e.target.value = '';
    }
}

// ----------------------------------------------------------------------------
// AGGIORNAMENTI ZERO-WIPE & STATO MEMORIA PERSISTENTE
// ----------------------------------------------------------------------------
function showSwUpdateBanner() {
    const banner = document.getElementById('sw-update-banner');
    if (banner) banner.classList.remove('hidden');
}

function hideSwUpdateBanner() {
    const banner = document.getElementById('sw-update-banner');
    if (banner) banner.classList.add('hidden');
}

async function refreshStorageInfoUI() {
    const badge = document.getElementById('storage-persist-badge');
    const estLbl = document.getElementById('storage-estimate-label');

    if (isNativeCapacitor()) {
        const nativeStat = await getNativeVaultStat();
        if (badge) {
            badge.textContent = nativeStat ? 'Nativo (Data)' : 'Nativo';
            badge.classList.add('is-protected');
        }
        if (estLbl) {
            if (nativeStat && Number.isFinite(Number(nativeStat.size))) {
                estLbl.textContent = `${formatBytes(nativeStat.size)} (thalam-vault.json)`;
            } else {
                estLbl.textContent = 'Filesystem Android (Data)';
            }
        }
        return;
    }

    if (badge) {
        if (navigator.storage && navigator.storage.persisted) {
            try {
                const isPersisted = await navigator.storage.persisted();
                badge.textContent = isPersisted ? 'Protetta' : 'Standard';
                badge.classList.toggle('is-protected', isPersisted);
            } catch {
                badge.textContent = 'Standard';
                badge.classList.remove('is-protected');
            }
        } else {
            badge.textContent = 'Standard';
            badge.classList.remove('is-protected');
        }
    }

    if (estLbl) {
        if (navigator.storage && navigator.storage.estimate) {
            try {
                const est = await navigator.storage.estimate();
                const used = formatBytes(est.usage || 0);
                const quota = formatBytes(est.quota || 0);
                estLbl.textContent = `${used} / ${quota}`;
            } catch {
                estLbl.textContent = 'Non disponibile';
            }
        } else {
            estLbl.textContent = 'Non disponibile';
        }
    }
}

async function forceAppUpdateWithoutDataLoss() {
    const btn = document.getElementById('btn-force-app-update');
    if (btn) btn.disabled = true;
    showToast('Aggiornamento cache app (dati al sicuro)...');

    try {
        if (isNativeCapacitor()) {
            await ThalamDB.flushNativeMirrorNow();
            await cleanupServiceWorkerOnNative();
            return;
        }

        // Cancella ESCLUSIVAMENTE Cache Storage (window.caches) — NON tocca mai IndexedDB
        if ('caches' in window && window.caches) {
            const cacheKeys = await window.caches.keys();
            await Promise.all(cacheKeys.map((k) => window.caches.delete(k)));
        }

        if (swRegistration) {
            await swRegistration.update().catch(() => {});
            if (swRegistration.waiting) {
                swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
            }
        } else if ('serviceWorker' in navigator) {
            const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
            if (reg) {
                await reg.update().catch(() => {});
                if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
            }
        }
    } catch (err) {
        console.warn('Errore durante il force update cache:', err);
    } finally {
        setTimeout(() => window.location.reload(), 250);
    }
}

function registerServiceWorkerWithUpdates() {
    if (isNativeCapacitor()) {
        // Nell'APK nativo gli asset sono locali: rimuovi eventuali SW residui e non registrarne di nuovi
        cleanupServiceWorkerOnNative();
        return;
    }

    if (!('serviceWorker' in navigator)) return;

    navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (swReloading) return;
        swReloading = true;
        window.location.reload();
    });

    navigator.serviceWorker.register('./sw.js').then((reg) => {
        swRegistration = reg;
        if (reg.waiting && navigator.serviceWorker.controller) {
            showSwUpdateBanner();
        }
        reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
                if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                    showSwUpdateBanner();
                }
            });
        });
    }).catch(() => {});
}

// ----------------------------------------------------------------------------
// VISTA CORTEX (CORSIE LOBARI TRASCINABILI)
// ----------------------------------------------------------------------------
function updateCortexLayoutSpacing() {
    const cortexView = document.getElementById('cortex-matrix-view');
    const headerEl = document.getElementById('main-stage-header');
    const footerEl = document.getElementById('main-stage-footer');
    const brainBadge = document.getElementById('brain-isolated-badge');
    if (!headerEl) return;

    const headerBottom = Math.ceil(headerEl.offsetHeight);
    if (brainBadge) {
        brainBadge.style.top = `${headerBottom + 8}px`;
    }

    if (!cortexView || !footerEl) return;
    const badgeExtra = (brainBadge && !brainBadge.classList.contains('hidden'))
        ? (brainBadge.offsetHeight + 10)
        : 0;
    const topPad = Math.max(72, Math.ceil(headerBottom + 10 + badgeExtra));
    const bottomPad = Math.max(68, Math.ceil(footerEl.offsetHeight + 12));
    cortexView.style.paddingTop = `${topPad}px`;
    cortexView.style.paddingBottom = `${bottomPad}px`;
}

function toggleCortexView(forceState) {
    const nextState = typeof forceState === 'boolean' ? forceState : !appState.cortexOpen;
    appState.cortexOpen = nextState;

    const canvasWrap = document.getElementById('vault-3d-container');
    const cortexView = document.getElementById('cortex-matrix-view');
    const btn = document.getElementById('cortex-toggle-btn');
    const btnDot = document.getElementById('cortex-btn-dot');
    const spineControls = document.getElementById('spine-controls-pill');
    const edgeTab = document.getElementById('board-edge-tab');

    if (nextState) {
        if (brainEngine) brainEngine.hideTooltip();
        canvasWrap.classList.add('cortex-dimmed');
        cortexView.classList.remove('cortex-hidden');
        btn.classList.add('border-45', 'bg-glass-15');
        btnDot.style.background = '#34d399';
        btnDot.style.boxShadow = '0 0 10px #34d399';
        if (spineControls) spineControls.classList.add('hidden');
        if (edgeTab) edgeTab.classList.add('hidden');
        renderCortexLanes();
        requestAnimationFrame(updateCortexLayoutSpacing);
    } else {
        closeSubareaQuickPopover();
        canvasWrap.classList.remove('cortex-dimmed');
        cortexView.classList.add('cortex-hidden');
        btn.classList.remove('border-45', 'bg-glass-15');
        btnDot.style.background = '#38bdf8';
        btnDot.style.boxShadow = '0 0 8px #38bdf8';
        if (spineControls) spineControls.classList.remove('hidden');
        if (edgeTab) edgeTab.classList.remove('hidden');
    }
}

let activeDragMemId = null;
let activeDragMoved = false;
let dragStartPos = { x: 0, y: 0 };
let dragFollowerEl = null;

function createDragFollower(title, hexColor) {
    removeDragFollower();
    const el = document.createElement('div');
    el.style.cssText = `
        position: fixed; left: 0; top: 0; z-index: 99999; pointer-events: none;
        padding: 7px 13px; border-radius: 12px; background: rgba(8, 12, 22, 0.95);
        border: 1px solid ${hexColor};
        box-shadow: 0 10px 26px rgba(0, 0, 0, 0.85), 0 0 18px -4px ${hexColor};
        color: #ffffff; font-size: 11px; font-weight: 600;
        display: flex; align-items: center; gap: 8px; will-change: transform;
    `;
    el.innerHTML = `
        <span class="follower-dot" style="width:8px;height:8px;border-radius:50%;background:${hexColor};box-shadow:0 0 8px ${hexColor};flex-shrink:0;"></span>
        <span style="max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHTML(title)}</span>
    `;
    document.body.appendChild(el);
    dragFollowerEl = el;
    document.body.style.cursor = 'grabbing';
}

function updateDragFollowerColor(hexColor) {
    if (!dragFollowerEl) return;
    dragFollowerEl.style.borderColor = hexColor;
    dragFollowerEl.style.boxShadow = `0 10px 26px rgba(0, 0, 0, 0.85), 0 0 18px -4px ${hexColor}`;
    const dot = dragFollowerEl.querySelector('.follower-dot');
    if (dot) {
        dot.style.background = hexColor;
        dot.style.boxShadow = `0 0 8px ${hexColor}`;
    }
}

function removeDragFollower() {
    if (dragFollowerEl) {
        dragFollowerEl.remove();
        dragFollowerEl = null;
    }
    document.body.style.cursor = '';
}

function syncLobeSelectOptions() {
    const sel = document.getElementById('active-lobe-select');
    if (!sel) return;
    Array.from(sel.options).forEach((opt) => {
        const cfg = LOBE_CONFIG[opt.value];
        if (cfg) opt.textContent = `${cfg.name} (${cfg.subtitle})`;
    });
}

function startInlineLobeSubtitleEdit(subEl, lobeKey, onDone) {
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 60;
    input.value = LOBE_CONFIG[lobeKey].subtitle;
    input.className = 'w-full bg-glass-8 border-30 rounded px-2 py-1 text-11 text-white focus-none select-text';
    subEl.replaceWith(input);
    input.focus();
    input.select();

    let finished = false;
    const finishEdit = async (save) => {
        if (finished) return;
        finished = true;
        const rawVal = save ? input.value.trim() : LOBE_CONFIG[lobeKey].subtitle;
        LOBE_CONFIG[lobeKey].subtitle = rawVal || DEFAULT_LOBE_CONFIG[lobeKey].subtitle;
        syncLobeSelectOptions();
        if (save) await persistLobeSubtitles();
        updateIsolatedLobeUI();
        renderArchiveList();
        const searchPop = document.getElementById('search-results-popover');
        if (searchPop && !searchPop.classList.contains('hidden')) {
            renderSearchLobeFilters();
            renderSearchIsolateBar();
            renderSearchResults();
        }
        if (onDone) onDone();
    };

    input.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); finishEdit(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finishEdit(false); }
    });
    input.addEventListener('blur', () => finishEdit(true));
}

let activeDropSubareaEl = null;
let activeDropSubareaTarget = null; // { lobeKey, subareaId }

function clearDropSubareaHighlight() {
    if (activeDropSubareaEl) {
        activeDropSubareaEl.classList.remove('is-drop-target');
        activeDropSubareaEl = null;
    }
    activeDropSubareaTarget = null;
}

function buildSubareasStripEl(lobeKey, allLobeItems, accentHex) {
    const strip = document.createElement('div');
    strip.className = 'cortex-subareas-strip';
    strip.style.setProperty('--pill-color', accentHex);

    const subareas = getSubareasForLobe(lobeKey);
    const activeFilter = appState.cortexSubareaFilter[lobeKey] || null;
    const validActive = activeFilter && subareas.some((s) => s.id === activeFilter) ? activeFilter : null;
    if (activeFilter !== validActive) {
        appState.cortexSubareaFilter[lobeKey] = validActive;
    }

    const counts = new Map();
    for (const mem of allLobeItems) {
        const sid = getEffectiveSubareaId(mem, lobeKey);
        if (sid) counts.set(sid, (counts.get(sid) || 0) + 1);
    }

    // Pillola "Tutte (N)"
    const allPill = document.createElement('button');
    allPill.type = 'button';
    allPill.className = `cortex-subarea-pill ${!validActive ? 'is-active' : ''}`;
    allPill.dataset.lobeDrop = lobeKey;
    allPill.dataset.subareaDrop = '';
    allPill.title = 'Mostra tutte le lavagne del lobo (o trascina qui per rimuovere la sotto-area)';
    allPill.innerHTML = `<span>Tutte</span><span class="subarea-pill-count">(${allLobeItems.length})</span>`;
    allPill.addEventListener('pointerdown', (e) => e.stopPropagation());
    allPill.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSubareaQuickPopover();
        appState.cortexSubareaFilter[lobeKey] = null;
        renderCortexLanes();
    });
    strip.appendChild(allPill);

    // Pillole per ciascuna sotto-area
    subareas.forEach((sub) => {
        const isActive = validActive === sub.id;
        const count = counts.get(sub.id) || 0;

        const pill = document.createElement('div');
        pill.className = `cortex-subarea-pill ${isActive ? 'is-active' : ''}`;
        pill.dataset.lobeDrop = lobeKey;
        pill.dataset.subareaDrop = sub.id;
        pill.title = `Filtra per "${sub.name}" (o trascina qui una lavagna)`;
        pill.innerHTML = `
            <span class="subarea-pill-name">${escapeHTML(sub.name)}</span>
            <span class="subarea-pill-count">(${count})</span>
            <button type="button" class="subarea-pill-action subarea-rename-btn" title="Rinomina sotto-area" aria-label="Rinomina ${escapeHTML(sub.name)}">✎</button>
            <button type="button" class="subarea-pill-action is-danger subarea-delete-btn" title="Elimina sotto-area" aria-label="Elimina ${escapeHTML(sub.name)}">✕</button>
        `;

        pill.addEventListener('pointerdown', (e) => e.stopPropagation());
        pill.addEventListener('click', (e) => {
            e.stopPropagation();
            if (e.target.closest('.subarea-pill-action') || e.target.closest('input')) return;
            closeSubareaQuickPopover();
            appState.cortexSubareaFilter[lobeKey] = isActive ? null : sub.id;
            renderCortexLanes();
        });

        const renameBtn = pill.querySelector('.subarea-rename-btn');
        renameBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
        renameBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const nameSpan = pill.querySelector('.subarea-pill-name');
            if (!nameSpan || pill.querySelector('.cortex-subarea-inline-input')) return;
            const inp = document.createElement('input');
            inp.type = 'text';
            inp.value = sub.name;
            inp.maxLength = 48;
            inp.className = 'cortex-subarea-inline-input';
            inp.style.width = `${Math.max(84, Math.min(150, sub.name.length * 8 + 20))}px`;
            nameSpan.replaceWith(inp);
            inp.focus();
            inp.select();

            let done = false;
            const finish = async (save) => {
                if (done) return;
                done = true;
                const nextVal = inp.value.trim();
                if (save && nextVal && nextVal !== sub.name) {
                    await renameSubarea(lobeKey, sub.id, nextVal);
                } else {
                    renderCortexLanes();
                }
            };
            inp.addEventListener('click', (ev) => ev.stopPropagation());
            inp.addEventListener('keydown', (ev) => {
                ev.stopPropagation();
                if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
                else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
            });
            inp.addEventListener('blur', () => finish(true));
        });

        const delBtn = pill.querySelector('.subarea-delete-btn');
        delBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
        delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (delBtn.dataset.confirm === '1') {
                deleteSubarea(lobeKey, sub.id);
            } else {
                delBtn.dataset.confirm = '1';
                delBtn.textContent = '?';
                delBtn.style.background = 'rgba(244, 63, 94, 0.35)';
                delBtn.style.color = '#fecdd3';
                setTimeout(() => {
                    if (delBtn.isConnected) {
                        delBtn.dataset.confirm = '';
                        delBtn.textContent = '✕';
                        delBtn.style.background = '';
                        delBtn.style.color = '';
                    }
                }, 2500);
            }
        });

        strip.appendChild(pill);
    });

    // Bottone "+" con input inline per creare una nuova sotto-area
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'cortex-subarea-add-btn';
    addBtn.title = `Crea una nuova sotto-area in ${LOBE_CONFIG[lobeKey]?.name || lobeKey}`;
    addBtn.textContent = '+';
    addBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    addBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSubareaQuickPopover();

        const form = document.createElement('div');
        form.className = 'cortex-subarea-inline-form';
        form.innerHTML = `
            <input type="text" maxlength="48" placeholder="Nuova sotto-area..." class="cortex-subarea-inline-input">
            <button type="button" class="cortex-subarea-inline-ok" title="Crea">✓</button>
        `;
        addBtn.replaceWith(form);
        const inp = form.querySelector('input');
        const okBtn = form.querySelector('button');
        inp.focus();

        let done = false;
        const finishCreate = async (save) => {
            if (done) return;
            done = true;
            const val = inp.value.trim();
            if (save && val) {
                const created = await createSubarea(lobeKey, val);
                if (created) {
                    appState.cortexSubareaFilter[lobeKey] = created.id;
                    renderCortexLanes();
                }
            } else {
                renderCortexLanes();
            }
        };

        okBtn.addEventListener('pointerdown', (ev) => ev.preventDefault());
        okBtn.addEventListener('click', (ev) => { ev.stopPropagation(); finishCreate(true); });
        inp.addEventListener('pointerdown', (ev) => ev.stopPropagation());
        inp.addEventListener('click', (ev) => ev.stopPropagation());
        inp.addEventListener('keydown', (ev) => {
            ev.stopPropagation();
            if (ev.key === 'Enter') { ev.preventDefault(); finishCreate(true); }
            else if (ev.key === 'Escape') { ev.preventDefault(); finishCreate(false); }
        });
        inp.addEventListener('blur', () => finishCreate(Boolean(inp.value.trim())));
    });
    strip.appendChild(addBtn);

    return strip;
}

function buildIsoBoardCard(mem, lobeKey, cfg) {
    const strokeCount = (mem.strokes || []).length;
    const imgCount = (mem.images || []).length;
    const synCount = (mem.linked_neurons || []).length;
    const isSelected = mem.id === appState.activeNeuronId;
    const cleanTitle = String(mem.title || 'Appunto').replace(/_/g, ' ');
    const textCards = (mem.cards || []).filter((c) => c.text && c.text.trim());
    const excerpt = textCards.length > 0
        ? textCards.map((c) => c.text.trim()).join(' · ').slice(0, 140)
        : 'Lavagna grafica a mano libera';
    const relTime = formatRelativeTime(getNeuronSortDate(mem));
    const subId = getEffectiveSubareaId(mem, lobeKey);
    const subName = getSubareaName(lobeKey, subId);

    const card = document.createElement('div');
    card.className = `cortex-iso-card ${isSelected ? 'ring-1-white' : ''}`;
    card.innerHTML = `
        <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
                <h4 class="text-sm font-semibold text-white leading-snug truncate">${escapeHTML(cleanTitle)}</h4>
                <div class="mt-1">
                    <button type="button" class="card-subarea-badge ${subName ? 'is-assigned' : ''}" style="--badge-color:${cfg.hex};" title="Tocca per cambiare sotto-area">
                        <span class="truncate">${subName ? escapeHTML(subName) : '+ Sotto-area'}</span>
                    </button>
                </div>
            </div>
            <div class="flex items-center gap-1 flex-shrink-0">
                <button type="button" class="dup-card-btn opacity-75 transition px-2 py-1 rounded-lg bg-glass-5 hover-bg text-slate-300 text-10 font-mono-code cursor-pointer flex items-center" title="Duplica lavagna" aria-label="Duplica lavagna">${ICON_DUPLICATE_XS}</button>
                <button type="button" class="delete-card-btn opacity-70 transition px-2 py-1 rounded-lg bg-glass-5 hover-del text-slate-400 text-10 font-mono-code cursor-pointer" title="Elimina lavagna">✕</button>
            </div>
        </div>
        <p class="cortex-iso-excerpt ${textCards.length === 0 ? 'text-slate-500' : ''}">${escapeHTML(excerpt)}</p>
        <div class="flex items-center justify-between gap-2 pt-2 border-t-10 text-10 font-mono-code text-slate-400">
            <div class="flex items-center gap-2-5 flex-wrap">
                <span class="flex items-center gap-1" title="Tratti">${ICON_PEN_XS}${strokeCount}</span>
                ${imgCount > 0 ? `<span class="flex items-center gap-1" title="Immagini">${ICON_IMAGE_XS}${imgCount}</span>` : ''}
                ${synCount > 0 ? `<span class="flex items-center gap-1 accent-text" title="Sinapsi">${ICON_BOLT_XS}${synCount}</span>` : ''}
            </div>
            <span class="text-slate-500 flex-shrink-0">${escapeHTML(relTime)}</span>
        </div>
    `;

    const subBadge = card.querySelector('.card-subarea-badge');
    if (subBadge) {
        subBadge.addEventListener('click', (e) => {
            e.stopPropagation();
            openSubareaQuickPopover(subBadge, mem);
        });
    }

    const dupBtn = card.querySelector('.dup-card-btn');
    if (dupBtn) {
        dupBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            duplicateNeuronById(mem.id);
        });
    }

    const delBtn = card.querySelector('.delete-card-btn');
    if (delBtn) {
        delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (delBtn.dataset.confirm === '1') {
                deleteNeuronById(mem.id);
            } else {
                delBtn.dataset.confirm = '1';
                delBtn.textContent = 'Elimina?';
                delBtn.classList.add('bg-rose-tint-30', 'text-rose-200', 'border-rose-40');
                setTimeout(() => {
                    if (delBtn.isConnected) {
                        delBtn.dataset.confirm = '';
                        delBtn.textContent = '✕';
                        delBtn.classList.remove('bg-rose-tint-30', 'text-rose-200', 'border-rose-40');
                    }
                }, 2500);
            }
        });
    }

    card.addEventListener('click', () => {
        openExistingNeuron(mem, mem._mappedNodeCode || mem.node_code || 'CORTEX', true);
    });

    return card;
}

function renderCortexIsolatedSpace(lobeKey) {
    const isoContainer = document.getElementById('cortex-isolated-view');
    if (!isoContainer || !LOBE_CONFIG[lobeKey]) return;

    const cfg = LOBE_CONFIG[lobeKey];
    const allItems = backendNeurons
        .filter((m) => getEffectiveLobe(m) === lobeKey)
        .sort((a, b) => getNeuronSortDate(b).localeCompare(getNeuronSortDate(a)));

    const subareas = getSubareasForLobe(lobeKey);
    const activeSubFilter = appState.cortexSubareaFilter[lobeKey] && subareas.some((s) => s.id === appState.cortexSubareaFilter[lobeKey])
        ? appState.cortexSubareaFilter[lobeKey]
        : null;
    const filteredItems = activeSubFilter
        ? allItems.filter((m) => getEffectiveSubareaId(m, lobeKey) === activeSubFilter)
        : allItems;

    const lobeCounts = {};
    LOBE_ORDER.forEach((k) => { lobeCounts[k] = 0; });
    backendNeurons.forEach((m) => {
        const k = getEffectiveLobe(m);
        lobeCounts[k] = (lobeCounts[k] || 0) + 1;
    });

    const otherLobesHtml = LOBE_ORDER.filter((k) => k !== lobeKey).map((k) => {
        const oCfg = LOBE_CONFIG[k];
        return `
            <button type="button" data-iso-jump="${k}" class="search-lobe-chip" style="--chip-color:${oCfg.hex};">
                <span class="search-lobe-chip-dot" style="background:${oCfg.hex};box-shadow:0 0 8px ${oCfg.hex};"></span>
                <span class="search-lobe-chip-label">${escapeHTML(getLobeDisplayLabel(k))}</span>
                <span class="search-lobe-chip-count">${lobeCounts[k] || 0}</span>
            </button>
        `;
    }).join('');

    const countLabel = allItems.length === 1 ? '1 lavagna' : `${allItems.length} lavagne`;
    const displayLabel = getLobeDisplayLabel(lobeKey);

    isoContainer.innerHTML = '';

    const headerEl = document.createElement('div');
    headerEl.className = 'cortex-iso-header';
    headerEl.style.setProperty('--iso-color', cfg.hex);
    headerEl.innerHTML = `
        <div class="cortex-iso-top-row">
            <div class="flex flex-wrap items-center gap-2-5 min-w-0">
                <button type="button" id="btn-cortex-iso-all" class="pill-icon-btn font-mono-code text-11 flex-shrink-0">
                    ${ICON_ARROW_LEFT_SM}
                    <span>Tutti i lobi</span>
                </button>
                <div class="flex items-center gap-2 min-w-0">
                    <span class="w-2-5 h-2-5 rounded-full flex-shrink-0" style="background:${cfg.hex};box-shadow:0 0 12px ${cfg.hex};"></span>
                    <div class="min-w-0">
                        <div class="flex items-center gap-2">
                            <h3 class="text-sm font-semibold text-white truncate">${escapeHTML(cfg.name)}</h3>
                            <span class="text-10 font-mono-code px-2 py-0-5 rounded bg-glass-10 text-slate-200 flex-shrink-0">${countLabel}</span>
                        </div>
                        <span class="iso-lobe-subtitle text-11 text-slate-400 hover-white cursor-pointer transition select-none block truncate" title="Tocca per rinominare questo ambiente">${escapeHTML(cfg.subtitle)} ✎</span>
                    </div>
                </div>
            </div>
            <div class="flex items-center gap-2 flex-shrink-0">
                <button type="button" id="btn-cortex-iso-pdf" title="Importa PDF come lavagna in questo lobo" class="pill-icon-btn font-mono-code text-11">+ PDF</button>
                <button type="button" id="btn-cortex-iso-new" class="liquid-btn px-3-5 py-2 rounded-xl text-xs font-mono-code font-semibold cursor-pointer">+ Nuova qui</button>
                <button type="button" id="btn-cortex-iso-3d" class="text-xs font-mono-code px-3 py-2 rounded-xl bg-glass-7 hover-bg text-slate-200 cursor-pointer">TORNA AL 3D ✕</button>
            </div>
        </div>
        <div class="cortex-iso-jumpbar">
            <span class="text-10 font-mono-code uppercase tracking-wider text-slate-500 mr-1">Altri ambienti:</span>
            ${otherLobesHtml}
        </div>
    `;

    // Aggiungi striscia sotto-aree dentro l'header del lobo espanso
    headerEl.appendChild(buildSubareasStripEl(lobeKey, allItems, cfg.hex));

    headerEl.querySelector('#btn-cortex-iso-all').addEventListener('click', () => setIsolatedLobe(null));
    headerEl.querySelector('#btn-cortex-iso-pdf').addEventListener('click', () => triggerPdfImportPicker({ lobeKey, subareaId: activeSubFilter }));
    headerEl.querySelector('#btn-cortex-iso-new').addEventListener('click', () => createNewBoardNote(lobeKey, null, null, true, activeSubFilter));
    headerEl.querySelector('#btn-cortex-iso-3d').addEventListener('click', () => toggleCortexView(false));
    const subEl = headerEl.querySelector('.iso-lobe-subtitle');
    if (subEl) {
        subEl.addEventListener('click', (e) => {
            e.stopPropagation();
            startInlineLobeSubtitleEdit(subEl, lobeKey, () => renderCortexLanes());
        });
    }
    headerEl.querySelectorAll('[data-iso-jump]').forEach((btn) => {
        btn.addEventListener('click', () => setIsolatedLobe(btn.dataset.isoJump));
    });

    isoContainer.appendChild(headerEl);

    if (filteredItems.length === 0) {
        const activeSubName = activeSubFilter ? getSubareaName(lobeKey, activeSubFilter) : '';
        const targetLabel = activeSubName ? `${displayLabel} · ${activeSubName}` : displayLabel;
        const emptyEl = document.createElement('div');
        emptyEl.className = 'cortex-iso-empty';
        emptyEl.innerHTML = `
            <span class="w-3-5 h-3-5 rounded-full" style="background:${cfg.hex};box-shadow:0 0 16px ${cfg.hex};"></span>
            <p class="text-sm font-semibold text-white">Nessuna lavagna in ${escapeHTML(targetLabel)}</p>
            <p class="text-xs text-slate-400 max-w-xs">Crea una lavagna dedicata oppure seleziona un'altra sotto-area.</p>
            <button type="button" id="btn-cortex-iso-create-first" class="liquid-btn px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer mt-1">
                + Crea lavagna in ${escapeHTML(targetLabel)}
            </button>
        `;
        emptyEl.querySelector('#btn-cortex-iso-create-first').addEventListener('click', () => createNewBoardNote(lobeKey, null, null, true, activeSubFilter));
        isoContainer.appendChild(emptyEl);
        return;
    }

    // Se "Tutte" è attivo e ci sono sotto-aree definite, raggruppa visivamente per sotto-area
    if (!activeSubFilter && subareas.length > 0) {
        const groups = [];
        subareas.forEach((sub) => {
            const subItems = allItems.filter((m) => getEffectiveSubareaId(m, lobeKey) === sub.id);
            if (subItems.length > 0) {
                groups.push({ id: sub.id, name: sub.name, items: subItems });
            }
        });
        const unassigned = allItems.filter((m) => !getEffectiveSubareaId(m, lobeKey));
        if (unassigned.length > 0) {
            groups.push({ id: null, name: 'Generale', items: unassigned });
        }

        groups.forEach((group) => {
            const section = document.createElement('div');
            section.className = 'cortex-subarea-group';

            const groupHead = document.createElement('div');
            groupHead.className = 'cortex-subarea-group-header';
            groupHead.innerHTML = `
                <div class="flex items-center gap-2 min-w-0">
                    <span class="w-2 h-2 rounded-full flex-shrink-0" style="background:${group.id ? cfg.hex : '#64748b'};box-shadow:${group.id ? `0 0 8px ${cfg.hex}` : 'none'};"></span>
                    <span class="text-xs font-mono-code font-semibold text-slate-200 tracking-wide truncate">${escapeHTML(group.name)}</span>
                    <span class="text-10 font-mono-code px-1-5 py-0-5 rounded bg-glass-8 text-slate-400">${group.items.length}</span>
                </div>
                <button type="button" class="text-10 font-mono-code px-2 py-1 rounded-lg bg-glass-6 hover-bg text-slate-300 cursor-pointer flex-shrink-0">+ Nuova</button>
            `;
            groupHead.querySelector('button').addEventListener('click', () => {
                createNewBoardNote(lobeKey, null, null, true, group.id);
            });

            const gridEl = document.createElement('div');
            gridEl.className = 'cortex-iso-grid';
            gridEl.style.setProperty('--iso-color', cfg.hex);
            group.items.forEach((mem) => gridEl.appendChild(buildIsoBoardCard(mem, lobeKey, cfg)));

            section.appendChild(groupHead);
            section.appendChild(gridEl);
            isoContainer.appendChild(section);
        });
        return;
    }

    const gridEl = document.createElement('div');
    gridEl.className = 'cortex-iso-grid';
    gridEl.style.setProperty('--iso-color', cfg.hex);
    filteredItems.forEach((mem) => gridEl.appendChild(buildIsoBoardCard(mem, lobeKey, cfg)));
    isoContainer.appendChild(gridEl);
}

function renderCortexLanes() {
    const stdHeader = document.getElementById('cortex-standard-header');
    const container = document.getElementById('cortex-lanes-container');
    const isoContainer = document.getElementById('cortex-isolated-view');
    if (!container) return;

    if (appState.isolatedLobe && LOBE_CONFIG[appState.isolatedLobe]) {
        if (stdHeader) stdHeader.classList.add('hidden');
        container.classList.add('hidden');
        if (isoContainer) {
            isoContainer.classList.remove('hidden');
            renderCortexIsolatedSpace(appState.isolatedLobe);
        }
        updateCortexLayoutSpacing();
        return;
    }

    if (stdHeader) stdHeader.classList.remove('hidden');
    container.classList.remove('hidden');
    if (isoContainer) {
        isoContainer.classList.add('hidden');
        isoContainer.innerHTML = '';
    }

    container.innerHTML = '';

    LOBE_ORDER.forEach((lobeKey) => {
        const cfg = LOBE_CONFIG[lobeKey];
        const allItems = backendNeurons
            .filter((m) => getEffectiveLobe(m) === lobeKey)
            .sort((a, b) => getNeuronSortDate(b).localeCompare(getNeuronSortDate(a)));

        const subareas = getSubareasForLobe(lobeKey);
        const activeSubFilter = appState.cortexSubareaFilter[lobeKey] && subareas.some((s) => s.id === appState.cortexSubareaFilter[lobeKey])
            ? appState.cortexSubareaFilter[lobeKey]
            : null;
        const items = activeSubFilter
            ? allItems.filter((m) => getEffectiveSubareaId(m, lobeKey) === activeSubFilter)
            : allItems;

        const lane = document.createElement('div');
        lane.dataset.lobeKey = lobeKey;
        lane.className = 'cortex-lane';
        lane.style.setProperty('--lane-color', cfg.hex);
        lane.style.borderLeft = `3px solid ${cfg.hex}`;

        const header = document.createElement('div');
        header.className = 'lane-sidebar';
        header.innerHTML = `
            <div class="flex items-center gap-2">
                <span class="w-2-5 h-2-5 rounded-full flex-shrink-0" style="background:${cfg.hex}; box-shadow: 0 0 10px ${cfg.hex};"></span>
                <span class="text-xs font-semibold text-white tracking-wide truncate">${cfg.name}</span>
                <span class="ml-auto text-10 font-mono-code px-1-5 py-0-5 rounded bg-glass-10 text-slate-200 flex-shrink-0">${allItems.length}</span>
                <button type="button" class="cortex-lane-isolate-btn" title="Isola ambiente ${escapeHTML(getLobeDisplayLabel(lobeKey))}" aria-label="Isola ambiente ${escapeHTML(getLobeDisplayLabel(lobeKey))}">${ICON_ISOLATE_SM}</button>
            </div>
            <span class="lobe-subtitle-text text-10 text-slate-400 hover-white leading-tight cursor-pointer transition select-none" title="Clicca per rinominare questa categoria">${escapeHTML(cfg.subtitle)} ✎</span>
        `;

        const isoBtn = header.querySelector('.cortex-lane-isolate-btn');
        if (isoBtn) {
            isoBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
            isoBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                setIsolatedLobe(lobeKey);
            });
        }

        const subEl = header.querySelector('.lobe-subtitle-text');
        if (subEl) {
            subEl.addEventListener('pointerdown', (e) => e.stopPropagation());
            subEl.addEventListener('click', (e) => {
                e.stopPropagation();
                startInlineLobeSubtitleEdit(subEl, lobeKey, () => renderCortexLanes());
            });
        }

        const laneBody = document.createElement('div');
        laneBody.className = 'cortex-lane-body';

        // Striscia orizzontale pillole sotto-aree sopra le card
        laneBody.appendChild(buildSubareasStripEl(lobeKey, allItems, cfg.hex));

        const cardsRow = document.createElement('div');
        cardsRow.className = 'cortex-cards-scroller';

        if (items.length === 0) {
            const activeSubName = activeSubFilter ? getSubareaName(lobeKey, activeSubFilter) : '';
            const emptyMsg = activeSubName
                ? `Nessuna lavagna in "${activeSubName}" · Trascina una card sulla pillola per spostarla qui`
                : `Tocca i pallini colorati o trascina qui una lavagna per assegnarla al ${cfg.name}`;
            cardsRow.innerHTML = `
                <div class="w-full h-14 rounded-xl border-dashed flex items-center justify-center text-11 font-mono-code text-slate-500 px-3 text-center">
                    ${escapeHTML(emptyMsg)}
                </div>
            `;
        } else {
            items.forEach((mem) => {
                const strokeCount = (mem.strokes || []).length;
                const cardCount = (mem.cards || []).length;
                const imgCount = (mem.images || []).length;
                const isSelected = mem.id === appState.activeNeuronId;
                const isBeingDragged = mem.id === activeDragMemId;
                const card = document.createElement('div');
                card.className = `cortex-card ${isSelected ? 'ring-1-white bg-glass-11' : ''} ${isBeingDragged ? 'ring-2-white' : ''}`;

                const cleanTitle = mem.title.replace(/_/g, ' ');
                const firstCard = (mem.cards || []).find((c) => c.text && c.text.trim());
                const preview = firstCard
                    ? firstCard.text.trim().slice(0, 48) + (firstCard.text.trim().length > 48 ? '...' : '')
                    : `${strokeCount} tratti • ${cardCount} note${imgCount ? ` • ${imgCount} img` : ''}`;
                const subId = getEffectiveSubareaId(mem, lobeKey);
                const subName = getSubareaName(lobeKey, subId);

                const quickDotsHtml = LOBE_ORDER.map((lk) => {
                    const lCfg = LOBE_CONFIG[lk];
                    const activeDot = lk === lobeKey;
                    return `<button type="button" data-target-lobe="${lk}" title="Sposta in ${lCfg.name}" class="w-2-5 h-2-5 rounded-full transition cursor-pointer ${activeDot ? 'ring-1-white scale-110' : 'opacity-55'}" style="background:${lCfg.hex};"></button>`;
                }).join('');

                card.innerHTML = `
                    <div class="flex items-start justify-between gap-1-5">
                        <h4 class="text-xs font-semibold text-white truncate">${escapeHTML(cleanTitle)}</h4>
                        <div class="flex items-center gap-1 flex-shrink-0">
                            <span class="text-9 font-mono-code px-1-5 py-0-5 rounded bg-glass-10 text-slate-300 flex items-center gap-1">${strokeCount}${ICON_PEN_XS}</span>
                            <button type="button" class="dup-card-btn opacity-75 transition px-1-5 py-0-5 rounded bg-glass-5 hover-bg text-slate-300 text-9 font-mono-code cursor-pointer flex items-center" title="Duplica lavagna" aria-label="Duplica lavagna">${ICON_DUPLICATE_XS}</button>
                            <button type="button" class="delete-card-btn opacity-70 transition px-1-5 py-0-5 rounded bg-glass-5 hover-del text-slate-400 text-9 font-mono-code cursor-pointer" title="Elimina lavagna">✕</button>
                        </div>
                    </div>
                    <p class="text-10 text-slate-400 truncate">${escapeHTML(preview)}</p>
                    <div class="flex items-center justify-between gap-1 pt-0-5">
                        <button type="button" class="card-subarea-badge ${subName ? 'is-assigned' : ''}" style="--badge-color:${cfg.hex};" title="Tocca per cambiare sotto-area">
                            <span class="truncate">${subName ? escapeHTML(subName) : '+ Sotto-area'}</span>
                        </button>
                        <span class="text-9 font-mono-code flex-shrink-0" style="color:${cfg.hex}">${mem._mappedNodeCode || ''}</span>
                    </div>
                    <div class="flex items-center justify-between text-9 font-mono-code text-slate-500 pt-0-5">
                        <div class="flex items-center gap-1-5 quick-lobe-dots">${quickDotsHtml}</div>
                    </div>
                `;

                const subBadge = card.querySelector('.card-subarea-badge');
                if (subBadge) {
                    subBadge.addEventListener('pointerdown', (e) => e.stopPropagation());
                    subBadge.addEventListener('click', (e) => {
                        e.stopPropagation();
                        openSubareaQuickPopover(subBadge, mem);
                    });
                }

                const dupBtn = card.querySelector('.dup-card-btn');
                if (dupBtn) {
                    dupBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
                    dupBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        duplicateNeuronById(mem.id);
                    });
                }

                const delBtn = card.querySelector('.delete-card-btn');
                if (delBtn) {
                    delBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
                    delBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (delBtn.dataset.confirm === '1') {
                            deleteNeuronById(mem.id);
                        } else {
                            delBtn.dataset.confirm = '1';
                            delBtn.textContent = 'Elimina?';
                            delBtn.classList.add('bg-rose-tint-30', 'text-rose-200', 'border-rose-40');
                            setTimeout(() => {
                                if (delBtn.isConnected) {
                                    delBtn.dataset.confirm = '';
                                    delBtn.textContent = '✕';
                                    delBtn.classList.remove('bg-rose-tint-30', 'text-rose-200', 'border-rose-40');
                                }
                            }, 2500);
                        }
                    });
                }

                card.querySelectorAll('.quick-lobe-dots button').forEach((dotBtn) => {
                    dotBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
                    dotBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const targetLobe = dotBtn.dataset.targetLobe;
                        if (targetLobe && targetLobe !== lobeKey) {
                            moveMemoryToLobe(mem.id, targetLobe);
                        }
                    });
                });

                card.addEventListener('pointerdown', (e) => {
                    if (e.button !== 0 && e.pointerType === 'mouse') return;
                    activeDragMemId = mem.id;
                    activeDragMoved = false;
                    dragStartPos = { x: e.clientX, y: e.clientY };
                    card.classList.add('ring-2-white');
                });

                cardsRow.appendChild(card);
            });
        }

        laneBody.appendChild(cardsRow);
        lane.appendChild(header);
        lane.appendChild(laneBody);
        container.appendChild(lane);
    });
    updateCortexLayoutSpacing();
}

window.addEventListener('pointermove', (e) => {
    if (!activeDragMemId) return;
    const dx = e.clientX - dragStartPos.x;
    const dy = e.clientY - dragStartPos.y;

    if (!activeDragMoved && (Math.abs(dy) > 14 || (e.pointerType === 'mouse' && Math.hypot(dx, dy) > 6))) {
        activeDragMoved = true;
        closeSubareaQuickPopover();
        const mem = backendNeurons.find((n) => n.id === activeDragMemId);
        if (mem) {
            const cfg = getLobeStyle(mem.lobe) || LOBE_CONFIG.CORTEX_FRONTAL;
            createDragFollower(mem.title.replace(/_/g, ' '), cfg.hex);
        }
    }

    if (dragFollowerEl) {
        dragFollowerEl.style.transform = `translate3d(${e.clientX + 14}px, ${e.clientY + 14}px, 0)`;
        const elBelow = document.elementFromPoint(e.clientX, e.clientY);

        // 1. Controlla se il puntatore è sopra una pillola Sotto-Area (drop target diretto)
        const pillEl = elBelow ? elBelow.closest('.cortex-subarea-pill[data-lobe-drop]') : null;
        if (pillEl) {
            const targetLobe = pillEl.dataset.lobeDrop;
            const targetSub = pillEl.dataset.subareaDrop || null;
            if (activeDropSubareaEl !== pillEl) {
                clearDropSubareaHighlight();
                activeDropSubareaEl = pillEl;
                activeDropSubareaEl.classList.add('is-drop-target');
            }
            activeDropSubareaTarget = { lobeKey: targetLobe, subareaId: targetSub };
            const cfg = LOBE_CONFIG[targetLobe];
            if (cfg) updateDragFollowerColor(cfg.hex);
            return;
        }
        clearDropSubareaHighlight();

        // 2. Altrimenti sposta tra corsie lobari come prima
        const laneEl = elBelow ? elBelow.closest('.cortex-lane') : null;
        if (laneEl && laneEl.dataset.lobeKey) {
            const targetLobe = laneEl.dataset.lobeKey;
            const cfg = LOBE_CONFIG[targetLobe];
            if (cfg) updateDragFollowerColor(cfg.hex);
            const mem = backendNeurons.find((n) => n.id === activeDragMemId);
            if (mem && mem.lobe !== targetLobe) {
                moveMemoryToLobe(activeDragMemId, targetLobe);
            }
        }
    }
});

window.addEventListener('pointerup', (e) => {
    if (!activeDragMemId) return;
    const clickedId = activeDragMemId;
    const wasMoved = activeDragMoved;
    const dropTarget = activeDropSubareaTarget;
    const totalDist = Math.hypot(e.clientX - dragStartPos.x, e.clientY - dragStartPos.y);
    activeDragMemId = null;
    activeDragMoved = false;
    clearDropSubareaHighlight();
    removeDragFollower();

    if (wasMoved && dropTarget) {
        const mem = backendNeurons.find((n) => n.id === clickedId);
        if (mem) {
            const effLobe = getEffectiveLobe(mem);
            if (effLobe !== dropTarget.lobeKey) {
                moveMemoryToLobe(clickedId, dropTarget.lobeKey, dropTarget.subareaId);
            } else {
                setNeuronSubarea(clickedId, dropTarget.subareaId);
            }
            const subLabel = dropTarget.subareaId
                ? getSubareaName(dropTarget.lobeKey, dropTarget.subareaId)
                : 'Generale';
            showToast(`✓ Spostata in ${subLabel}`);
        }
        return;
    }

    if (!wasMoved && totalDist < 10) {
        const mem = backendNeurons.find((n) => n.id === clickedId);
        if (mem) {
            openExistingNeuron(mem, mem._mappedNodeCode || mem.node_code || 'CORTEX', true);
        }
    }
    if (appState.cortexOpen) renderCortexLanes();
});

window.addEventListener('pointercancel', () => {
    if (!activeDragMemId) return;
    activeDragMemId = null;
    activeDragMoved = false;
    clearDropSubareaHighlight();
    removeDragFollower();
    if (appState.cortexOpen) renderCortexLanes();
});

// ----------------------------------------------------------------------------
// CRUD NEURONI, APERTURA LAVAGNA, SINAPSI & WIKILINKS
// ----------------------------------------------------------------------------
async function moveMemoryToLobe(neuronId, newLobe, targetSubareaId = undefined) {
    const idx = backendNeurons.findIndex((n) => n.id === neuronId);
    if (idx === -1) return;
    const mem = backendNeurons[idx];
    const lobeChanged = mem.lobe !== newLobe;

    const validSubId = targetSubareaId !== undefined
        ? (targetSubareaId && getSubareasForLobe(newLobe).some((s) => s.id === targetSubareaId) ? targetSubareaId : null)
        : (lobeChanged ? null : getEffectiveSubareaId(mem, newLobe));

    if (!lobeChanged && (mem.subareaId || null) === validSubId) return;

    let newNodeCode = mem.node_code || null;
    if (lobeChanged) {
        let newNode = null;
        if (brainEngine) {
            newNode = newLobe === 'SPINAL_LONGTERM'
                ? brainEngine.pickFreeSpinalNode()
                : brainEngine.pickSmartNeuronForMemory(newLobe, mem.title || '');
        }
        newNodeCode = newNode ? newNode.id : null;
    }

    backendNeurons[idx] = {
        ...mem,
        lobe: newLobe,
        subareaId: validSubId,
        node_code: newNodeCode,
        _mappedNodeCode: newNodeCode,
        timestamp: new Date().toISOString()
    };

    await ThalamDB.putNeuron(backendNeurons[idx]);

    if (appState.activeNeuronId === neuronId) {
        const lobeCfg = getLobeStyle(newLobe);
        const dotEl = document.getElementById('active-lobe-dot');
        if (dotEl) dotEl.style.background = lobeCfg ? lobeCfg.hex : 'var(--accent-primary)';
        const sel = document.getElementById('active-lobe-select');
        if (sel) sel.value = newLobe;
        syncActiveSubareaSelect(backendNeurons[idx]);
        updateActiveBoardContext(backendNeurons[idx]);
    }

    syncConnectomeAndViews();
}

async function duplicateNeuronById(neuronId) {
    const src = backendNeurons.find((n) => n.id === neuronId);
    if (!src) return null;

    // Se si sta duplicando la lavagna attiva, cattura lo snapshot live più recente
    let sourceData = src;
    if (src.id === appState.activeNeuronId && boardCtrl) {
        const snap = boardCtrl.getSnapshot();
        sourceData = {
            ...src,
            strokes: snap.strokes,
            cards: snap.cards,
            images: snap.images,
            viewport: snap.viewport
        };
    }

    const effLobe = getEffectiveLobe(sourceData);
    const effSubId = getEffectiveSubareaId(sourceData, effLobe);
    const nowIso = new Date().toISOString();
    const copyId = 'mem_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
    const baseTitle = String(sourceData.title || 'Lavagna').replace(/_/g, ' ').trim();
    const copyTitle = `${baseTitle} (copia)`;

    const clonedStrokes = JSON.parse(JSON.stringify(sourceData.strokes || []));
    const clonedCards = JSON.parse(JSON.stringify(sourceData.cards || [])).map((c, i) => ({
        ...c,
        id: `c_${Date.now().toString(36)}_${i}_${Math.random().toString(36).slice(2, 5)}`
    }));
    const clonedImages = JSON.parse(JSON.stringify(sourceData.images || [])).map((img, i) => ({
        ...img,
        id: `img_${Date.now().toString(36)}_${i}_${Math.random().toString(36).slice(2, 5)}`
    }));
    const clonedViewport = sourceData.viewport
        ? { ...sourceData.viewport }
        : { x: 0, y: 0, zoom: 1.0 };

    let newNode = null;
    if (brainEngine) {
        newNode = effLobe === 'SPINAL_LONGTERM'
            ? brainEngine.pickFreeSpinalNode()
            : brainEngine.pickSmartNeuronForMemory(effLobe, copyTitle);
    }
    const newNodeCode = newNode ? newNode.id : null;

    const copyMem = {
        ...JSON.parse(JSON.stringify(sourceData)),
        id: copyId,
        title: copyTitle,
        lobe: effLobe,
        subareaId: effSubId,
        node_code: newNodeCode,
        _mappedNodeCode: newNodeCode,
        timestamp: nowIso,
        updatedAt: nowIso,
        linked_neurons: [],
        strokes: clonedStrokes,
        cards: clonedCards,
        images: clonedImages,
        viewport: clonedViewport
    };

    backendNeurons.push(copyMem);
    await ThalamDB.putNeuron(copyMem);
    syncConnectomeAndViews();
    updateBackupReminderUI();
    showToast(`✓ Duplicata: "${copyTitle}"`);
    return copyMem;
}

async function deleteNeuronById(neuronId) {
    const idx = backendNeurons.findIndex((n) => n.id === neuronId);
    if (idx === -1) return;

    backendNeurons.splice(idx, 1);
    await ThalamDB.deleteNeuron(neuronId);

    for (const other of backendNeurons) {
        if ((other.linked_neurons || []).includes(neuronId)) {
            other.linked_neurons = other.linked_neurons.filter((id) => id !== neuronId);
            await ThalamDB.putNeuron(other);
        }
    }
    rebuildSynapsesFromNeurons();

    if (appState.activeNeuronId === neuronId) {
        appState.activeNeuronId = null;
        if (backendNeurons.length > 0) {
            const preferred = appState.isolatedLobe
                ? backendNeurons.find((m) => getEffectiveLobe(m) === appState.isolatedLobe) || backendNeurons[0]
                : backendNeurons[0];
            openExistingNeuron(preferred, preferred._mappedNodeCode || 'NODE', false);
        } else {
            await createNewBoardNote(appState.isolatedLobe || 'CORTEX_FRONTAL', null, null, false);
        }
    }

    syncConnectomeAndViews();
    updateBackupReminderUI();
}

function openExistingNeuron(mem, nodeCode, openBoardView = true) {
    if (!mem) return;
    if (openBoardView && appState.isolatedLobe) {
        const targetLobe = getEffectiveLobe(mem);
        if (targetLobe !== appState.isolatedLobe) {
            setIsolatedLobe(null, { persist: true, silent: true });
            showToast(`Aperto in ${getLobeDisplayLabel(targetLobe)} · Isolamento disattivato`);
        }
    }
    const safeNodeCode = nodeCode || mem._mappedNodeCode || mem.node_code || 'NODE';
    appState.activeNeuronId = mem.id;
    appState.selectedNodeCode = safeNodeCode;
    appState.linkedNeuronIds = Array.isArray(mem.linked_neurons) ? [...mem.linked_neurons] : [];

    updateSynapseButtonUI();
    toggleSynapsePicker(null, false);

    const lobeCfg = getLobeStyle(mem.lobe);
    const dotEl = document.getElementById('active-lobe-dot');
    if (dotEl) dotEl.style.background = lobeCfg ? lobeCfg.hex : 'var(--accent-primary)';

    const titleEl = document.getElementById('active-neuron-title');
    if (titleEl) titleEl.textContent = String(mem.title || 'Appunto').replace(/_/g, ' ');

    const lobeSel = document.getElementById('active-lobe-select');
    if (lobeSel && LOBE_ORDER.includes(mem.lobe)) lobeSel.value = mem.lobe;
    syncActiveSubareaSelect(mem);
    updateActiveBoardContext(mem);

    renderAttachmentsBar();
    updateEdgeTabUI();

    if (boardCtrl) boardCtrl.loadNeuron(mem);
    if (openBoardView) {
        toggleArchiveDrawer(false);
        switchView('board');
    }
}

async function createNewBoardNote(customLobe = null, customNodeCode = null, customTitle = null, openBoardView = true, customSubareaId = null) {
    toggleArchiveDrawer(false);
    const id = 'mem_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
    const title = customTitle || `Lavagna_${backendNeurons.length + 1}`;
    const lobe = LOBE_ORDER.includes(customLobe)
        ? customLobe
        : (appState.isolatedLobe && LOBE_ORDER.includes(appState.isolatedLobe) ? appState.isolatedLobe : 'CORTEX_FRONTAL');
    const validSubId = customSubareaId && getSubareasForLobe(lobe).some((s) => s.id === customSubareaId)
        ? customSubareaId
        : null;

    const newMem = {
        id,
        title,
        lobe,
        subareaId: validSubId,
        node_code: customNodeCode,
        timestamp: new Date().toISOString(),
        linked_neurons: [],
        strokes: [],
        cards: [],
        images: [],
        viewport: { x: 0, y: 0, zoom: 1.0 }
    };

    backendNeurons.push(newMem);
    await ThalamDB.putNeuron(newMem);
    syncConnectomeAndViews();
    updateBackupReminderUI();
    openExistingNeuron(newMem, newMem._mappedNodeCode || customNodeCode || 'NODE', openBoardView);
    return newMem;
}

async function createNewBoardNoteOnNode(neuronObj) {
    let lobe = 'CORTEX_FRONTAL';
    if (LOBE_ORDER.includes(neuronObj.region)) lobe = neuronObj.region;
    else if (neuronObj.spineStage > 0) lobe = 'SPINAL_LONGTERM';
    await createNewBoardNote(lobe, neuronObj.id, null, true);
}

async function syncWikiLinksFromCards(mem) {
    const regex = /\[\[([^\]]+)\]\]/g;
    const foundTitles = new Set();

    for (const c of (mem.cards || [])) {
        let match;
        while ((match = regex.exec(c.text || '')) !== null) {
            const clean = match[1].trim();
            if (clean && clean.toLowerCase() !== mem.title.replace(/_/g, ' ').toLowerCase()) {
                foundTitles.add(clean);
            }
        }
    }

    let graphChanged = false;
    for (const targetTitle of foundTitles) {
        let target = backendNeurons.find((n) => n.title.replace(/_/g, ' ').toLowerCase() === targetTitle.toLowerCase());
        if (!target) {
            const newId = 'mem_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
            target = {
                id: newId,
                title: targetTitle,
                lobe: mem.lobe,
                node_code: null,
                timestamp: new Date().toISOString(),
                linked_neurons: [],
                strokes: [],
                cards: [],
                images: [],
                viewport: { x: 0, y: 0, zoom: 1.0 }
            };
            backendNeurons.push(target);
            await ThalamDB.putNeuron(target);
            graphChanged = true;
        }
        if (!(mem.linked_neurons || []).includes(target.id)) {
            mem.linked_neurons = [...(mem.linked_neurons || []), target.id];
            appState.linkedNeuronIds = [...mem.linked_neurons];
            graphChanged = true;
        }
    }

    if (graphChanged) {
        rebuildSynapsesFromNeurons();
        updateSynapseButtonUI();
        renderAttachmentsBar();
        syncConnectomeAndViews();
    }
}

function scheduleCurrentBoardSave() {
    const pill = document.getElementById('save-status-pill');
    if (pill) {
        pill.textContent = '…';
        pill.className = 'px-2 py-1 rounded-xl bg-glass-4 text-11 font-mono-code text-amber-300 flex-shrink-0';
    }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
        const mem = backendNeurons.find((n) => n.id === appState.activeNeuronId);
        if (!mem || !boardCtrl) return;

        const snap = boardCtrl.getSnapshot();
        mem.strokes = snap.strokes;
        mem.cards = snap.cards;
        mem.images = snap.images;
        mem.viewport = snap.viewport;
        mem.timestamp = new Date().toISOString();

        await syncWikiLinksFromCards(mem);
        await ThalamDB.putNeuron(mem);
        renderArchiveList();
        updateBackupReminderUI();
        if (appState.cortexOpen) renderCortexLanes();

        if (pill) {
            pill.textContent = '✓';
            pill.className = 'px-2 py-1 rounded-xl bg-glass-4 text-11 font-mono-code text-emerald-300 flex-shrink-0';
        }
    }, 350);
}

// ----------------------------------------------------------------------------
// SINAPSI UI
// ----------------------------------------------------------------------------
function updateSynapseButtonUI() {
    const btn = document.getElementById('synapse-link-btn');
    const badge = document.getElementById('synapse-link-count');
    if (!btn || !badge) return;
    const count = (appState.linkedNeuronIds || []).length;
    if (count > 0) {
        badge.textContent = count;
        badge.classList.remove('hidden');
        btn.classList.add('border-sky-40', 'text-sky-200', 'bg-sky-tint-10');
    } else {
        badge.classList.add('hidden');
        btn.classList.remove('border-sky-40', 'text-sky-200', 'bg-sky-tint-10');
    }
}

function renderAttachmentsBar() {
    const bar = document.getElementById('note-attachments-bar');
    if (!bar) return;
    const linkedIds = appState.linkedNeuronIds || [];
    if (linkedIds.length === 0) {
        bar.classList.add('hidden');
        bar.innerHTML = '';
        return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = linkedIds.map((lid) => {
        const target = backendNeurons.find((n) => n.id === lid);
        if (!target) return '';
        const lCfg = getLobeStyle(target.lobe);
        const dotColor = lCfg ? lCfg.hex : '#38bdf8';
        const cleanName = String(target.title || 'Nota').replace(/_/g, ' ');
        return `
            <span class="text-10 font-mono-code px-2 py-0-5 rounded-lg bg-sky-tint-15 border-sky-30 text-sky-100 flex items-center gap-1-5">
                <span class="w-1-5 h-1-5 rounded-full flex-shrink-0" style="background:${dotColor};"></span>
                <button type="button" data-jump-neuron="${lid}" class="cursor-pointer hover-white flex items-center gap-1">${ICON_BOLT_XS}<span>${escapeHTML(cleanName)}</span></button>
                <button type="button" data-unlink-neuron="${lid}" class="ml-0-5 text-sky-300 hover-del cursor-pointer" title="Scollega">✕</button>
            </span>
        `;
    }).join('');
}

function renderSynapsePickerList() {
    const listEl = document.getElementById('synapse-picker-list');
    const searchEl = document.getElementById('synapse-search-input');
    if (!listEl) return;

    const query = (searchEl ? searchEl.value : '').trim().toLowerCase();
    const candidates = backendNeurons
        .filter((n) => n.id !== appState.activeNeuronId)
        .filter((n) => !query || String(n.title || '').toLowerCase().replace(/_/g, ' ').includes(query))
        .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));

    if (candidates.length === 0) {
        listEl.innerHTML = `<div class="text-11 text-slate-500 text-center py-3 font-mono-code">Nessun altro neurone disponibile</div>`;
        return;
    }

    const linkedSet = new Set(appState.linkedNeuronIds || []);
    listEl.innerHTML = candidates.map((n) => {
        const isLinked = linkedSet.has(n.id);
        const lCfg = getLobeStyle(n.lobe);
        const hex = lCfg ? lCfg.hex : '#38bdf8';
        const cleanName = String(n.title || 'Nota').replace(/_/g, ' ');
        return `
            <button type="button" data-toggle-link="${n.id}"
                class="w-full text-left px-2 py-1-5 rounded-lg transition flex items-center justify-between gap-2 cursor-pointer ${isLinked ? 'bg-sky-tint-20 border-sky-40 text-white' : 'bg-glass-3 hover-bg text-slate-300'}">
                <div class="flex items-center gap-2 min-w-0">
                    <span class="w-2 h-2 rounded-full flex-shrink-0" style="background:${hex};"></span>
                    <span class="text-11 truncate">${escapeHTML(cleanName)}</span>
                </div>
                <span class="text-9 font-mono-code flex-shrink-0 ${isLinked ? 'text-sky-300' : 'text-slate-500'}">${isLinked ? '✓ Attiva' : '+ Collega'}</span>
            </button>
        `;
    }).join('');
}

function toggleSynapsePicker(e, forceState) {
    if (e) e.stopPropagation();
    const pop = document.getElementById('synapse-picker-popover');
    if (!pop) return;
    const willOpen = typeof forceState === 'boolean' ? forceState : pop.classList.contains('hidden');
    if (willOpen) {
        pop.classList.remove('hidden');
        const searchEl = document.getElementById('synapse-search-input');
        if (searchEl) { searchEl.value = ''; setTimeout(() => searchEl.focus(), 20); }
        renderSynapsePickerList();
    } else {
        pop.classList.add('hidden');
    }
}

async function toggleLinkedNeuron(targetId) {
    if (!targetId || targetId === appState.activeNeuronId) return;
    const current = new Set(appState.linkedNeuronIds || []);
    if (current.has(targetId)) current.delete(targetId);
    else current.add(targetId);

    appState.linkedNeuronIds = Array.from(current);
    updateSynapseButtonUI();
    renderAttachmentsBar();
    renderSynapsePickerList();

    const mem = backendNeurons.find((n) => n.id === appState.activeNeuronId);
    if (mem) {
        mem.linked_neurons = [...appState.linkedNeuronIds];
        await ThalamDB.putNeuron(mem);
        rebuildSynapsesFromNeurons();
        syncConnectomeAndViews();
        if (brainEngine) brainEngine.triggerPulse();
    }
}

// ----------------------------------------------------------------------------
// RICERCA AVANZATA TABLET-FIRST (Ctrl+K)
// ----------------------------------------------------------------------------
function positionSearchPopover() {
    const box = document.getElementById('vault-search-box');
    const pop = document.getElementById('search-results-popover');
    if (!box || !pop || pop.classList.contains('hidden')) return;

    const rect = box.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const top = Math.max(12, Math.min(rect.bottom + 8, Math.max(12, vh - 220)));

    if (vw <= 1100) {
        pop.style.left = '';
        pop.style.right = '';
        pop.style.width = '';
        pop.style.maxHeight = '';
        pop.style.top = `${top}px`;
        return;
    }

    const popW = Math.min(520, vw - margin * 2);
    let left = rect.right - popW;
    if (left < margin) left = margin;
    if (left + popW > vw - margin) left = vw - margin - popW;
    const maxH = Math.min(540, Math.max(220, vh - top - margin));

    pop.style.width = `${popW}px`;
    pop.style.left = `${left}px`;
    pop.style.right = 'auto';
    pop.style.top = `${top}px`;
    pop.style.maxHeight = `${maxH}px`;
}

function buildSubareaFilterStripHtml(lobeKey, activeFilter) {
    const cfg = LOBE_CONFIG[lobeKey];
    const hex = cfg ? cfg.hex : 'var(--accent-primary)';
    const lobeMems = backendNeurons.filter((m) => getEffectiveLobe(m) === lobeKey);
    const subareas = getSubareasForLobe(lobeKey);

    let unassignedCount = 0;
    const subCounts = {};
    subareas.forEach((s) => { subCounts[s.id] = 0; });
    lobeMems.forEach((m) => {
        const sid = getEffectiveSubareaId(m, lobeKey);
        if (sid && subCounts[sid] !== undefined) subCounts[sid] += 1;
        else unassignedCount += 1;
    });

    let html = `
        <button type="button" data-subarea="ALL" class="subarea-filter-chip ${activeFilter === 'ALL' ? 'is-active' : ''}" style="--chip-color:${hex};">
            <span>Tutte</span>
            <span class="subarea-filter-chip-count">· ${lobeMems.length}</span>
        </button>
        <button type="button" data-subarea="__NONE__" class="subarea-filter-chip ${activeFilter === '__NONE__' ? 'is-active' : ''}" style="--chip-color:${hex};">
            <span>Generale</span>
            <span class="subarea-filter-chip-count">· ${unassignedCount}</span>
        </button>
    `;

    subareas.forEach((sub) => {
        const isActive = activeFilter === sub.id;
        html += `
            <button type="button" data-subarea="${escapeHTML(sub.id)}" class="subarea-filter-chip ${isActive ? 'is-active' : ''}" style="--chip-color:${hex};">
                <span>${escapeHTML(sub.name)}</span>
                <span class="subarea-filter-chip-count">· ${subCounts[sub.id] || 0}</span>
            </button>
        `;
    });
    return html;
}

function renderSearchSubareaFilters() {
    const container = document.getElementById('search-subarea-filters');
    if (!container) return;

    const lobeKey = appState.searchLobeFilter;
    if (!lobeKey || lobeKey === 'ALL' || !LOBE_CONFIG[lobeKey]) {
        appState.searchSubareaFilter = 'ALL';
        container.classList.add('hidden');
        container.innerHTML = '';
        return;
    }

    const subareas = getSubareasForLobe(lobeKey);
    if (
        appState.searchSubareaFilter !== 'ALL' &&
        appState.searchSubareaFilter !== '__NONE__' &&
        !subareas.some((s) => s.id === appState.searchSubareaFilter)
    ) {
        appState.searchSubareaFilter = 'ALL';
    }

    container.classList.remove('hidden');
    container.innerHTML = buildSubareaFilterStripHtml(lobeKey, appState.searchSubareaFilter);
    container.querySelectorAll('[data-subarea]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            appState.searchSubareaFilter = btn.dataset.subarea || 'ALL';
            renderSearchSubareaFilters();
            renderSearchResults();
        });
    });
}

function renderSearchLobeFilters() {
    const container = document.getElementById('search-lobe-filters');
    if (!container) return;

    const counts = {};
    LOBE_ORDER.forEach((k) => { counts[k] = 0; });
    backendNeurons.forEach((m) => {
        const k = getEffectiveLobe(m);
        counts[k] = (counts[k] || 0) + 1;
    });

    const allActive = appState.searchLobeFilter === 'ALL';
    let html = `
        <button type="button" data-lobe="ALL" class="search-lobe-chip ${allActive ? 'is-active' : ''}" style="--chip-color:var(--accent-primary);">
            <span class="search-lobe-chip-label">Tutti</span>
            <span class="search-lobe-chip-count">· ${backendNeurons.length}</span>
        </button>
    `;

    LOBE_ORDER.forEach((lobeKey) => {
        const cfg = LOBE_CONFIG[lobeKey];
        const active = appState.searchLobeFilter === lobeKey;
        const label = getLobeDisplayLabel(lobeKey);
        const cnt = counts[lobeKey] || 0;
        html += `
            <button type="button" data-lobe="${lobeKey}" class="search-lobe-chip ${active ? 'is-active' : ''}" style="--chip-color:${cfg.hex};" title="${escapeHTML(cfg.name)} — ${escapeHTML(cfg.subtitle)}">
                <span class="search-lobe-chip-dot" style="background:${cfg.hex};box-shadow:0 0 8px ${cfg.hex};"></span>
                <span class="search-lobe-chip-label">${escapeHTML(label)}</span>
                <span class="search-lobe-chip-count">· ${cnt}</span>
            </button>
        `;
    });

    container.innerHTML = html;
    container.querySelectorAll('[data-lobe]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const nextLobe = btn.dataset.lobe || 'ALL';
            if (appState.searchLobeFilter !== nextLobe) {
                appState.searchSubareaFilter = 'ALL';
            }
            appState.searchLobeFilter = nextLobe;
            renderSearchLobeFilters();
            renderSearchIsolateBar();
            renderSearchResults();
        });
    });

    renderSearchSubareaFilters();
}

function renderSearchIsolateBar() {
    const bar = document.getElementById('search-isolate-bar');
    if (!bar) return;

    const lobeKey = appState.searchLobeFilter;
    if (!lobeKey || lobeKey === 'ALL' || !LOBE_CONFIG[lobeKey]) {
        bar.classList.add('hidden');
        bar.innerHTML = '';
        return;
    }

    const cfg = LOBE_CONFIG[lobeKey];
    const label = getLobeDisplayLabel(lobeKey);
    const isIsolatedHere = appState.isolatedLobe === lobeKey;

    bar.style.setProperty('--iso-color', cfg.hex);
    bar.classList.remove('hidden');

    if (isIsolatedHere) {
        bar.innerHTML = `
            <div class="flex items-center gap-2 min-w-0">
                <span class="w-2 h-2 rounded-full flex-shrink-0" style="background:${cfg.hex};box-shadow:0 0 8px ${cfg.hex};"></span>
                <span class="text-11 text-slate-200 truncate">✓ Ambiente <strong>${escapeHTML(label)}</strong> isolato</span>
            </div>
            <button type="button" data-search-iso-action="exit" class="search-isolate-action-btn">Esci</button>
        `;
    } else {
        bar.innerHTML = `
            <div class="flex items-center gap-2 min-w-0">
                <span class="w-2 h-2 rounded-full flex-shrink-0" style="background:${cfg.hex};box-shadow:0 0 8px ${cfg.hex};"></span>
                <span class="text-11 text-slate-300 truncate">Filtra tutta l'app su questa zona</span>
            </div>
            <button type="button" data-search-iso-action="isolate" class="search-isolate-action-btn">Isola ambiente "${escapeHTML(label)}" →</button>
        `;
    }

    const actBtn = bar.querySelector('[data-search-iso-action]');
    if (actBtn) {
        actBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (actBtn.dataset.searchIsoAction === 'exit') setIsolatedLobe(null);
            else setIsolatedLobe(lobeKey);
        });
    }
}

function openSearchPalette({ syncIsolation = false } = {}) {
    const pop = document.getElementById('search-results-popover');
    if (!pop) return;
    const wasHidden = pop.classList.contains('hidden');
    if (syncIsolation && wasHidden) {
        const nextLobe = appState.isolatedLobe || 'ALL';
        if (appState.searchLobeFilter !== nextLobe) appState.searchSubareaFilter = 'ALL';
        appState.searchLobeFilter = nextLobe;
    }
    if (appState.searchLobeFilter !== 'ALL' && !LOBE_ORDER.includes(appState.searchLobeFilter)) {
        appState.searchLobeFilter = 'ALL';
        appState.searchSubareaFilter = 'ALL';
    }
    pop.classList.remove('hidden');
    renderSearchLobeFilters();
    renderSearchIsolateBar();
    renderSearchResults();
    positionSearchPopover();
}

function closeSearchPalette() {
    const pop = document.getElementById('search-results-popover');
    if (pop) pop.classList.add('hidden');
}

function highlightQueryMatches(rawText, queryLower) {
    const escaped = escapeHTML(rawText);
    if (!queryLower) return escaped;
    const regex = new RegExp(`(${queryLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
    return escaped.replace(regex, '<mark class="search-hl">$1</mark>');
}

function extractBoardOcrTexts(mem) {
    const chunks = [];
    if (mem && typeof mem.ocrText === 'string' && mem.ocrText.trim()) {
        chunks.push(mem.ocrText.trim());
    }
    for (const c of (mem?.cards || [])) {
        if (c && typeof c.ocrText === 'string' && c.ocrText.trim()) {
            chunks.push(c.ocrText.trim());
        }
    }
    for (const s of (mem?.strokes || [])) {
        if (s && typeof s.ocrText === 'string' && s.ocrText.trim()) {
            chunks.push(s.ocrText.trim());
        }
    }
    return chunks;
}

function extractBoardTags(mem, titleClean, cardsText, ocrTexts) {
    const tags = new Set();
    if (Array.isArray(mem?.tags)) {
        for (const t of mem.tags) {
            const clean = String(t || '').trim();
            if (clean) tags.add(clean.startsWith('#') ? clean : `#${clean}`);
        }
    }
    const blob = [titleClean, cardsText, ...(ocrTexts || [])].join(' ');
    const re = /(^|\s)(#[\p{L}\p{N}_-]{2,})/gu;
    let m;
    while ((m = re.exec(blob)) !== null) {
        tags.add(m[2]);
    }
    return Array.from(tags);
}

function extractBoardSnippet(mem, queryLower, matchMeta = {}) {
    const cards = (mem.cards || []).filter((c) => c.text && c.text.trim());
    const strokeCount = (mem.strokes || []).length;
    const imgCount = (mem.images || []).length;
    const statsText = `${strokeCount} tratti · ${cards.length} testi · ${imgCount} img`;

    if (!queryLower) {
        if (cards.length > 0) {
            const firstLine = cards[0].text.trim().split(/\r?\n/).find((l) => l.trim()) || cards[0].text.trim();
            return escapeHTML(firstLine.slice(0, 96) + (firstLine.length > 96 ? '…' : ''));
        }
        return escapeHTML(statsText);
    }

    const tokens = queryLower.split(/\s+/).filter(Boolean);
    const findMatchedToken = (strLower) => {
        if (strLower.includes(queryLower)) return queryLower;
        return tokens.find((t) => strLower.includes(t)) || null;
    };

    for (const c of cards) {
        const lines = String(c.text || '').split(/\r?\n/);
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            const hit = findMatchedToken(line.toLowerCase());
            if (hit) {
                const idx = line.toLowerCase().indexOf(hit);
                let slice = line;
                if (line.length > 108) {
                    const start = Math.max(0, idx - 30);
                    const end = Math.min(line.length, idx + hit.length + 64);
                    slice = (start > 0 ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : '');
                }
                return highlightQueryMatches(slice, hit);
            }
        }
    }

    if (matchMeta.matchedOcrLine) {
        const hit = findMatchedToken(matchMeta.matchedOcrLine.toLowerCase()) || queryLower;
        return `<span class="text-slate-400">OCR:</span> ${highlightQueryMatches(matchMeta.matchedOcrLine.slice(0, 104), hit)}`;
    }
    if (matchMeta.matchedTag) {
        const hit = findMatchedToken(matchMeta.matchedTag.toLowerCase()) || queryLower;
        return `<span class="text-slate-400">Tag:</span> ${highlightQueryMatches(matchMeta.matchedTag, hit)} · ${escapeHTML(statsText)}`;
    }
    if (matchMeta.matchedSubareaName) {
        const hit = findMatchedToken(matchMeta.matchedSubareaName.toLowerCase()) || queryLower;
        return `<span class="text-slate-400">Sotto-area:</span> ${highlightQueryMatches(matchMeta.matchedSubareaName, hit)} · ${escapeHTML(statsText)}`;
    }
    if (matchMeta.matchedSynapseTitle) {
        const hit = findMatchedToken(matchMeta.matchedSynapseTitle.toLowerCase()) || queryLower;
        return `<span class="text-slate-400">Sinapsi:</span> ${highlightQueryMatches(matchMeta.matchedSynapseTitle, hit)}`;
    }
    if (matchMeta.matchedLobeText) {
        const hit = findMatchedToken(matchMeta.matchedLobeText.toLowerCase()) || queryLower;
        return `<span class="text-slate-400">Ambiente:</span> ${highlightQueryMatches(matchMeta.matchedLobeText, hit)} · ${escapeHTML(statsText)}`;
    }
    return escapeHTML(statsText);
}

function renderSearchResults() {
    const listEl = document.getElementById('search-results-list');
    const countEl = document.getElementById('search-results-count');
    const sortRecentBtn = document.getElementById('btn-search-sort-recent');
    const sortAzBtn = document.getElementById('btn-search-sort-az');
    if (!listEl) return;

    if (sortRecentBtn) sortRecentBtn.classList.toggle('is-active', appState.searchSort !== 'alpha');
    if (sortAzBtn) sortAzBtn.classList.toggle('is-active', appState.searchSort === 'alpha');

    const q = appState.searchQuery.toLowerCase().trim();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const lobeFilter = appState.searchLobeFilter;
    const subFilter = lobeFilter !== 'ALL' ? (appState.searchSubareaFilter || 'ALL') : 'ALL';
    appState.searchHighlightNodeIds.clear();

    const neuronTitleMap = new Map();
    backendNeurons.forEach((n) => {
        neuronTitleMap.set(n.id, String(n.title || '').replace(/_/g, ' '));
    });

    const scored = [];
    backendNeurons.forEach((mem) => {
        const effLobe = getEffectiveLobe(mem);
        if (lobeFilter !== 'ALL' && effLobe !== lobeFilter) return;

        const subId = getEffectiveSubareaId(mem, effLobe);
        if (subFilter === '__NONE__' && subId) return;
        if (subFilter !== 'ALL' && subFilter !== '__NONE__' && subId !== subFilter) return;

        let score = 0;
        const titleClean = String(mem.title || '').replace(/_/g, ' ');
        const titleLower = titleClean.toLowerCase();
        const allCardsRaw = (mem.cards || []).map((c) => c.text || '').join('\n');
        const allCardsLower = allCardsRaw.toLowerCase();
        const ocrTexts = extractBoardOcrTexts(mem);
        const ocrLower = ocrTexts.join('\n').toLowerCase();
        const subareaName = getSubareaName(effLobe, subId);
        const subareaLower = subareaName.toLowerCase();
        const tags = extractBoardTags(mem, titleClean, allCardsRaw, ocrTexts);
        const tagsLower = tags.map((t) => t.toLowerCase());
        const lobeCfg = LOBE_CONFIG[effLobe];
        const lobeName = lobeCfg ? lobeCfg.name : effLobe;
        const lobeSub = lobeCfg ? lobeCfg.subtitle : '';

        let matchedSynapseTitle = null;
        let matchedLobeText = null;
        let matchedSubareaName = null;
        let matchedTag = null;
        let matchedOcrLine = null;

        if (!q) {
            score = 1;
        } else {
            const linkedTitles = (mem.linked_neurons || [])
                .map((lid) => neuronTitleMap.get(lid) || '')
                .filter(Boolean);
            const combinedHaystack = [
                titleLower,
                subareaLower,
                tagsLower.join(' '),
                allCardsLower,
                ocrLower,
                linkedTitles.join(' ').toLowerCase(),
                lobeName.toLowerCase(),
                lobeSub.toLowerCase()
            ].join('\n');

            // Multi-token deep match: ogni parola deve comparire da qualche parte nella lavagna
            const allTokensMatch = tokens.every((tok) => combinedHaystack.includes(tok));
            if (allTokensMatch) {
                score += 2;
                if (titleLower.includes(q)) score += 14;
                else if (tokens.some((t) => titleLower.includes(t))) score += 9;

                if (subareaLower && (subareaLower.includes(q) || tokens.some((t) => subareaLower.includes(t)))) {
                    score += 10;
                    matchedSubareaName = subareaName;
                }

                const hitTag = tags.find((t) => {
                    const tl = t.toLowerCase();
                    return tl.includes(q) || tokens.some((tok) => tl.includes(tok));
                });
                if (hitTag) {
                    score += 11;
                    matchedTag = hitTag;
                }

                if (allCardsLower.includes(q)) score += 8;
                else if (tokens.some((t) => allCardsLower.includes(t))) score += 6;

                if (ocrLower && (ocrLower.includes(q) || tokens.some((t) => ocrLower.includes(t)))) {
                    score += 8;
                    matchedOcrLine = ocrTexts.find((txt) => {
                        const l = txt.toLowerCase();
                        return l.includes(q) || tokens.some((t) => l.includes(t));
                    }) || ocrTexts[0];
                }

                for (const linkedTitle of linkedTitles) {
                    const lt = linkedTitle.toLowerCase();
                    if (lt.includes(q) || tokens.some((t) => lt.includes(t))) {
                        score += 5;
                        if (!matchedSynapseTitle) matchedSynapseTitle = linkedTitle;
                    }
                }

                if (lobeName.toLowerCase().includes(q) || tokens.some((t) => lobeName.toLowerCase().includes(t))) {
                    score += 4;
                    matchedLobeText = lobeName;
                } else if (lobeSub.toLowerCase().includes(q) || tokens.some((t) => lobeSub.toLowerCase().includes(t))) {
                    score += 4;
                    matchedLobeText = lobeSub;
                }
            }
        }

        if (score > 0) {
            scored.push({
                mem,
                score,
                effLobe,
                subareaName,
                titleClean,
                matchedSynapseTitle,
                matchedLobeText,
                matchedSubareaName,
                matchedTag,
                matchedOcrLine
            });
            if (q && mem._mappedNodeCode) appState.searchHighlightNodeIds.add(mem._mappedNodeCode);
        }
    });

    if (appState.searchSort === 'alpha') {
        scored.sort((a, b) => a.titleClean.localeCompare(b.titleClean, 'it', { sensitivity: 'base' }));
    } else {
        scored.sort((a, b) => b.score - a.score || getNeuronSortDate(b.mem).localeCompare(getNeuronSortDate(a.mem)));
    }

    if (countEl) {
        countEl.textContent = scored.length === 1 ? '1 risultato' : `${scored.length} risultati`;
    }

    listEl.innerHTML = '';

    if (scored.length === 0) {
        const emptyMsg = appState.searchQuery
            ? `Nessuna lavagna trovata per "${escapeHTML(appState.searchQuery)}".`
            : 'Nessuna lavagna presente in questo ambiente.';
        listEl.innerHTML = `<div class="p-4 text-center text-xs text-slate-400">${emptyMsg}</div>`;
        positionSearchPopover();
        return;
    }

    scored.forEach(({ mem, effLobe, subareaName, titleClean, matchedSynapseTitle, matchedLobeText, matchedSubareaName, matchedTag, matchedOcrLine }) => {
        const snippetHtml = extractBoardSnippet(mem, q, {
            matchedSynapseTitle,
            matchedLobeText,
            matchedSubareaName,
            matchedTag,
            matchedOcrLine
        });
        const lobeCfg = getLobeStyle(effLobe);
        const badgeColor = lobeCfg ? lobeCfg.hex : 'var(--accent-primary)';
        const lobeLabel = getLobeDisplayLabel(effLobe);
        const relTime = formatRelativeTime(getNeuronSortDate(mem));
        const titleHtml = highlightQueryMatches(titleClean || 'Appunto', q);

        const card = document.createElement('div');
        card.className = 'search-result-item';
        card.addEventListener('click', () => {
            focusAndOpenMemory(mem);
            closeSearchPalette();
        });
        card.innerHTML = `
            <div class="flex items-center justify-between gap-2 min-w-0">
                <span class="text-xs font-semibold text-white truncate">${titleHtml}</span>
                <div class="flex items-center gap-1-5 flex-shrink-0">
                    ${subareaName ? `<span class="text-9 font-mono-code px-1-5 py-0-5 rounded bg-glass-8 text-slate-200">${highlightQueryMatches(subareaName, q)}</span>` : ''}
                    <span class="inline-flex items-center gap-1 text-9 font-mono-code px-1-5 py-0-5 rounded bg-glass-10" style="color:${badgeColor};display:inline-flex;align-items:center;gap:4px;">
                        <span style="width:6px;height:6px;border-radius:999px;background:${badgeColor};flex-shrink:0;"></span>
                        <span>${escapeHTML(lobeLabel)}</span>
                    </span>
                    ${relTime ? `<span class="text-9 font-mono-code text-slate-500">${escapeHTML(relTime)}</span>` : ''}
                </div>
            </div>
            <p class="text-11 text-slate-300 leading-snug truncate">${snippetHtml}</p>
        `;
        listEl.appendChild(card);
    });
    positionSearchPopover();
}

function focusAndOpenMemory(mem) {
    if (!mem) return;
    toggleArchiveDrawer(false);
    if (appState.cortexOpen) toggleCortexView(false);
    if (brainEngine) {
        const neuronObj = brainEngine.focusNeuronByMemId(mem.id);
        if (neuronObj) {
            if (neuronObj.spineStage > appState.spineExtension) {
                const targetExt = Math.min(100, Math.ceil(neuronObj.spineStage * 100) + 12);
                setSpineExtension(targetExt);
            }
            appState.searchHighlightNodeIds.clear();
            appState.searchHighlightNodeIds.add(neuronObj.id);
            openExistingNeuron(mem, neuronObj.id, true);
            return;
        }
    }
    openExistingNeuron(mem, mem.node_code || 'SYNC', true);
}

// ----------------------------------------------------------------------------
// ARCHIVIO LAVAGNE (OVERLAY DRAWER)
// ----------------------------------------------------------------------------
function toggleArchiveDrawer(forceState) {
    const drawer = document.getElementById('archive-drawer');
    const backdrop = document.getElementById('archive-backdrop');
    if (!drawer || !backdrop) return;
    const show = typeof forceState === 'boolean' ? forceState : drawer.classList.contains('hidden');

    if (show) {
        closeBoardPopovers();
        renderArchiveList();
        drawer.classList.remove('hidden');
        backdrop.classList.remove('hidden');
    } else {
        drawer.classList.add('hidden');
        backdrop.classList.add('hidden');
    }
}

function renderArchiveLobeChips() {
    const chipsEl = document.getElementById('archive-lobe-chips');
    if (!chipsEl) return;

    const counts = {};
    LOBE_ORDER.forEach((k) => { counts[k] = 0; });
    backendNeurons.forEach((m) => {
        const k = getEffectiveLobe(m);
        counts[k] = (counts[k] || 0) + 1;
    });

    const isAll = !appState.isolatedLobe;
    let html = `
        <button type="button" data-archive-lobe="ALL" class="search-lobe-chip ${isAll ? 'is-active' : ''}" style="--chip-color:var(--accent-primary);">
            <span class="search-lobe-chip-label">Tutti</span>
            <span class="search-lobe-chip-count">· ${backendNeurons.length}</span>
        </button>
    `;

    LOBE_ORDER.forEach((lobeKey) => {
        const cfg = LOBE_CONFIG[lobeKey];
        const active = appState.isolatedLobe === lobeKey;
        html += `
            <button type="button" data-archive-lobe="${lobeKey}" class="search-lobe-chip ${active ? 'is-active' : ''}" style="--chip-color:${cfg.hex};">
                <span class="search-lobe-chip-dot" style="background:${cfg.hex};box-shadow:0 0 8px ${cfg.hex};"></span>
                <span class="search-lobe-chip-label">${escapeHTML(getLobeDisplayLabel(lobeKey))}</span>
                <span class="search-lobe-chip-count">· ${counts[lobeKey] || 0}</span>
            </button>
        `;
    });

    chipsEl.innerHTML = html;
    chipsEl.querySelectorAll('[data-archive-lobe]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const target = btn.dataset.archiveLobe;
            setIsolatedLobe(target === 'ALL' ? null : target);
        });
    });
}

function renderArchiveSubareaChips() {
    const chipsEl = document.getElementById('archive-subarea-chips');
    if (!chipsEl) return;

    const lobeKey = appState.isolatedLobe;
    if (!lobeKey || !LOBE_CONFIG[lobeKey]) {
        appState.archiveSubareaFilter = 'ALL';
        chipsEl.classList.add('hidden');
        chipsEl.innerHTML = '';
        return;
    }

    const subareas = getSubareasForLobe(lobeKey);
    if (
        appState.archiveSubareaFilter !== 'ALL' &&
        appState.archiveSubareaFilter !== '__NONE__' &&
        !subareas.some((s) => s.id === appState.archiveSubareaFilter)
    ) {
        appState.archiveSubareaFilter = 'ALL';
    }

    chipsEl.classList.remove('hidden');
    chipsEl.innerHTML = buildSubareaFilterStripHtml(lobeKey, appState.archiveSubareaFilter);
    chipsEl.querySelectorAll('[data-subarea]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            appState.archiveSubareaFilter = btn.dataset.subarea || 'ALL';
            renderArchiveList();
        });
    });
}

function renderArchiveList() {
    renderArchiveLobeChips();
    renderArchiveSubareaChips();

    const lobeFiltered = appState.isolatedLobe
        ? backendNeurons.filter((m) => getEffectiveLobe(m) === appState.isolatedLobe)
        : backendNeurons;

    const subFilter = appState.isolatedLobe ? (appState.archiveSubareaFilter || 'ALL') : 'ALL';
    const filtered = subFilter === 'ALL'
        ? lobeFiltered
        : lobeFiltered.filter((m) => {
            const sid = getEffectiveSubareaId(m, appState.isolatedLobe);
            return subFilter === '__NONE__' ? !sid : sid === subFilter;
        });

    const lbl = document.getElementById('archive-count-lbl');
    if (lbl) lbl.textContent = lobeFiltered.length;
    const container = document.getElementById('archive-list-container');
    if (!container) return;
    container.innerHTML = '';

    if (filtered.length === 0) {
        if (appState.isolatedLobe && LOBE_CONFIG[appState.isolatedLobe]) {
            const isoLabel = getLobeDisplayLabel(appState.isolatedLobe);
            const activeSubObj = (subFilter !== 'ALL' && subFilter !== '__NONE__')
                ? getSubareasForLobe(appState.isolatedLobe).find((s) => s.id === subFilter)
                : null;
            const scopeLabel = activeSubObj
                ? `${isoLabel} · ${activeSubObj.name}`
                : (subFilter === '__NONE__' ? `${isoLabel} · Generale` : isoLabel);
            const emptyBox = document.createElement('div');
            emptyBox.className = 'py-6 px-3 text-center flex flex-col items-center gap-2-5';
            emptyBox.innerHTML = `
                <p class="text-xs text-slate-400">Nessuna lavagna in <strong>${escapeHTML(scopeLabel)}</strong>.</p>
                <button type="button" class="liquid-btn px-3-5 py-2 rounded-xl text-11 font-mono-code font-semibold cursor-pointer">+ Nuova in ${escapeHTML(scopeLabel)}</button>
            `;
            emptyBox.querySelector('button').addEventListener('click', () => {
                createNewBoardNote(appState.isolatedLobe, null, null, true, activeSubObj ? activeSubObj.id : null);
            });
            container.appendChild(emptyBox);
        } else {
            container.innerHTML = `<p class="text-xs text-slate-400 py-6 text-center">Nessuna lavagna salvata.</p>`;
        }
        return;
    }

    const sorted = [...filtered].sort((a, b) => getNeuronSortDate(b).localeCompare(getNeuronSortDate(a)));
    sorted.forEach((mem) => {
        const strokeCount = (mem.strokes || []).length;
        const cardCount = (mem.cards || []).length;
        const imgCount = (mem.images || []).length;
        const effLobe = getEffectiveLobe(mem);
        const lobeCfg = getLobeStyle(effLobe);
        const badgeColor = lobeCfg ? lobeCfg.hex : 'var(--accent-primary)';
        const isCurrent = mem.id === appState.activeNeuronId;
        const relTime = formatRelativeTime(getNeuronSortDate(mem));

        const row = document.createElement('div');
        row.className = `p-3 rounded-2xl bg-glass-4 hover-row border-1 flex items-center justify-between gap-2 transition ${isCurrent ? 'ring-1-white' : ''}`;

        const info = document.createElement('div');
        info.className = 'min-w-0 flex-1 cursor-pointer';
        info.addEventListener('click', () => focusAndOpenMemory(mem));
        const subName = getSubareaName(effLobe, getEffectiveSubareaId(mem, effLobe));
        info.innerHTML = `
            <div class="flex items-center gap-2 flex-wrap">
                <span class="text-9 font-mono-code px-1-5 py-0-5 rounded bg-glass-10" style="color:${badgeColor}">${escapeHTML(getLobeDisplayLabel(effLobe))}</span>
                ${subName ? `<span class="text-9 font-mono-code px-1-5 py-0-5 rounded bg-glass-6 text-slate-200">${escapeHTML(subName)}</span>` : ''}
                <span class="text-10 font-mono-code text-slate-400">${strokeCount} tratti · ${cardCount} note${imgCount ? ` · ${imgCount} img` : ''}</span>
                ${relTime ? `<span class="text-9 font-mono-code text-slate-500 ml-auto">${escapeHTML(relTime)}</span>` : ''}
            </div>
            <h4 class="text-xs font-semibold text-white truncate mt-1">${escapeHTML(mem.title.replace(/_/g, ' '))}</h4>
        `;

        const actions = document.createElement('div');
        actions.className = 'flex items-center gap-1 flex-shrink-0';

        const splitBtn = document.createElement('button');
        splitBtn.type = 'button';
        splitBtn.className = 'px-2 py-1 rounded-lg bg-glass-6 hover-bg text-slate-300 text-10 font-mono-code cursor-pointer flex items-center';
        splitBtn.innerHTML = `<svg style="width:12px;height:12px;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/></svg>`;
        splitBtn.title = 'Apri come riferimento (Split sola lettura)';
        splitBtn.setAttribute('aria-label', 'Apri in Split sola lettura');
        splitBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            toggleArchiveDrawer(false);
            if (appState.activeView !== 'board') switchView('board');
            if (splitRefCtrl) splitRefCtrl.open(mem.id);
        });

        const dup = document.createElement('button');
        dup.type = 'button';
        dup.className = 'px-2 py-1 rounded-lg bg-glass-6 hover-bg text-slate-300 text-10 font-mono-code cursor-pointer flex items-center';
        dup.innerHTML = ICON_DUPLICATE_XS;
        dup.title = 'Duplica lavagna';
        dup.setAttribute('aria-label', 'Duplica lavagna');
        dup.addEventListener('click', (ev) => {
            ev.stopPropagation();
            duplicateNeuronById(mem.id);
        });

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'px-2 py-1 rounded-lg bg-rose-tint-15 hover-del text-rose-300 text-10 font-mono-code cursor-pointer';
        del.textContent = '✕';
        del.title = 'Elimina lavagna';
        del.addEventListener('click', (ev) => {
            ev.stopPropagation();
            deleteNeuronById(mem.id);
        });

        actions.appendChild(splitBtn);
        actions.appendChild(dup);
        actions.appendChild(del);
        row.appendChild(info);
        row.appendChild(actions);
        container.appendChild(row);
    });
}

// ----------------------------------------------------------------------------
// MIDOLLO SPINALE & RINOMINA INLINE
// ----------------------------------------------------------------------------
function setSpineExtension(val) {
    const num = Math.max(0, Math.min(100, parseInt(val, 10) || 0));
    appState.spineExtension = num / 100;
    const slider = document.getElementById('spine-slider');
    const lbl = document.getElementById('spine-val-label');
    if (slider) slider.value = num;
    if (lbl) lbl.textContent = `${num}%`;
    if (brainEngine) brainEngine.emitStats();
}

function startInlineRename() {
    if (!appState.activeNeuronId || isRenamingInline) return;
    isRenamingInline = true;
    const titleEl = document.getElementById('active-neuron-title');
    const inputEl = document.getElementById('inline-rename-input');
    inputEl.value = titleEl.textContent.trim();
    titleEl.classList.add('hidden');
    inputEl.classList.remove('hidden');
    inputEl.focus();
    inputEl.select();
}

async function commitInlineRename() {
    if (!isRenamingInline) return;
    isRenamingInline = false;
    const titleEl = document.getElementById('active-neuron-title');
    const inputEl = document.getElementById('inline-rename-input');
    const currentTitle = titleEl.textContent.trim();
    const nextTitle = inputEl.value.trim();

    inputEl.classList.add('hidden');
    titleEl.classList.remove('hidden');

    if (!nextTitle || nextTitle === currentTitle || !appState.activeNeuronId) return;
    const mem = backendNeurons.find((n) => n.id === appState.activeNeuronId);
    if (!mem) return;

    mem.title = nextTitle;
    titleEl.textContent = nextTitle;
    updateActiveBoardContext(mem);
    await ThalamDB.putNeuron(mem);
    syncConnectomeAndViews();
}

// ----------------------------------------------------------------------------
// MODALE IMPOSTAZIONI
// ----------------------------------------------------------------------------
function populateGeminiModelSelect(models = [], selectedModelId = '') {
    const sel = document.getElementById('set-gemini-model');
    if (!sel) return;
    const cleanSelected = String(selectedModelId || '').trim();
    const list = [];
    const seen = new Set();

    if (Array.isArray(models)) {
        for (const m of models) {
            const id = String(m || '').trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            list.push(id);
        }
    }
    if (cleanSelected && !seen.has(cleanSelected)) {
        list.unshift(cleanSelected);
    }

    sel.innerHTML = [
        '<option value="">Automatico (più recente)</option>',
        ...list.map((id) => `<option value="${escapeHTML(id)}">${escapeHTML(id)}</option>`)
    ].join('');
    sel.value = cleanSelected;
}

function updateSettingsOcrStatusBadge() {
    const ocrStatus = document.getElementById('settings-ocr-status');
    const apiKeyInp = document.getElementById('set-gemini-api-key');
    const aiToggle = document.getElementById('set-use-ai-vision');
    if (!ocrStatus) return;
    const hasKey = Boolean(apiKeyInp && apiKeyInp.value.trim());
    const useAi = Boolean(aiToggle && aiToggle.checked);
    if (hasKey && useAi) {
        ocrStatus.textContent = 'AI Vision';
        ocrStatus.classList.remove('text-slate-400');
        ocrStatus.classList.add('text-emerald-300');
    } else {
        ocrStatus.textContent = 'OCR Locale';
        ocrStatus.classList.remove('text-emerald-300');
        ocrStatus.classList.add('text-slate-400');
    }
}

function openSettingsModal() {
    const grid = document.getElementById('settings-lobes-grid');
    grid.innerHTML = LOBE_ORDER.map((k) => {
        const cfg = LOBE_CONFIG[k];
        return `
            <div class="p-2-5 rounded-xl bg-glass-4 border-1">
                <div class="flex items-center gap-1-5 mb-1">
                    <span class="w-2 h-2 rounded-full" style="background:${cfg.hex}"></span>
                    <span class="text-10 font-mono-code text-slate-300">${cfg.name}</span>
                </div>
                <input type="text" data-lobe-sub="${k}" value="${escapeHTML(cfg.subtitle)}"
                    class="w-full bg-black-40 border-15 rounded-lg px-2-5 py-1 text-xs text-white focus-border select-text">
            </div>
        `;
    }).join('');

    const backupLbl = document.getElementById('settings-last-backup-label');
    if (backupLbl) backupLbl.textContent = formatLastBackupLabel(lastBackupTimestamp);

    document.getElementById('set-snap-delay').value = appState.snapDelayMs;
    document.getElementById('set-snap-val').textContent = `${appState.snapDelayMs} ms`;
    document.getElementById('set-grid-style').value = appState.gridStyle;
    document.getElementById('set-paper-theme').value = appState.paperTheme;
    document.getElementById('set-input-mode').value = appState.inputMode;
    document.getElementById('set-dock-side').value = appState.dockSide;

    const autoBackupToggle = document.getElementById('set-auto-backup-enabled');
    if (autoBackupToggle) {
        autoBackupToggle.checked = Boolean(appState.autoBackupEnabled);
    }

    const apiKeyInp = document.getElementById('set-gemini-api-key');
    const aiToggle = document.getElementById('set-use-ai-vision');
    const toggleVisBtn = document.getElementById('btn-toggle-gemini-key');
    if (apiKeyInp) {
        apiKeyInp.type = 'password';
        apiKeyInp.value = appState.ocrPrefs.geminiApiKey || '';
    }
    if (toggleVisBtn) toggleVisBtn.textContent = 'Mostra';
    if (aiToggle) {
        aiToggle.checked = Boolean(appState.ocrPrefs.useAiVision);
        aiToggle.dataset.userTouched = '';
    }
    populateGeminiModelSelect(appState.ocrPrefs.availableModels || [], appState.ocrPrefs.modelId || '');
    updateSettingsOcrStatusBadge();
    const testResEl = document.getElementById('gemini-key-test-result');
    if (testResEl) {
        testResEl.classList.add('hidden');
        testResEl.textContent = '';
    }
    refreshStorageInfoUI();

    document.getElementById('settings-modal').classList.remove('hidden');
}

function closeSettingsModal() {
    document.getElementById('settings-modal').classList.add('hidden');
}

async function saveSettingsFromModal() {
    document.querySelectorAll('[data-lobe-sub]').forEach((inp) => {
        const k = inp.dataset.lobeSub;
        if (LOBE_CONFIG[k]) {
            LOBE_CONFIG[k].subtitle = inp.value.trim() || DEFAULT_LOBE_CONFIG[k].subtitle;
        }
    });

    appState.snapDelayMs = parseInt(document.getElementById('set-snap-delay').value, 10) || 450;
    if (boardCtrl) boardCtrl.setSnapDelay(appState.snapDelayMs);

    setGridStyle(document.getElementById('set-grid-style').value || 'dots', false);
    setPaperTheme(document.getElementById('set-paper-theme').value || 'obsidian', false);
    setInputMode(document.getElementById('set-input-mode').value || 'pen-touch', false);
    setDockSide(document.getElementById('set-dock-side').value || 'right', false);

    const autoBackupToggle = document.getElementById('set-auto-backup-enabled');
    if (autoBackupToggle) {
        appState.autoBackupEnabled = Boolean(autoBackupToggle.checked);
    }

    const apiKeyInp = document.getElementById('set-gemini-api-key');
    const aiToggle = document.getElementById('set-use-ai-vision');
    const modelSel = document.getElementById('set-gemini-model');
    const prevKey = String(appState.ocrPrefs.geminiApiKey || '').trim();
    const nextKey = apiKeyInp ? apiKeyInp.value.trim() : prevKey;
    let nextUseAi = aiToggle ? Boolean(aiToggle.checked) : Boolean(appState.ocrPrefs.useAiVision);
    if (!nextKey) nextUseAi = false;
    else if (!prevKey && nextKey && aiToggle && !aiToggle.dataset.userTouched) nextUseAi = true;

    const nextModelId = nextKey && modelSel ? modelSel.value.trim() : '';
    const nextAvailableModels = nextKey
        ? (Array.isArray(appState.ocrPrefs.availableModels) ? appState.ocrPrefs.availableModels : [])
        : [];

    appState.ocrPrefs = {
        geminiApiKey: nextKey,
        useAiVision: nextUseAi,
        modelId: nextModelId,
        availableModels: nextAvailableModels
    };

    await persistLobeSubtitles();
    await persistBoardPrefs();
    await persistOcrPrefs();
    if (ThalamDB.db) {
        await ThalamDB.setMeta('auto_backup_enabled', appState.autoBackupEnabled);
    }

    syncLobeSelectOptions();
    updateIsolatedLobeUI();
    const activeMem = backendNeurons.find((n) => n.id === appState.activeNeuronId);
    if (activeMem) updateActiveBoardContext(activeMem);
    renderArchiveList();
    if (appState.cortexOpen) renderCortexLanes();
    const searchPop = document.getElementById('search-results-popover');
    if (searchPop && !searchPop.classList.contains('hidden')) {
        renderSearchLobeFilters();
        renderSearchIsolateBar();
        renderSearchResults();
    }
    closeSettingsModal();
    showToast('✓ Impostazioni salvate');
}

// ----------------------------------------------------------------------------
// BINDING EVENTI DOM
// ----------------------------------------------------------------------------
function bindUIEvents() {
    // Vista 1: Header 3D & CORTEX
    document.getElementById('cortex-toggle-btn').addEventListener('click', () => toggleCortexView());
    document.getElementById('btn-cortex-back').addEventListener('click', () => toggleCortexView(false));
    document.getElementById('board-edge-tab').addEventListener('click', () => switchView('board'));

    // Backup, Condivisione, Ripristino Sicuro & Banner Aggiornamento
    document.getElementById('btn-export-vault').addEventListener('click', exportVaultBackup);
    document.getElementById('btn-share-vault').addEventListener('click', shareVaultBackup);
    document.getElementById('btn-backup-now').addEventListener('click', exportVaultBackup);
    document.getElementById('btn-dismiss-backup').addEventListener('click', (e) => {
        e.stopPropagation();
        backupReminderDismissedThisSession = true;
        updateBackupReminderUI();
    });
    document.getElementById('vault-import-input').addEventListener('change', importVaultBackup);

    document.getElementById('btn-import-merge').addEventListener('click', () => executeBackupImport('merge'));
    document.getElementById('btn-import-replace').addEventListener('click', () => executeBackupImport('replace'));
    document.getElementById('btn-import-cancel').addEventListener('click', closeImportBackupModal);
    document.getElementById('btn-import-close').addEventListener('click', closeImportBackupModal);
    document.getElementById('import-backup-modal').addEventListener('click', (e) => {
        if (e.target === e.currentTarget) closeImportBackupModal();
    });

    document.getElementById('btn-sw-update-now').addEventListener('click', () => {
        hideSwUpdateBanner();
        if (swRegistration && swRegistration.waiting) {
            swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
            setTimeout(() => {
                if (!swReloading) window.location.reload();
            }, 900);
        } else {
            window.location.reload();
        }
    });
    document.getElementById('btn-sw-update-dismiss').addEventListener('click', hideSwUpdateBanner);

    // Badge Uscita Isolamento Ambiente
    document.getElementById('btn-exit-isolated-brain').addEventListener('click', () => setIsolatedLobe(null));
    document.getElementById('btn-exit-isolated-board').addEventListener('click', () => setIsolatedLobe(null));

    // Ricerca Full-Text Tablet-First
    const searchInput = document.getElementById('vault-search-input');
    const clearSearchBtn = document.getElementById('clear-search-btn');
    searchInput.addEventListener('focus', () => openSearchPalette({ syncIsolation: true }));
    searchInput.addEventListener('input', (e) => {
        appState.searchQuery = e.target.value.trim();
        clearSearchBtn.classList.toggle('hidden', !appState.searchQuery);
        openSearchPalette({ syncIsolation: true });
    });
    clearSearchBtn.addEventListener('click', () => {
        searchInput.value = '';
        appState.searchQuery = '';
        appState.searchHighlightNodeIds.clear();
        clearSearchBtn.classList.add('hidden');
        renderSearchResults();
    });
    document.getElementById('btn-close-search').addEventListener('click', closeSearchPalette);
    document.getElementById('btn-search-sort-recent').addEventListener('click', (e) => {
        e.stopPropagation();
        appState.searchSort = 'recent';
        renderSearchResults();
    });
    document.getElementById('btn-search-sort-az').addEventListener('click', (e) => {
        e.stopPropagation();
        appState.searchSort = 'alpha';
        renderSearchResults();
    });

    // Midollo & Reset 3D
    document.getElementById('spine-slider').addEventListener('input', (e) => setSpineExtension(e.target.value));
    document.getElementById('btn-spine-expand').addEventListener('click', () => {
        const nextVal = appState.spineExtension > 0.9 ? 35 : 100;
        setSpineExtension(nextVal);
        if (brainEngine) brainEngine.animateSpineFocus(nextVal === 100);
    });
    document.getElementById('btn-brain-reset').addEventListener('click', () => {
        appState.searchHighlightNodeIds.clear();
        if (brainEngine) brainEngine.resetView();
    });

    // 4 Temi THALAM
    document.querySelectorAll('.theme-orb').forEach((orb) => {
        orb.addEventListener('click', () => setTheme(orb.dataset.orb, true));
    });

    // Vista 2: Header Lavagna & Azioni Rapide
    document.getElementById('btn-back-to-3d').addEventListener('click', () => switchView('brain'));
    document.getElementById('active-neuron-title').addEventListener('click', startInlineRename);
    const renameInp = document.getElementById('inline-rename-input');
    renameInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); renameInp.blur(); }
        else if (e.key === 'Escape') {
            e.preventDefault();
            isRenamingInline = false;
            renameInp.classList.add('hidden');
            document.getElementById('active-neuron-title').classList.remove('hidden');
        }
    });
    renameInp.addEventListener('blur', commitInlineRename);

    document.getElementById('active-lobe-select').addEventListener('change', (e) => {
        if (appState.activeNeuronId) moveMemoryToLobe(appState.activeNeuronId, e.target.value);
    });
    const subareaSel = document.getElementById('active-subarea-select');
    if (subareaSel) {
        subareaSel.addEventListener('change', (e) => {
            if (appState.activeNeuronId) setNeuronSubarea(appState.activeNeuronId, e.target.value || null);
        });
    }
    document.addEventListener('click', (e) => {
        const pop = document.getElementById('subarea-quick-popover');
        if (!pop || pop.classList.contains('hidden')) return;
        if (!pop.contains(e.target) && !e.target.closest('.card-subarea-badge')) {
            closeSubareaQuickPopover();
        }
    });

    // Sinapsi (pulsante rimosso dalla top bar mobile; listener protetti per retrocompatibilità)
    const synBtn = document.getElementById('synapse-link-btn');
    const synCloseBtn = document.getElementById('btn-close-synapse');
    const synSearchInp = document.getElementById('synapse-search-input');
    const synPickerList = document.getElementById('synapse-picker-list');
    const attachBar = document.getElementById('note-attachments-bar');
    if (synBtn) synBtn.addEventListener('click', (e) => toggleSynapsePicker(e));
    if (synCloseBtn) synCloseBtn.addEventListener('click', (e) => toggleSynapsePicker(e, false));
    if (synSearchInp) synSearchInp.addEventListener('input', renderSynapsePickerList);
    if (synPickerList) {
        synPickerList.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-toggle-link]');
            if (btn) toggleLinkedNeuron(btn.dataset.toggleLink);
        });
    }
    if (attachBar) {
        attachBar.addEventListener('click', (e) => {
            const jumpBtn = e.target.closest('[data-jump-neuron]');
            if (jumpBtn) {
                const target = backendNeurons.find((n) => n.id === jumpBtn.dataset.jumpNeuron);
                if (target) focusAndOpenMemory(target);
                return;
            }
            const unlinkBtn = e.target.closest('[data-unlink-neuron]');
            if (unlinkBtn) toggleLinkedNeuron(unlinkBtn.dataset.unlinkNeuron);
        });
    }

    // Archivio, Nuova Lavagna, PDF, Centra, Zen
    document.getElementById('btn-archive-toggle').addEventListener('click', () => toggleArchiveDrawer());
    document.getElementById('btn-close-archive').addEventListener('click', () => toggleArchiveDrawer(false));
    document.getElementById('archive-backdrop').addEventListener('click', () => toggleArchiveDrawer(false));
    document.getElementById('btn-new-board').addEventListener('click', () => createNewBoardNote());
    document.getElementById('btn-center-board').addEventListener('click', () => {
        if (boardCtrl) boardCtrl.centerView();
    });
    document.getElementById('btn-zen-mode').addEventListener('click', () => setZenMode(true));
    document.getElementById('btn-exit-zen').addEventListener('click', () => setZenMode(false));

    document.getElementById('btn-export-pdf').addEventListener('click', () => {
        if (!boardCtrl) return;
        const snap = boardCtrl.getSnapshot();
        const title = document.getElementById('active-neuron-title').textContent || 'Lavagna_THALAM';
        exportBoardToPDF({
            strokes: snap.strokes,
            cards: snap.cards,
            images: snap.images,
            title,
            onToast: showToast
        });
    });

    // Pannello Riferimento / Split interno (sola lettura)
    const splitRefBtn = document.getElementById('btn-split-reference');
    if (splitRefBtn) {
        splitRefBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            try {
                if (!splitRefCtrl) {
                    console.error('[THALAM Split] Controller non inizializzato');
                    showToast('Errore: pannello Split non inizializzato');
                    return;
                }
                splitRefCtrl.toggle();
            } catch (err) {
                console.error('[THALAM Split] Errore apertura pannello:', err);
                showToast('Errore apertura pannello Split');
            }
        });
    }

    // Importazione PDF -> Lavagna (trigger & modale)
    const cortexPdfBtn = document.getElementById('btn-cortex-import-pdf');
    if (cortexPdfBtn) {
        cortexPdfBtn.addEventListener('click', () => triggerPdfImportPicker());
    }
    const archivePdfBtn = document.getElementById('btn-archive-import-pdf');
    if (archivePdfBtn) {
        archivePdfBtn.addEventListener('click', () => {
            const sub = (appState.isolatedLobe && appState.archiveSubareaFilter !== 'ALL' && appState.archiveSubareaFilter !== '__NONE__')
                ? appState.archiveSubareaFilter
                : null;
            triggerPdfImportPicker({ lobeKey: appState.isolatedLobe, subareaId: sub });
        });
    }
    const pdfFileInp = document.getElementById('pdf-import-input');
    if (pdfFileInp) {
        pdfFileInp.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            e.target.value = '';
            if (file) openPdfImportModalFromFile(file);
        });
    }
    const pdfCloseBtn = document.getElementById('btn-pdf-import-close');
    const pdfCancelBtn = document.getElementById('btn-pdf-import-cancel');
    const pdfConfirmBtn = document.getElementById('btn-pdf-import-confirm');
    const pdfLobeSel = document.getElementById('pdf-import-lobe');
    const pdfRangeInp = document.getElementById('pdf-range-input');
    const pdfSelAllBtn = document.getElementById('btn-pdf-select-all');
    const pdfSelNoneBtn = document.getElementById('btn-pdf-select-none');
    if (pdfCloseBtn) pdfCloseBtn.addEventListener('click', closePdfImportModal);
    if (pdfCancelBtn) pdfCancelBtn.addEventListener('click', closePdfImportModal);
    if (pdfConfirmBtn) pdfConfirmBtn.addEventListener('click', executePdfImport);
    if (pdfLobeSel) {
        pdfLobeSel.addEventListener('change', () => {
            populatePdfImportSubareaSelect(pdfLobeSel.value, null);
        });
    }
    if (pdfRangeInp) {
        pdfRangeInp.addEventListener('input', updatePdfImportSelectionSummary);
    }
    document.querySelectorAll('[data-pdf-render-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
            if (pdfImportSession && pdfImportSession.importing) return;
            setPdfImportRenderMode(btn.dataset.pdfRenderMode || 'vector');
        });
    });
    const pdfThrSlider = document.getElementById('pdf-white-threshold');
    const pdfAdaptDark = document.getElementById('pdf-adapt-dark-ink');
    if (pdfThrSlider) pdfThrSlider.addEventListener('input', updatePdfWhiteRemovalPreview);
    if (pdfAdaptDark) pdfAdaptDark.addEventListener('change', updatePdfWhiteRemovalPreview);
    document.querySelectorAll('.pdf-mode-tab').forEach((btn) => {
        btn.addEventListener('click', () => setPdfImportMode(btn.dataset.pdfMode || 'all'));
    });
    if (pdfSelAllBtn) {
        pdfSelAllBtn.addEventListener('click', () => {
            if (!pdfImportSession || pdfImportSession.importing) return;
            pdfImportSession.pickedPages = new Set(Array.from({ length: pdfImportSession.numPages }, (_, i) => i + 1));
            document.querySelectorAll('#pdf-pages-grid [data-pick-page]').forEach((b) => b.classList.add('is-selected'));
            updatePdfImportSelectionSummary();
        });
    }
    if (pdfSelNoneBtn) {
        pdfSelNoneBtn.addEventListener('click', () => {
            if (!pdfImportSession || pdfImportSession.importing) return;
            pdfImportSession.pickedPages.clear();
            document.querySelectorAll('#pdf-pages-grid [data-pick-page]').forEach((b) => b.classList.remove('is-selected'));
            updatePdfImportSelectionSummary();
        });
    }

    // Dock Strumenti Verticale
    document.querySelectorAll('.dock-tool-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            if (boardCtrl) boardCtrl.setTool(btn.dataset.tool);
        });
    });

    document.getElementById('btn-open-color-picker').addEventListener('click', (e) => {
        e.stopPropagation();
        const pop = document.getElementById('color-picker-popover');
        const paperPop = document.getElementById('paper-theme-popover');
        if (paperPop) paperPop.classList.add('hidden');
        if (boardCtrl) boardCtrl.setPickerTarget('pen');
        pop.classList.toggle('hidden');
    });
    document.getElementById('btn-close-color-picker').addEventListener('click', () => {
        document.getElementById('color-picker-popover').classList.add('hidden');
    });

    const sizeSlider = document.getElementById('pen-size-slider');
    const sizeVal = document.getElementById('pen-size-val');
    const sizeBadge = document.getElementById('dock-size-badge');

    const updateSizeUI = (sz) => {
        const val = parseFloat(sz) || 2.4;
        if (boardCtrl) boardCtrl.setSize(val);
        if (sizeSlider) sizeSlider.value = val;
        if (sizeVal) sizeVal.textContent = `${val.toFixed(1)} px`;
        if (sizeBadge) sizeBadge.textContent = val.toFixed(1);
        document.querySelectorAll('.pen-size-btn').forEach((b) => {
            const match = Math.abs(parseFloat(b.dataset.size) - val) < 0.35;
            b.className = match
                ? 'pen-size-btn px-2 py-1 rounded-lg text-10 font-mono-code bg-glass-20 text-white cursor-pointer'
                : 'pen-size-btn px-2 py-1 rounded-lg text-10 font-mono-code bg-glass-5 text-slate-300 cursor-pointer';
        });
    };

    sizeSlider.addEventListener('input', (e) => updateSizeUI(e.target.value));
    document.querySelectorAll('.pen-size-btn').forEach((btn) => {
        btn.addEventListener('click', () => updateSizeUI(btn.dataset.size));
    });

    // Popover Sfondo Foglio & Griglia
    document.getElementById('btn-open-paper-picker').addEventListener('click', (e) => {
        e.stopPropagation();
        const pop = document.getElementById('paper-theme-popover');
        const colPop = document.getElementById('color-picker-popover');
        if (colPop) colPop.classList.add('hidden');
        pop.classList.toggle('hidden');
    });
    document.getElementById('btn-close-paper-picker').addEventListener('click', () => {
        document.getElementById('paper-theme-popover').classList.add('hidden');
    });
    document.querySelectorAll('.paper-theme-btn').forEach((btn) => {
        btn.addEventListener('click', () => setPaperTheme(btn.dataset.paper, true));
    });
    document.querySelectorAll('.quick-grid-btn').forEach((btn) => {
        btn.addEventListener('click', () => setGridStyle(btn.dataset.grid, true));
    });

    // Inserimenti, Undo/Redo, Palm Rejection, Swap Dock
    document.getElementById('btn-add-text-card').addEventListener('click', () => {
        if (boardCtrl) boardCtrl.addTextCard();
    });
    document.getElementById('board-image-input').addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (file && boardCtrl) boardCtrl.insertImage(file);
        e.target.value = '';
    });
    document.getElementById('btn-toggle-img-edit').addEventListener('click', () => {
        if (boardCtrl) boardCtrl.toggleImageEditMode();
    });
    document.getElementById('btn-undo').addEventListener('click', () => {
        if (boardCtrl) boardCtrl.undo();
    });
    document.getElementById('btn-redo').addEventListener('click', () => {
        if (boardCtrl) boardCtrl.redo();
    });
    document.getElementById('btn-toggle-input-mode').addEventListener('click', () => {
        setInputMode(appState.inputMode === 'pen-only' ? 'pen-touch' : 'pen-only', true);
    });
    document.getElementById('btn-swap-dock-side').addEventListener('click', () => {
        setDockSide(appState.dockSide === 'right' ? 'left' : 'right', true);
    });

    // Modale Impostazioni
    document.getElementById('btn-open-settings').addEventListener('click', openSettingsModal);
    document.getElementById('btn-close-settings').addEventListener('click', closeSettingsModal);
    document.getElementById('btn-cancel-settings').addEventListener('click', closeSettingsModal);
    document.getElementById('btn-save-settings').addEventListener('click', saveSettingsFromModal);
    document.getElementById('set-snap-delay').addEventListener('input', (e) => {
        document.getElementById('set-snap-val').textContent = `${e.target.value} ms`;
    });
    document.getElementById('btn-settings-export').addEventListener('click', exportVaultBackup);
    document.getElementById('btn-settings-share-backup').addEventListener('click', shareVaultBackup);
    document.getElementById('settings-import-input').addEventListener('change', importVaultBackup);
    document.getElementById('btn-force-app-update').addEventListener('click', forceAppUpdateWithoutDataLoss);

    const geminiKeyInp = document.getElementById('set-gemini-api-key');
    const geminiModelSel = document.getElementById('set-gemini-model');
    const aiVisionToggle = document.getElementById('set-use-ai-vision');
    const toggleKeyBtn = document.getElementById('btn-toggle-gemini-key');
    const testKeyBtn = document.getElementById('btn-test-gemini-key');
    const testKeyRes = document.getElementById('gemini-key-test-result');
    if (toggleKeyBtn && geminiKeyInp) {
        toggleKeyBtn.addEventListener('click', () => {
            const isHidden = geminiKeyInp.type === 'password';
            geminiKeyInp.type = isHidden ? 'text' : 'password';
            toggleKeyBtn.textContent = isHidden ? 'Nascondi' : 'Mostra';
        });
    }
    if (testKeyBtn && geminiKeyInp && testKeyRes) {
        testKeyBtn.addEventListener('click', async () => {
            const key = geminiKeyInp.value.trim();
            if (geminiKeyInp.value !== key) geminiKeyInp.value = key;
            const preferredModelId = geminiModelSel ? geminiModelSel.value.trim() : '';
            testKeyBtn.disabled = true;
            testKeyBtn.textContent = 'Verifica...';
            testKeyRes.classList.remove('hidden', 'text-emerald-300', 'text-rose-300');
            testKeyRes.classList.add('text-slate-300');
            testKeyRes.textContent = 'Ricerca modelli Gemini attivi...';

            const result = await testGeminiApiKey(key, {
                preferredModelId,
                onStatus: (statusText) => {
                    testKeyRes.textContent = statusText;
                }
            });
            testKeyBtn.disabled = false;
            testKeyBtn.textContent = 'Testa Chiave';
            testKeyRes.classList.remove('text-slate-300');

            if (Array.isArray(result.models) && result.models.length > 0) {
                appState.ocrPrefs.availableModels = result.models;
                populateGeminiModelSelect(result.models, result.ok ? result.model : preferredModelId);
            }

            if (result.ok) {
                testKeyRes.classList.add('text-emerald-300');
                testKeyRes.textContent = `✓ ${result.message}`;
                if (aiVisionToggle && !aiVisionToggle.checked && !aiVisionToggle.dataset.userTouched) {
                    aiVisionToggle.checked = true;
                }
                if (geminiModelSel && result.model) {
                    geminiModelSel.value = result.model;
                }
                appState.ocrPrefs = {
                    geminiApiKey: key,
                    useAiVision: aiVisionToggle ? Boolean(aiVisionToggle.checked) : true,
                    modelId: result.model || '',
                    availableModels: Array.isArray(result.models) && result.models.length > 0
                        ? result.models
                        : (appState.ocrPrefs.availableModels || [])
                };
                await persistOcrPrefs();
                updateSettingsOcrStatusBadge();
            } else {
                testKeyRes.classList.add('text-rose-300');
                testKeyRes.textContent = `✕ ${result.reason}`;
            }
        });
    }
    if (aiVisionToggle) {
        aiVisionToggle.addEventListener('change', () => {
            aiVisionToggle.dataset.userTouched = '1';
            updateSettingsOcrStatusBadge();
        });
    }
    if (geminiKeyInp && aiVisionToggle) {
        geminiKeyInp.addEventListener('input', () => {
            const val = geminiKeyInp.value.trim();
            if (val && !aiVisionToggle.checked && !aiVisionToggle.dataset.userTouched) {
                aiVisionToggle.checked = true;
            }
            updateSettingsOcrStatusBadge();
        });
    }

    // Chiusura click esterno popover
    document.addEventListener('click', (e) => {
        const synWrap = document.getElementById('synapse-picker-wrapper');
        const synPop = document.getElementById('synapse-picker-popover');
        if (synWrap && synPop && !synPop.classList.contains('hidden') && !synWrap.contains(e.target)) {
            synPop.classList.add('hidden');
        }
        const searchBox = document.getElementById('vault-search-box');
        const searchPop = document.getElementById('search-results-popover');
        if (searchBox && searchPop && !searchPop.classList.contains('hidden') && !searchBox.contains(e.target) && !searchPop.contains(e.target)) {
            closeSearchPalette();
        }
        const colPop = document.getElementById('color-picker-popover');
        const colBtn = document.getElementById('btn-open-color-picker');
        const lassoBar = document.getElementById('lasso-action-bar');
        if (colPop && !colPop.classList.contains('hidden') && !colPop.contains(e.target) && !colBtn.contains(e.target) && (!lassoBar || !lassoBar.contains(e.target))) {
            colPop.classList.add('hidden');
        }
        const paperPop = document.getElementById('paper-theme-popover');
        const paperBtn = document.getElementById('btn-open-paper-picker');
        if (paperPop && !paperPop.classList.contains('hidden') && !paperPop.contains(e.target) && !paperBtn.contains(e.target)) {
            paperPop.classList.add('hidden');
        }
    });

    // Incolla Immagine da Appunti (Ctrl+V)
    window.addEventListener('paste', (e) => {
        if (!appState.activeNeuronId || appState.activeView !== 'board' || !boardCtrl) return;
        const items = e.clipboardData && e.clipboardData.items;
        if (!items) return;
        for (const item of items) {
            if (item.type && item.type.startsWith('image/')) {
                e.preventDefault();
                const blob = item.getAsFile();
                if (blob) boardCtrl.insertImage(blob);
                break;
            }
        }
    });

    // Scorciatoie tastiera (Ctrl+K, Ctrl+Z / Ctrl+Shift+Z, Escape)
    window.addEventListener('keydown', (e) => {
        const tag = (e.target && e.target.tagName) || '';
        const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            if (appState.activeView !== 'brain') switchView('brain');
            const inp = document.getElementById('vault-search-input');
            inp.focus();
            openSearchPalette({ syncIsolation: true });
            return;
        }
        if (appState.activeView === 'board' && !isTyping && (e.ctrlKey || e.metaKey)) {
            const key = e.key.toLowerCase();
            if (key === 'z' && !e.shiftKey) {
                e.preventDefault();
                if (boardCtrl) boardCtrl.undo();
                return;
            }
            if ((key === 'z' && e.shiftKey) || key === 'y') {
                e.preventDefault();
                if (boardCtrl) boardCtrl.redo();
                return;
            }
        }
        if (e.key === 'Escape') {
            closeSearchPalette();
            closeBoardPopovers();
            closeSettingsModal();
            closeImportBackupModal();
            closePdfImportModal();
            toggleSynapsePicker(null, false);
            toggleArchiveDrawer(false);
            if (splitRefCtrl && splitRefCtrl.isOpen()) splitRefCtrl.close();
            if (boardCtrl) {
                boardCtrl.hideCardFormatToolbar();
                boardCtrl.closeOcrPreviewModal();
            }
            if (appState.zenMode) setZenMode(false);
        }
    });

    // Resize & rotazione tablet (Portrait <-> Landscape)
    const handleViewportResize = () => {
        if (brainEngine) brainEngine.resize();
        if (boardCtrl) boardCtrl.resize();
        if (splitRefCtrl) splitRefCtrl.resize();
        updateCortexLayoutSpacing();
        positionSearchPopover();
    };
    window.addEventListener('resize', handleViewportResize);
    window.addEventListener('orientationchange', () => setTimeout(handleViewportResize, 120));
}

// ----------------------------------------------------------------------------
// BOOTSTRAP APPLICATIVO
// ----------------------------------------------------------------------------
async function bootstrap() {
    await ThalamDB.init();

    if (navigator.storage && navigator.storage.persist) {
        await navigator.storage.persist().catch(() => {});
    }

    // Istanzia Motore Connettoma 3D
    brainEngine = createBrain3DEngine({
        canvas: document.getElementById('brainCanvas'),
        container: document.getElementById('vault-3d-container'),
        tooltipEl: document.getElementById('anatomical-tooltip'),
        getState: () => appState,
        onSelectExistingNeuron: (mem, nodeId) => openExistingNeuron(mem, nodeId, true),
        onCreateNeuronOnNode: (nodeObj) => createNewBoardNoteOnNode(nodeObj),
        onPointerDownOutsideSearch: closeSearchPalette,
        onAutoSpineExtension: (ext) => setSpineExtension(ext),
        onStatsChange: ({ activeCount, latentCount, tractCount }) => {
            const aEl = document.getElementById('count-active-neurons');
            const lEl = document.getElementById('count-neurons');
            const tEl = document.getElementById('count-tracts');
            if (aEl) aEl.textContent = activeCount;
            if (lEl) lEl.textContent = latentCount;
            if (tEl) tEl.textContent = tractCount.toLocaleString('it-IT');
        }
    });

    // Istanzia Controller Lavagna Infinita
    boardCtrl = createBoardController({
        workspaceEl: document.getElementById('infinite-board-workspace'),
        infCanvas: document.getElementById('infinite-canvas'),
        liveCanvas: document.getElementById('live-stroke-canvas'),
        spatialCardsLayer: document.getElementById('spatial-cards-layer'),
        spatialImagesLayer: document.getElementById('spatial-images-layer'),
        lassoActionBar: document.getElementById('lasso-action-bar'),
        cardFormatToolbar: document.getElementById('card-format-toolbar'),
        ocrPreviewModal: document.getElementById('ocr-preview-modal'),
        zoomHudEl: document.getElementById('board-hud-zoom'),
        getAppState: () => appState,
        onScheduleSave: scheduleCurrentBoardSave,
        onStrokeCommitPulse: () => { if (brainEngine) brainEngine.triggerPulse(); },
        onToast: showToast,
        onOpenWikiLink: async (targetTitle) => {
            const clean = String(targetTitle || '').trim();
            if (!clean) return;
            let target = backendNeurons.find((n) => n.title.replace(/_/g, ' ').toLowerCase() === clean.toLowerCase());
            if (!target) {
                const active = backendNeurons.find((n) => n.id === appState.activeNeuronId);
                target = await createNewBoardNote(active ? active.lobe : (appState.isolatedLobe || 'CORTEX_FRONTAL'), null, clean, true);
                if (active && !(active.linked_neurons || []).includes(target.id)) {
                    active.linked_neurons = [...(active.linked_neurons || []), target.id];
                    await ThalamDB.putNeuron(active);
                    rebuildSynapsesFromNeurons();
                    syncConnectomeAndViews();
                }
                return;
            }
            focusAndOpenMemory(target);
        },
        onHistoryChange: ({ canUndo, canRedo }) => {
            const uBtn = document.getElementById('btn-undo');
            const rBtn = document.getElementById('btn-redo');
            if (uBtn) uBtn.disabled = !canUndo;
            if (rBtn) rBtn.disabled = !canRedo;
        },
        onImageEditStateChange: ({ count, editing }) => {
            const btn = document.getElementById('btn-toggle-img-edit');
            if (!btn) return;
            if (count === 0) {
                btn.classList.add('hidden');
                return;
            }
            btn.classList.remove('hidden');
            btn.classList.toggle('is-active', editing);
            btn.title = editing ? 'Blocca immagini per scriverci sopra' : 'Sblocca immagini per spostarle o ridimensionarle';
        },
        onToolChange: (toolName) => {
            document.querySelectorAll('.dock-tool-btn').forEach((btn) => {
                btn.classList.toggle('is-active', btn.dataset.tool === toolName);
            });
        },
        onColorChange: (rawColor, resolvedColor) => {
            const ind = document.getElementById('dock-color-indicator');
            if (!ind) return;
            if (rawColor === 'ink-auto') {
                ind.style.background = 'linear-gradient(135deg, #f8fafc 50%, #0f172a 50%)';
            } else {
                ind.style.background = resolvedColor;
            }
        },
        onPaletteChange: async (nextPalette) => {
            appState.customPalette = nextPalette;
            if (ThalamDB.db) await ThalamDB.setMeta('custom_palette', nextPalette);
        },
        onTextPrefsChange: async ({ fontFamily, textColor } = {}) => {
            let changed = false;
            if (fontFamily && appState.preferredFontFamily !== fontFamily) {
                appState.preferredFontFamily = fontFamily;
                changed = true;
            }
            if (textColor && appState.preferredTextColor !== textColor) {
                appState.preferredTextColor = textColor;
                changed = true;
            }
            if (changed) await persistBoardPrefs();
        },
        onOcrModelResolved: async (resolvedModelId) => {
            const cleanId = String(resolvedModelId || '').trim();
            if (!cleanId || !appState.ocrPrefs.geminiApiKey) return;
            const prevModel = String(appState.ocrPrefs.modelId || '').trim();
            const prevList = Array.isArray(appState.ocrPrefs.availableModels) ? appState.ocrPrefs.availableModels : [];
            const nextList = prevList.includes(cleanId) ? prevList : [cleanId, ...prevList];
            if (prevModel === cleanId && prevList.length === nextList.length) return;
            appState.ocrPrefs = {
                ...appState.ocrPrefs,
                modelId: cleanId,
                availableModels: nextList
            };
            await persistOcrPrefs();
        }
    });

    // Istanzia Pannello Riferimento / Split interno (sola lettura)
    splitRefCtrl = createSplitReferenceController({
        getNeurons: () => backendNeurons,
        getActiveNeuronId: () => appState.activeNeuronId,
        getPaperTheme: () => appState.paperTheme,
        getDockSide: () => appState.dockSide,
        getLobeDisplayLabel,
        getSubareaName,
        getEffectiveLobe,
        getEffectiveSubareaId,
        onOpenInMainEditor: (targetMem) => {
            if (targetMem) focusAndOpenMemory(targetMem);
        },
        onVisibilityChange: (visible) => {
            const btn = document.getElementById('btn-split-reference');
            if (btn) btn.classList.toggle('is-active', Boolean(visible));
        },
        onToast: showToast
    });

    bindUIEvents();

    // Caricamento preferenze salvate in ThalamVaultDB_v1 (retrocompatibile)
    const savedTheme = await ThalamDB.getMeta('theme');
    if (savedTheme) setTheme(savedTheme, false);
    else setTheme('aether', false);

    const savedSubs = await ThalamDB.getMeta('lobe_subtitles');
    if (savedSubs) {
        LOBE_ORDER.forEach((k) => {
            if (savedSubs[k]) LOBE_CONFIG[k].subtitle = savedSubs[k];
        });
    }
    const savedSubareas = await ThalamDB.getMeta('subareas');
    appState.subareas = normalizeSubareasMap(savedSubareas);
    syncLobeSelectOptions();

    const savedPrefs = await ThalamDB.getMeta('board_prefs');
    if (savedPrefs) {
        if (savedPrefs.snapDelayMs) {
            appState.snapDelayMs = savedPrefs.snapDelayMs;
            boardCtrl.setSnapDelay(appState.snapDelayMs);
        }
        if (savedPrefs.gridStyle) setGridStyle(savedPrefs.gridStyle, false);
        if (savedPrefs.paperTheme && PAPER_THEMES[savedPrefs.paperTheme]) {
            setPaperTheme(savedPrefs.paperTheme, false);
        }
        if (savedPrefs.inputMode) setInputMode(savedPrefs.inputMode, false);
        if (savedPrefs.dockSide) setDockSide(savedPrefs.dockSide, false);
        if (savedPrefs.isolatedLobe && LOBE_ORDER.includes(savedPrefs.isolatedLobe)) {
            appState.isolatedLobe = savedPrefs.isolatedLobe;
            brainEngine.setIsolatedLobe(appState.isolatedLobe);
        }
        if (savedPrefs.preferredFontFamily || savedPrefs.preferredTextColor) {
            if (savedPrefs.preferredFontFamily) appState.preferredFontFamily = savedPrefs.preferredFontFamily;
            if (savedPrefs.preferredTextColor) appState.preferredTextColor = savedPrefs.preferredTextColor;
            boardCtrl.setTextPrefs({
                fontFamily: appState.preferredFontFamily,
                textColor: appState.preferredTextColor
            });
        }
    } else {
        updateInputModeUI();
        updatePaperThemeUI();
    }
    updateIsolatedLobeUI();

    const savedPalette = await ThalamDB.getMeta('custom_palette');
    if (Array.isArray(savedPalette) && savedPalette.length > 0) {
        appState.customPalette = savedPalette.slice(0, 10);
        boardCtrl.setCustomPalette(appState.customPalette);
    }

    const savedOcrPrefs = await ThalamDB.getMeta('ocr_prefs');
    if (savedOcrPrefs && typeof savedOcrPrefs === 'object') {
        const key = String(savedOcrPrefs.geminiApiKey || '').trim();
        appState.ocrPrefs = {
            geminiApiKey: key,
            useAiVision: Boolean(key && savedOcrPrefs.useAiVision),
            modelId: key ? String(savedOcrPrefs.modelId || '').trim() : '',
            availableModels: key && Array.isArray(savedOcrPrefs.availableModels)
                ? savedOcrPrefs.availableModels.filter((m) => typeof m === 'string' && m.trim())
                : []
        };
    }

    if (window.ResizeObserver) {
        const headerEl = document.getElementById('main-stage-header');
        const footerEl = document.getElementById('main-stage-footer');
        const ro = new ResizeObserver(() => updateCortexLayoutSpacing());
        if (headerEl) ro.observe(headerEl);
        if (footerEl) ro.observe(footerEl);
    }

    brainEngine.init();

    // Caricamento lavagne esistenti
    backendNeurons = await ThalamDB.getAllNeurons();
    if (backendNeurons.length === 0) {
        const welcome = {
            id: 'mem_welcome',
            title: 'Benvenuta su THALAM',
            lobe: 'CORTEX_FRONTAL',
            node_code: null,
            timestamp: new Date().toISOString(),
            linked_neurons: [],
            strokes: [],
            images: [],
            cards: [{
                id: 'c_welcome',
                wx: -150,
                wy: -70,
                width: 320,
                fontSize: 16,
                fontFamily: 'Plus Jakarta Sans',
                textColor: 'ink-auto',
                text: 'Lavagna infinita pronta.\n• Disegna a mano libera o seleziona con il Lazo per convertire la scrittura in testo\n• Doppio tap su qualsiasi testo per modificarlo, cambiare font o dimensione\n• Attiva Solo Penna per il Palm Rejection; doppio tap a 2/3 dita per Undo/Redo'
            }],
            viewport: { x: 0, y: 0, zoom: 1.0 }
        };
        backendNeurons.push(welcome);
        await ThalamDB.putNeuron(welcome);
    }

    const savedBackupTs = await ThalamDB.getMeta('last_backup_at');
    if (typeof savedBackupTs === 'number' && savedBackupTs > 0) {
        lastBackupTimestamp = savedBackupTs;
    }
    const savedAutoBackup = await ThalamDB.getMeta('auto_backup_enabled');
    if (typeof savedAutoBackup === 'boolean') {
        appState.autoBackupEnabled = savedAutoBackup;
    }
    updateBackupReminderUI();

    rebuildSynapsesFromNeurons();
    syncConnectomeAndViews();

    if (backendNeurons.length > 0) {
        // Pre-carica la prima lavagna in background (preferendo l'ambiente isolato se attivo)
        const initialMem = appState.isolatedLobe
            ? (backendNeurons.find((m) => getEffectiveLobe(m) === appState.isolatedLobe) || backendNeurons[0])
            : backendNeurons[0];
        openExistingNeuron(initialMem, initialMem._mappedNodeCode || 'NODE', false);
    }

    setupNativeBackButton();
    registerServiceWorkerWithUpdates();

    if (isNativeCapacitor()) {
        setTimeout(() => {
            maybeRunWeeklyAutoBackup();
        }, 1500);
    }
}

document.addEventListener('DOMContentLoaded', bootstrap);
