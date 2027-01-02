// ============================================================================
// THALAM // CONTROLLER LAVAGNA INFINITA (TESTO LIBERO SU CANVAS, MULTI-FONT,
//           FAST O(1) LIVE INK + POLIGONO FINALE, PALM REJECTION, LAZO & OCR)
// ============================================================================

import {
    PAPER_THEMES,
    DEFAULT_PALETTE,
    EXTENDED_INK_COLORS,
    TEXT_FONTS,
    getTextFontStack,
    getCanvasFontSpec,
    escapeHTML
} from './db.js';
import {
    renderStrokeToContext,
    resolveInkColor,
    recognizeAndSnapShape,
    finalizeStrokeBounds,
    invalidateStrokeCache,
    pointInPolygon,
    strokeIntersectsCircle
} from './ink-engine.js';
import { recognizeHandwriting } from './ocr-engine.js';

const MAX_BOARD_ZOOM = 10.0; // 1000%
const MIN_BOARD_ZOOM = 0.25; // 25%
const MAX_HISTORY = 60;
const IMAGE_LONG_PRESS_MS = 420;
const MIN_TEXT_WIDTH = 160;
const MAX_TEXT_WIDTH = 1400;
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 200;
const FONT_SIZE_STEPS = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 42, 48, 56, 64, 72, 96];

function clampFontSize(val) {
    const num = Math.round(Number(val));
    if (!Number.isFinite(num)) return 16;
    return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, num));
}

function getPrevFontSizeStep(current) {
    const cur = clampFontSize(current);
    for (let i = FONT_SIZE_STEPS.length - 1; i >= 0; i--) {
        if (FONT_SIZE_STEPS[i] < cur) return FONT_SIZE_STEPS[i];
    }
    return MIN_FONT_SIZE;
}

function getNextFontSizeStep(current) {
    const cur = clampFontSize(current);
    for (let i = 0; i < FONT_SIZE_STEPS.length; i++) {
        if (FONT_SIZE_STEPS[i] > cur) return FONT_SIZE_STEPS[i];
    }
    return Math.min(MAX_FONT_SIZE, cur + 12);
}

function computeAutoExpandedWidth(currentWidth, fontSize) {
    const base = Number(currentWidth) || 260;
    const minRecommended = Math.round(fontSize * 6);
    if (base < minRecommended) {
        return Math.min(1200, Math.max(MIN_TEXT_WIDTH, minRecommended));
    }
    return Math.max(MIN_TEXT_WIDTH, Math.min(MAX_TEXT_WIDTH, base));
}

const ICON_GRIP_SVG = `<svg class="thalam-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/></svg>`;
const ICON_CHECK_SVG = `<svg class="thalam-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;
const ICON_CLOSE_SVG = `<svg class="thalam-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
const ICON_RESIZE_SVG = `<svg class="thalam-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 9 9 15"/><path d="M21 15v6h-6"/><path d="M21 21 14 14"/></svg>`;
const ICON_BOLT_XS = `<svg style="width:12px;height:12px;flex-shrink:0;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>`;

// ----------------------------------------------------------------------------
// HELPER CONVERSIONE COLORE HSV <-> HEX & WORD-WRAP TESTO SU CANVAS
// ----------------------------------------------------------------------------
function hsvToRgb(h, s, v) {
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; b = 0; }
    else if (h < 120) { r = x; g = c; b = 0; }
    else if (h < 180) { r = 0; g = c; b = x; }
    else if (h < 240) { r = 0; g = x; b = c; }
    else if (h < 300) { r = x; g = 0; b = c; }
    else { r = c; g = 0; b = x; }
    return [
        Math.round((r + m) * 255),
        Math.round((g + m) * 255),
        Math.round((b + m) * 255)
    ];
}

function rgbToHex(r, g, b) {
    return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

function hexToHsv(hex) {
    const clean = (hex || '').replace('#', '').trim();
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return { h: 200, s: 0.75, v: 0.95 };
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
        if (max === r) h = 60 * (((g - b) / d) % 6);
        else if (max === g) h = 60 * ((b - r) / d + 2);
        else h = 60 * ((r - g) / d + 4);
    }
    if (h < 0) h += 360;
    const s = max === 0 ? 0 : d / max;
    return { h, s, v: max };
}

function cloneCards(cards) {
    return cards.map((c) => ({ ...c }));
}

function cloneImagesShallow(images) {
    return images.map((img) => ({ ...img }));
}

function wrapTextLinesForCanvas(ctx, text, maxWidth) {
    const rawLines = String(text || '').split('\n');
    const out = [];
    for (const raw of rawLines) {
        if (!raw) {
            out.push('');
            continue;
        }
        const words = raw.split(' ');
        let line = '';
        for (const w of words) {
            const test = line ? `${line} ${w}` : w;
            if (ctx.measureText(test).width > maxWidth && line) {
                out.push(line);
                line = w;
            } else {
                line = test;
            }
        }
        if (line) out.push(line);
    }
    return out.length > 0 ? out : [''];
}

function compressAndLoadImage(fileOrBlob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                const maxDim = 1400;
                let w = img.width;
                let h = img.height;
                if (w > maxDim || h > maxDim) {
                    if (w > h) {
                        h = Math.round(h * (maxDim / w));
                        w = maxDim;
                    } else {
                        w = Math.round(w * (maxDim / h));
                        h = maxDim;
                    }
                }
                const c = document.createElement('canvas');
                c.width = w;
                c.height = h;
                const ctx = c.getContext('2d');
                ctx.drawImage(img, 0, 0, w, h);
                const dataUrl = c.toDataURL('image/webp', 0.86);
                resolve({ dataUrl, naturalW: w, naturalH: h });
            };
            img.onerror = reject;
            img.src = reader.result;
        };
        reader.onerror = reject;
        reader.readAsDataURL(fileOrBlob);
    });
}

export function createBoardController({
    workspaceEl,
    infCanvas,
    liveCanvas,
    spatialCardsLayer,
    spatialImagesLayer,
    lassoActionBar,
    cardFormatToolbar,
    ocrPreviewModal,
    zoomHudEl,
    getAppState,
    onScheduleSave,
    onStrokeCommitPulse,
    onToast,
    onHistoryChange,
    onImageEditStateChange,
    onToolChange,
    onColorChange,
    onPaletteChange,
    onTextPrefsChange,
    onOpenWikiLink,
    onOcrModelResolved
}) {
    const infCtx = infCanvas.getContext('2d', { alpha: true });
    // Contesto 2D standard (senza desynchronized) per evitare micro-scatti di compositing su Chrome Android
    const liveCtx = liveCanvas.getContext('2d', { alpha: true });

    // Offscreen canvas per misurazione testo affidabile indipendente dallo stato di infCtx
    const measureCtx = document.createElement('canvas').getContext('2d');

    // Scheduler rAF per overlay e gestione live incrementale O(1)
    let liveRafId = null;
    let liveStrokeRenderedIdx = 0;

    let infW = 0;
    let infH = 0;

    const state = {
        cam: { x: 0, y: 0, zoom: 1.0 },
        tool: 'pen',
        color: 'ink-auto',
        size: 2.4,
        paperTheme: 'obsidian',
        inputMode: 'pen-touch',
        gridStyle: 'dots',
        snapDelayMs: 450,
        customPalette: [...DEFAULT_PALETTE],
        strokes: [],
        cards: [], // Mantenuto 'cards' per retrocompatibilità 100% con ThalamVaultDB_v1
        images: [],
        imageEditMode: false,

        // Stato scrittura live
        activeStroke: null,
        activeStrokePointerId: null,
        activeStrokeStartTime: 0,
        activePenPointerId: null,
        tempEraserActive: false,
        eraserSessionRemoved: [],
        eraserCursorScreen: null,

        // Pointer tracking
        pointers: new Map(),
        lastPinchDist: null,
        lastPanCenter: null,
        singleTouchPanId: null,
        snapTimer: null,
        snappedCurrent: false,

        // Gesti multi-dito (2 dita = Undo, 3 dita = Redo)
        touchGesture: {
            maxFingers: 0,
            startTime: 0,
            startPos: new Map(),
            moved: false,
            lastTapFingers: 0,
            lastTapTime: 0
        },

        // Sblocco diretto immagini bloccate (doppio tap / pressione prolungata 420ms)
        imgUnlock: {
            timer: null,
            pointerId: null,
            imgId: null,
            startX: 0,
            startY: 0,
            moved: false,
            lastTapImgId: null,
            lastTapTime: 0,
            lastTapX: 0,
            lastTapY: 0
        },

        // Selezione & editing testo libero su canvas
        textSelection: {
            selectedId: null,
            editingId: null,
            beforeEditSnapshot: null,
            dragMode: null, // 'move' | 'resize'
            dragPointerId: null,
            startX: 0,
            startY: 0,
            startWx: 0,
            startWy: 0,
            startW: 260,
            moved: false,
            beforeDragSnapshot: null,
            lastTapId: null,
            lastTapTime: 0,
            lastTapX: 0,
            lastTapY: 0
        },

        // Strumento Lazo
        lasso: {
            drawing: false,
            path: [],
            selectedIndices: [],
            bbox: null,
            dragMode: null,
            dragStartWorld: null,
            origBbox: null,
            beforeSnapshots: null
        },

        // Stack Undo / Redo
        undoStack: [],
        redoStack: []
    };

    // Stato Color Picker HSV & OCR
    const hsv = { h: 199, s: 0.50, v: 0.99 };
    let hsvDragging = false;
    let hsvTarget = 'pen';
    let activeImageInteraction = null;
    let ocrPendingContext = null;
    let ocrSelectedFontSize = 16;
    let ocrSelectedFontFamily = 'Plus Jakarta Sans';
    let ocrSelectedTextColor = 'ink-auto';
    let ocrSelectedOutputMode = 'text';
    let ocrBusy = false;
    let lastPreferredFontSize = 16;
    let lastPreferredFontFamily = 'Plus Jakarta Sans';
    let lastPreferredTextColor = 'ink-auto';
    let suppressInlineBlur = false;

    function notifyTextPrefsChanged() {
        if (onTextPrefsChange) {
            onTextPrefsChange({
                fontFamily: lastPreferredFontFamily,
                textColor: lastPreferredTextColor
            });
        }
    }

    function getFullTextColorOptions() {
        const seen = new Set(['ink-auto']);
        const out = ['ink-auto'];
        const merged = [...(state.customPalette || []), ...EXTENDED_INK_COLORS];
        for (const raw of merged) {
            const hex = String(raw || '').trim().toLowerCase();
            if (!hex || seen.has(hex)) continue;
            seen.add(hex);
            out.push(hex);
        }
        return out;
    }

    function applyColorToActiveCard(nextColor) {
        const card = getActiveTextCard();
        if (!card) return;
        const clean = nextColor || 'ink-auto';
        const before = cloneCards(state.cards);
        card.textColor = clean;
        lastPreferredTextColor = clean;
        notifyTextPrefsChanged();
        pushHistory({ type: 'cards_change', before, after: cloneCards(state.cards) });
        if (state.textSelection.editingId === card.id) syncInlineTextareaTransform();
        else renderInfiniteBoard();
        syncCardFormatToolbarUI(card);
        if (onScheduleSave) onScheduleSave();
    }

    function syncOcrColorUI() {
        const wrap = document.getElementById('ocr-color-swatches');
        const cur = (ocrSelectedTextColor || 'ink-auto').toLowerCase();
        if (wrap) {
            wrap.querySelectorAll('[data-ocr-color]').forEach((b) => {
                b.classList.toggle('is-active', (b.dataset.ocrColor || '').toLowerCase() === cur);
            });
            const customInp = wrap.querySelector('#ocr-custom-color-input');
            if (customInp && /^#[0-9a-f]{6}$/i.test(cur)) {
                customInp.value = cur;
            }
        }
        const ta = document.getElementById('ocr-preview-textarea');
        if (ta) {
            // La modale OCR ha sfondo scuro: risolviamo 'ink-auto' su 'obsidian'
            ta.style.color = resolveInkColor(ocrSelectedTextColor || 'ink-auto', 'obsidian', false);
        }
    }

    function renderCardColorSwatches() {
        const wrap = document.getElementById('card-color-swatches');
        if (!wrap) return;
        wrap.innerHTML = '';

        const colors = getFullTextColorOptions();
        for (const col of colors) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.dataset.cardColor = col;
            if (col === 'ink-auto') {
                btn.title = 'Colore Auto (adattivo allo sfondo)';
                btn.className = 'palette-swatch swatch-auto fmt-color-btn';
            } else {
                btn.title = col.toUpperCase();
                btn.className = 'palette-swatch fmt-color-btn';
                btn.style.background = col;
            }
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                applyColorToActiveCard(col);
            });
            wrap.appendChild(btn);
        }

        const customLabel = document.createElement('label');
        customLabel.className = 'text-color-custom-label';
        customLabel.title = 'Scegli qualsiasi colore personalizzato';
        const customInp = document.createElement('input');
        customInp.type = 'color';
        customInp.id = 'card-custom-color-input';
        customInp.value = '#7dd3fc';
        customLabel.addEventListener('pointerdown', (ev) => ev.stopPropagation());
        customInp.addEventListener('pointerdown', (ev) => ev.stopPropagation());
        customInp.addEventListener('input', (ev) => {
            ev.stopPropagation();
            applyColorToActiveCard(ev.target.value);
        });
        customLabel.appendChild(customInp);
        wrap.appendChild(customLabel);

        const activeCard = getActiveTextCard();
        if (activeCard) syncCardFormatToolbarUI(activeCard);
    }

    function renderCardFontMenu() {
        const fontMenu = document.getElementById('card-font-menu');
        if (!fontMenu) return;
        fontMenu.innerHTML = '';

        for (const f of TEXT_FONTS) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.dataset.cardFont = f.key;
            btn.className = 'font-option-btn';
            btn.style.fontFamily = f.stack;
            if (f.key === 'Caveat' || f.key === 'Kalam') btn.style.fontSize = '15.5px';
            else if (f.key === 'JetBrains Mono') btn.style.fontSize = '12px';
            btn.innerHTML = `<span>${escapeHTML(f.key)}</span><span class="font-option-tag">${escapeHTML(f.tag || f.label)}</span>`;
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const card = getActiveTextCard();
                if (!card) return;
                const nextFont = f.key;
                lastPreferredFontFamily = nextFont;
                notifyTextPrefsChanged();
                if ((card.fontFamily || 'Plus Jakarta Sans') !== nextFont) {
                    const before = cloneCards(state.cards);
                    card.fontFamily = nextFont;
                    pushHistory({ type: 'cards_change', before, after: cloneCards(state.cards) });
                    if (state.textSelection.editingId === card.id) syncInlineTextareaTransform();
                    else renderInfiniteBoard();
                    syncCardFormatToolbarUI(card);
                    positionCardFormatToolbar();
                    renderLiveOverlayNow();
                    if (onScheduleSave) onScheduleSave();
                }
                fontMenu.classList.add('hidden');
            });
            fontMenu.appendChild(btn);
        }
    }

    function renderOcrFontButtons() {
        const row = document.getElementById('ocr-font-row');
        if (!row) return;
        row.innerHTML = '';
        for (const f of TEXT_FONTS) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.dataset.ocrFont = f.key;
            btn.className = `ocr-font-btn ${f.key === ocrSelectedFontFamily ? 'is-active' : ''}`;
            btn.style.fontFamily = f.stack;
            if (f.key === 'Caveat' || f.key === 'Kalam') btn.style.fontSize = '14.5px';
            else if (f.key === 'JetBrains Mono') btn.style.fontSize = '11px';
            btn.title = `${f.key} (${f.tag || f.label})`;
            btn.textContent = f.label;
            btn.addEventListener('click', () => {
                ocrSelectedFontFamily = f.key;
                lastPreferredFontFamily = f.key;
                notifyTextPrefsChanged();
                row.querySelectorAll('.ocr-font-btn').forEach((b) => {
                    b.classList.toggle('is-active', b === btn);
                });
                const ta = document.getElementById('ocr-preview-textarea');
                if (ta) ta.style.fontFamily = getTextFontStack(ocrSelectedFontFamily);
            });
            row.appendChild(btn);
        }
    }

    function renderOcrColorSwatches() {
        const wrap = document.getElementById('ocr-color-swatches');
        if (!wrap) return;
        wrap.innerHTML = '';

        const colors = getFullTextColorOptions();
        for (const col of colors) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.dataset.ocrColor = col;
            if (col === 'ink-auto') {
                btn.title = 'Colore Auto (adattivo allo sfondo)';
                btn.className = 'palette-swatch swatch-auto';
            } else {
                btn.title = col.toUpperCase();
                btn.className = 'palette-swatch';
                btn.style.background = col;
            }
            btn.addEventListener('click', () => {
                ocrSelectedTextColor = col;
                lastPreferredTextColor = col;
                notifyTextPrefsChanged();
                syncOcrColorUI();
            });
            wrap.appendChild(btn);
        }

        const customLabel = document.createElement('label');
        customLabel.className = 'text-color-custom-label';
        customLabel.title = 'Colore personalizzato';
        const customInp = document.createElement('input');
        customInp.type = 'color';
        customInp.id = 'ocr-custom-color-input';
        customInp.value = '#7dd3fc';
        customInp.addEventListener('input', (ev) => {
            ocrSelectedTextColor = ev.target.value || 'ink-auto';
            lastPreferredTextColor = ocrSelectedTextColor;
            notifyTextPrefsChanged();
            syncOcrColorUI();
        });
        customLabel.appendChild(customInp);
        wrap.appendChild(customLabel);

        syncOcrColorUI();
    }

    // Singolo editor trasparente riutilizzabile + barra wikilinks per testo selezionato
    let inlineTextareaEl = null;
    let selectedWikilinksEl = null;

    function ensureInlineTextEditorDOM() {
        if (inlineTextareaEl && inlineTextareaEl.isConnected) return;
        spatialCardsLayer.innerHTML = '';

        const ta = document.createElement('textarea');
        ta.id = 'canvas-text-editor';
        ta.className = 'canvas-text-editor hidden';
        ta.rows = 1;
        ta.spellcheck = false;
        ta.placeholder = 'Scrivi...';

        ta.addEventListener('pointerdown', (ev) => ev.stopPropagation());
        ta.addEventListener('input', () => {
            const card = getActiveTextCard();
            if (!card) return;
            card.text = ta.value;
            autoSizeInlineTextarea();
            positionCardFormatToolbar();
            renderSelectedTextWikiLinks(card);
            if (onScheduleSave) onScheduleSave();
        });
        ta.addEventListener('blur', (ev) => {
            const sizeMenu = document.getElementById('card-size-menu');
            if (suppressInlineBlur || (sizeMenu && ev.relatedTarget && sizeMenu.contains(ev.relatedTarget))) {
                return;
            }
            commitInlineTextEdit();
        });
        ta.addEventListener('keydown', (ev) => {
            if (ev.key === 'Escape') {
                ev.preventDefault();
                ta.blur();
            }
        });

        const linksDiv = document.createElement('div');
        linksDiv.id = 'selected-text-wikilinks';
        linksDiv.className = 'selected-text-wikilinks hidden';
        linksDiv.addEventListener('pointerdown', (ev) => ev.stopPropagation());
        linksDiv.addEventListener('click', (ev) => {
            const badge = ev.target.closest('[data-card-wikilink]');
            if (badge && onOpenWikiLink) {
                ev.stopPropagation();
                onOpenWikiLink(badge.dataset.cardWikilink);
            }
        });

        spatialCardsLayer.appendChild(ta);
        spatialCardsLayer.appendChild(linksDiv);
        inlineTextareaEl = ta;
        selectedWikilinksEl = linksDiv;
    }

    // ------------------------------------------------------------------------
    // COORDINATE & CAMERA
    // ------------------------------------------------------------------------
    function screenToWorld(sx, sy) {
        return {
            x: (sx - infW / 2) / state.cam.zoom + state.cam.x,
            y: (sy - infH / 2) / state.cam.zoom + state.cam.y
        };
    }

    function worldToScreen(wx, wy) {
        return {
            x: (wx - state.cam.x) * state.cam.zoom + infW / 2,
            y: (wy - state.cam.y) * state.cam.zoom + infH / 2
        };
    }

    function applyZoomAtScreenPoint(newZoom, fx, fy, prevFx = fx, prevFy = fy) {
        const clampedZoom = Math.max(MIN_BOARD_ZOOM, Math.min(MAX_BOARD_ZOOM, newZoom));
        const wx = (prevFx - infW / 2) / state.cam.zoom + state.cam.x;
        const wy = (prevFy - infH / 2) / state.cam.zoom + state.cam.y;
        state.cam.zoom = clampedZoom;
        state.cam.x = wx - (fx - infW / 2) / clampedZoom;
        state.cam.y = wy - (fy - infH / 2) / clampedZoom;
    }

    // ------------------------------------------------------------------------
    // LAYOUT & RENDERING TESTO LIBERO SU CANVAS
    // ------------------------------------------------------------------------
    function measureTextCardLayout(card) {
        const fontSize = clampFontSize(card.fontSize || 16);
        const width = Math.max(MIN_TEXT_WIDTH, Math.min(MAX_TEXT_WIDTH, card.width || 260));
        const fontFamily = card.fontFamily || 'Plus Jakarta Sans';
        const lineHeight = Math.round(fontSize * 1.32);
        measureCtx.font = getCanvasFontSpec(fontFamily, fontSize, 1);
        const lines = wrapTextLinesForCanvas(measureCtx, card.text || '', width);
        const height = Math.max(lineHeight, lines.length * lineHeight);
        return {
            wx: card.wx,
            wy: card.wy,
            width,
            height,
            lines,
            lineHeight,
            fontSize,
            fontFamily
        };
    }

    function renderFreeTextsOnCanvas() {
        for (const card of state.cards) {
            if (card.id === state.textSelection.editingId) continue;
            if (!card.text || !card.text.trim()) continue;

            const layout = measureTextCardLayout(card);
            const sp = worldToScreen(layout.wx, layout.wy);
            const screenW = layout.width * state.cam.zoom;
            const screenH = layout.height * state.cam.zoom;
            if (sp.x + screenW < -40 || sp.x > infW + 40 || sp.y + screenH < -40 || sp.y > infH + 40) {
                continue;
            }

            const color = resolveInkColor(card.textColor || 'ink-auto', state.paperTheme, false);
            infCtx.save();
            infCtx.fillStyle = color;
            infCtx.font = getCanvasFontSpec(layout.fontFamily, layout.fontSize, state.cam.zoom);
            infCtx.textBaseline = 'top';

            const lineStep = layout.lineHeight * state.cam.zoom;
            let ty = sp.y;
            for (let i = 0; i < layout.lines.length; i++) {
                infCtx.fillText(layout.lines[i], sp.x, ty);
                ty += lineStep;
            }
            infCtx.restore();
        }
    }

    function findTextAtWorldPoint(wx, wy) {
        const pad = 8 / state.cam.zoom;
        for (let i = state.cards.length - 1; i >= 0; i--) {
            const card = state.cards[i];
            if (!card.text || !card.text.trim()) continue;
            const layout = measureTextCardLayout(card);
            if (
                wx >= layout.wx - pad &&
                wx <= layout.wx + layout.width + pad &&
                wy >= layout.wy - pad &&
                wy <= layout.wy + layout.height + pad
            ) {
                return card;
            }
        }
        return null;
    }

    function hitTestSelectedTextHandle(sx, sy) {
        const selId = state.textSelection.selectedId;
        if (!selId || state.textSelection.editingId === selId) return null;
        const card = state.cards.find((c) => c.id === selId);
        if (!card) return null;

        const layout = measureTextCardLayout(card);
        const tl = worldToScreen(layout.wx, layout.wy);
        const br = worldToScreen(layout.wx + layout.width, layout.wy + layout.height);
        const handleX = br.x + 8;
        const handleY = (tl.y + br.y) * 0.5;

        if (Math.hypot(sx - handleX, sy - handleY) <= 18) return 'resize';
        if (sx >= tl.x - 8 && sx <= br.x + 8 && sy >= tl.y - 8 && sy <= br.y + 8) return 'move';
        return null;
    }

    function getActiveTextCard() {
        const id = state.textSelection.editingId || state.textSelection.selectedId;
        if (!id) return null;
        return state.cards.find((c) => c.id === id) || null;
    }

    function autoSizeInlineTextarea() {
        if (!inlineTextareaEl) return;
        inlineTextareaEl.style.height = 'auto';
        inlineTextareaEl.style.height = `${Math.max(28, inlineTextareaEl.scrollHeight)}px`;
    }

    function syncInlineTextareaTransform() {
        if (!inlineTextareaEl || !state.textSelection.editingId) return;
        const card = state.cards.find((c) => c.id === state.textSelection.editingId);
        if (!card) return;

        const sp = worldToScreen(card.wx, card.wy);
        const fontSize = clampFontSize(card.fontSize || 16);
        const fontFamily = card.fontFamily || 'Plus Jakarta Sans';
        const resolved = resolveInkColor(card.textColor || 'ink-auto', state.paperTheme, false);

        inlineTextareaEl.style.left = `${sp.x}px`;
        inlineTextareaEl.style.top = `${sp.y}px`;
        inlineTextareaEl.style.width = `${Math.max(MIN_TEXT_WIDTH, Math.min(MAX_TEXT_WIDTH, card.width || 260))}px`;
        inlineTextareaEl.style.transform = `scale(${state.cam.zoom})`;
        inlineTextareaEl.style.fontFamily = getTextFontStack(fontFamily);
        inlineTextareaEl.style.fontSize = `${fontSize}px`;
        inlineTextareaEl.style.fontWeight = fontFamily === 'Caveat'
            ? (fontSize >= 20 ? '700' : '500')
            : (fontSize >= 20 ? '600' : '400');
        inlineTextareaEl.style.lineHeight = `${Math.round(fontSize * 1.32)}px`;
        inlineTextareaEl.style.color = resolved;
        autoSizeInlineTextarea();
    }

    function renderSelectedTextWikiLinks(card) {
        if (!selectedWikilinksEl) return;
        if (!card || !card.text) {
            selectedWikilinksEl.classList.add('hidden');
            selectedWikilinksEl.innerHTML = '';
            return;
        }
        const regex = /\[\[([^\]]+)\]\]/g;
        const titles = [];
        const seen = new Set();
        let match;
        while ((match = regex.exec(card.text)) !== null) {
            const clean = match[1].trim();
            const key = clean.toLowerCase();
            if (clean && !seen.has(key)) {
                seen.add(key);
                titles.push(clean);
            }
        }
        if (titles.length === 0) {
            selectedWikilinksEl.classList.add('hidden');
            selectedWikilinksEl.innerHTML = '';
            return;
        }

        const layout = measureTextCardLayout(card);
        const tl = worldToScreen(layout.wx, layout.wy);
        const br = worldToScreen(layout.wx + layout.width, layout.wy + layout.height);

        selectedWikilinksEl.innerHTML = titles.map((t) => `
            <button type="button" data-card-wikilink="${escapeHTML(t)}" class="card-wikilink-badge">
                ${ICON_BOLT_XS}
                <span class="truncate" style="max-width:160px;">${escapeHTML(t)}</span>
            </button>
        `).join('');
        selectedWikilinksEl.classList.remove('hidden');
        selectedWikilinksEl.style.left = `${Math.max(12, Math.min(infW - 220, tl.x))}px`;
        selectedWikilinksEl.style.top = `${Math.min(infH - 42, br.y + 10)}px`;
    }

    function openInlineTextEditor(card) {
        if (!card) return;
        ensureInlineTextEditorDOM();
        clearLassoSelection(false);
        state.textSelection.selectedId = card.id;
        state.textSelection.editingId = card.id;
        state.textSelection.beforeEditSnapshot = cloneCards(state.cards);

        inlineTextareaEl.value = card.text || '';
        inlineTextareaEl.classList.remove('hidden');
        syncInlineTextareaTransform();
        renderInfiniteBoard();
        renderLiveOverlayNow();
        positionCardFormatToolbar();
        renderSelectedTextWikiLinks(card);

        requestAnimationFrame(() => {
            if (!inlineTextareaEl) return;
            inlineTextareaEl.focus();
            const len = inlineTextareaEl.value.length;
            inlineTextareaEl.setSelectionRange(len, len);
            autoSizeInlineTextarea();
            positionCardFormatToolbar();
        });
    }

    function commitInlineTextEdit() {
        const editId = state.textSelection.editingId;
        if (!editId) return;
        const card = state.cards.find((c) => c.id === editId);
        const beforeSnap = state.textSelection.beforeEditSnapshot;

        state.textSelection.editingId = null;
        state.textSelection.beforeEditSnapshot = null;

        if (inlineTextareaEl) {
            if (card) card.text = inlineTextareaEl.value;
            inlineTextareaEl.classList.add('hidden');
        }

        // Se il testo è rimasto vuoto, rimuove automaticamente l'elemento
        if (card && !card.text.trim()) {
            state.cards = state.cards.filter((c) => c.id !== editId);
            if (state.textSelection.selectedId === editId) {
                state.textSelection.selectedId = null;
            }
            hideCardFormatToolbar();
        } else {
            // Deseleziona pulitamente al blur, lasciando il testo libero sul canvas
            state.textSelection.selectedId = null;
            hideCardFormatToolbar();
        }

        if (beforeSnap && JSON.stringify(beforeSnap) !== JSON.stringify(state.cards)) {
            pushHistory({ type: 'cards_change', before: beforeSnap, after: cloneCards(state.cards) });
            if (onScheduleSave) onScheduleSave();
        }

        renderInfiniteBoard();
        renderLiveOverlayNow();
    }

    function selectTextCard(card) {
        if (!card) {
            clearTextSelection();
            return;
        }
        clearLassoSelection(false);
        state.textSelection.selectedId = card.id;
        renderLiveOverlayNow();
        positionCardFormatToolbar();
        renderSelectedTextWikiLinks(card);
    }

    function clearTextSelection() {
        if (state.textSelection.editingId) {
            commitInlineTextEdit();
            return;
        }
        state.textSelection.selectedId = null;
        state.textSelection.dragMode = null;
        hideCardFormatToolbar();
        if (selectedWikilinksEl) selectedWikilinksEl.classList.add('hidden');
        renderLiveOverlayNow();
    }

    function syncCardFormatToolbarUI(card) {
        if (!cardFormatToolbar || !card) return;
        const curSize = clampFontSize(card.fontSize || 16);
        const curColor = (card.textColor || 'ink-auto').toLowerCase();
        const curFont = card.fontFamily || 'Plus Jakarta Sans';

        const sizeLbl = document.getElementById('btn-card-size-label');
        if (sizeLbl) sizeLbl.textContent = String(curSize);
        const customSizeInp = document.getElementById('card-size-custom-input');
        if (customSizeInp && document.activeElement !== customSizeInp) {
            customSizeInp.value = String(curSize);
        }
        const sizePresets = document.getElementById('card-size-presets');
        if (sizePresets) {
            sizePresets.querySelectorAll('[data-preset-size]').forEach((btn) => {
                btn.classList.toggle('is-active', parseInt(btn.dataset.presetSize, 10) === curSize);
            });
        }
        cardFormatToolbar.querySelectorAll('[data-card-color]').forEach((btn) => {
            btn.classList.toggle('is-active', btn.dataset.cardColor.toLowerCase() === curColor);
        });

        const fontBtn = document.getElementById('btn-card-font-label');
        const fontObj = TEXT_FONTS.find((f) => f.key === curFont) || TEXT_FONTS[0];
        if (fontBtn) {
            fontBtn.textContent = fontObj.label;
            fontBtn.style.fontFamily = fontObj.stack;
        }
        const fontMenu = document.getElementById('card-font-menu');
        if (fontMenu) {
            fontMenu.querySelectorAll('[data-card-font]').forEach((b) => {
                b.classList.toggle('is-active', b.dataset.cardFont === fontObj.key);
            });
        }
    }

    function positionCardFormatToolbar() {
        const card = getActiveTextCard();
        if (!cardFormatToolbar || !card) {
            hideCardFormatToolbar();
            return;
        }

        const layout = measureTextCardLayout(card);
        const tl = worldToScreen(layout.wx, layout.wy);
        const br = worldToScreen(layout.wx + layout.width, layout.wy + layout.height);

        cardFormatToolbar.classList.remove('hidden');
        syncCardFormatToolbarUI(card);

        const barW = cardFormatToolbar.offsetWidth || 390;
        const barH = cardFormatToolbar.offsetHeight || 42;

        let left = (tl.x + br.x) * 0.5 - barW * 0.5;
        left = Math.max(12, Math.min(infW - barW - 12, left));
        let top = tl.y - barH - 14;
        if (top < 64) top = br.y + 14;
        if (top + barH > infH - 14) top = Math.max(64, infH - barH - 14);

        cardFormatToolbar.style.left = `${left}px`;
        cardFormatToolbar.style.top = `${top}px`;
    }

    function hideCardFormatToolbar() {
        suppressInlineBlur = false;
        if (cardFormatToolbar) cardFormatToolbar.classList.add('hidden');
        const fontMenu = document.getElementById('card-font-menu');
        if (fontMenu) fontMenu.classList.add('hidden');
        const sizeMenu = document.getElementById('card-size-menu');
        if (sizeMenu) sizeMenu.classList.add('hidden');
        if (selectedWikilinksEl) selectedWikilinksEl.classList.add('hidden');
    }

    function applyQuickInsertToActiveText(kind) {
        const card = getActiveTextCard();
        if (!card) return;
        if (state.textSelection.editingId !== card.id) {
            openInlineTextEditor(card);
        }
        const ta = inlineTextareaEl;
        if (!ta) return;

        const val = ta.value;
        const selStart = ta.selectionStart ?? val.length;
        const selEnd = ta.selectionEnd ?? val.length;

        if (kind === 'wikilink') {
            const selected = val.slice(selStart, selEnd);
            const insertion = `[[${selected}]]`;
            ta.value = val.slice(0, selStart) + insertion + val.slice(selEnd);
            const cursorPos = selected ? selStart + insertion.length : selStart + 2;
            ta.setSelectionRange(cursorPos, cursorPos);
        } else {
            const lineStart = val.lastIndexOf('\n', Math.max(0, selStart - 1)) + 1;
            const lineRest = val.slice(lineStart);
            if (kind === 'bullet') {
                if (lineRest.startsWith('• ')) {
                    ta.value = val.slice(0, lineStart) + lineRest.slice(2);
                    const nextPos = Math.max(lineStart, selStart - 2);
                    ta.setSelectionRange(nextPos, nextPos);
                } else if (lineRest.startsWith('☐ ') || lineRest.startsWith('☑ ')) {
                    ta.value = val.slice(0, lineStart) + '• ' + lineRest.slice(2);
                    ta.setSelectionRange(selStart, selStart);
                } else {
                    ta.value = val.slice(0, lineStart) + '• ' + lineRest;
                    ta.setSelectionRange(selStart + 2, selStart + 2);
                }
            } else if (kind === 'checklist') {
                if (lineRest.startsWith('☐ ')) {
                    ta.value = val.slice(0, lineStart) + '☑ ' + lineRest.slice(2);
                    ta.setSelectionRange(selStart, selStart);
                } else if (lineRest.startsWith('☑ ')) {
                    ta.value = val.slice(0, lineStart) + lineRest.slice(2);
                    const nextPos = Math.max(lineStart, selStart - 2);
                    ta.setSelectionRange(nextPos, nextPos);
                } else if (lineRest.startsWith('• ')) {
                    ta.value = val.slice(0, lineStart) + '☐ ' + lineRest.slice(2);
                    ta.setSelectionRange(selStart, selStart);
                } else {
                    ta.value = val.slice(0, lineStart) + '☐ ' + lineRest;
                    ta.setSelectionRange(selStart + 2, selStart + 2);
                }
            }
        }

        card.text = ta.value;
        autoSizeInlineTextarea();
        renderSelectedTextWikiLinks(card);
        ta.focus();
        positionCardFormatToolbar();
        if (onScheduleSave) onScheduleSave();
    }

    function addTextCard(customOpts = {}) {
        const before = cloneCards(state.cards);
        const fontSize = clampFontSize(
            customOpts.fontSize !== undefined ? customOpts.fontSize : lastPreferredFontSize
        );
        const width = computeAutoExpandedWidth(customOpts.width || 280, fontSize);
        const newCard = {
            id: 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 4),
            wx: customOpts.wx !== undefined ? customOpts.wx : state.cam.x - 130,
            wy: customOpts.wy !== undefined ? customOpts.wy : state.cam.y - 24,
            width,
            fontSize,
            fontFamily: customOpts.fontFamily || lastPreferredFontFamily || 'Plus Jakarta Sans',
            textColor: customOpts.textColor || lastPreferredTextColor || 'ink-auto',
            text: customOpts.text || ''
        };
        state.cards.push(newCard);
        if (customOpts.recordHistory !== false && newCard.text.trim()) {
            pushHistory({ type: 'cards_change', before, after: cloneCards(state.cards) });
        }
        renderInfiniteBoard();
        if (onScheduleSave) onScheduleSave();

        if (customOpts.focusNew !== false) {
            openInlineTextEditor(newCard);
        }
        return newCard;
    }

    function applyCardFontSize(nextSize) {
        const card = getActiveTextCard();
        if (!card) return;
        const clamped = clampFontSize(nextSize);
        lastPreferredFontSize = clamped;

        const prevSize = clampFontSize(card.fontSize || 16);
        const nextWidth = computeAutoExpandedWidth(card.width, clamped);
        if (prevSize === clamped && (card.width || 260) === nextWidth) {
            syncCardFormatToolbarUI(card);
            return;
        }

        const before = cloneCards(state.cards);
        card.fontSize = clamped;
        card.width = nextWidth;
        pushHistory({ type: 'cards_change', before, after: cloneCards(state.cards) });
        if (state.textSelection.editingId === card.id) syncInlineTextareaTransform();
        else renderInfiniteBoard();
        syncCardFormatToolbarUI(card);
        positionCardFormatToolbar();
        renderLiveOverlayNow();
        if (onScheduleSave) onScheduleSave();
    }

    function renderFontSizePresetButtons(containerEl, activeSize, onSelect) {
        if (!containerEl) return;
        containerEl.innerHTML = FONT_SIZE_STEPS.map((sz) => `
            <button type="button" data-preset-size="${sz}" class="word-size-preset-btn ${sz === activeSize ? 'is-active' : ''}">${sz}</button>
        `).join('');
        containerEl.querySelectorAll('[data-preset-size]').forEach((btn) => {
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                onSelect(parseInt(btn.dataset.presetSize, 10));
            });
        });
    }

    function initCardFormatToolbarEvents() {
        if (!cardFormatToolbar) return;

        // Previene il blur del textarea quando si toccano i controlli di formattazione
        cardFormatToolbar.addEventListener('pointerdown', (ev) => {
            ev.stopPropagation();
            if (ev.target && ev.target.tagName === 'INPUT') {
                suppressInlineBlur = true;
                return;
            }
            ev.preventDefault();
        });

        const fontBtn = document.getElementById('btn-card-font');
        const fontMenu = document.getElementById('card-font-menu');
        const sizeMenu = document.getElementById('card-size-menu');
        const sizeDecBtn = document.getElementById('btn-card-size-dec');
        const sizeIncBtn = document.getElementById('btn-card-size-inc');
        const sizeTriggerBtn = document.getElementById('btn-card-size-trigger');
        const sizeCustomInp = document.getElementById('card-size-custom-input');
        const sizeCustomOk = document.getElementById('btn-card-size-custom-ok');
        const sizePresetsEl = document.getElementById('card-size-presets');

        if (fontMenu) {
            fontMenu.addEventListener('pointerdown', (ev) => {
                ev.stopPropagation();
                ev.preventDefault();
            });
            renderCardFontMenu();
        }
        renderCardColorSwatches();

        if (fontBtn && fontMenu) {
            fontBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                if (sizeMenu) sizeMenu.classList.add('hidden');
                const isOpen = !fontMenu.classList.contains('hidden');
                if (isOpen) {
                    fontMenu.classList.add('hidden');
                    return;
                }
                const barRect = cardFormatToolbar.getBoundingClientRect();
                const wsRect = workspaceEl.getBoundingClientRect();
                fontMenu.classList.remove('hidden');
                const menuW = fontMenu.offsetWidth || 236;
                const menuH = Math.min(290, fontMenu.offsetHeight || 260);
                const left = Math.max(12, Math.min(infW - menuW - 12, barRect.left - wsRect.left));
                let top = (barRect.bottom - wsRect.top) + 6;
                if (top + menuH > infH - 12) top = Math.max(60, (barRect.top - wsRect.top) - menuH - 6);
                fontMenu.style.left = `${left}px`;
                fontMenu.style.top = `${top}px`;
            });
        }

        // Controllo Dimensione Font Stile Word (- / valore ▾ / + + popover preset + input 8-200)
        if (sizePresetsEl) {
            renderFontSizePresetButtons(sizePresetsEl, 16, (sz) => {
                applyCardFontSize(sz);
                if (sizeMenu) sizeMenu.classList.add('hidden');
                suppressInlineBlur = false;
                if (state.textSelection.editingId && inlineTextareaEl) inlineTextareaEl.focus();
            });
        }

        if (sizeMenu) {
            sizeMenu.addEventListener('pointerdown', (ev) => {
                ev.stopPropagation();
                if (ev.target === sizeCustomInp) {
                    suppressInlineBlur = true;
                } else {
                    ev.preventDefault();
                }
            });
        }

        const commitCardCustomSize = () => {
            if (!sizeCustomInp) return;
            const raw = parseInt(sizeCustomInp.value, 10);
            if (Number.isFinite(raw)) {
                applyCardFontSize(raw);
            }
            if (sizeMenu) sizeMenu.classList.add('hidden');
            suppressInlineBlur = false;
            if (state.textSelection.editingId && inlineTextareaEl) {
                inlineTextareaEl.focus();
            }
        };

        if (sizeCustomInp) {
            sizeCustomInp.addEventListener('focus', () => {
                suppressInlineBlur = true;
            });
            sizeCustomInp.addEventListener('keydown', (ev) => {
                ev.stopPropagation();
                if (ev.key === 'Enter') {
                    ev.preventDefault();
                    commitCardCustomSize();
                } else if (ev.key === 'Escape') {
                    ev.preventDefault();
                    if (sizeMenu) sizeMenu.classList.add('hidden');
                    suppressInlineBlur = false;
                    if (state.textSelection.editingId && inlineTextareaEl) inlineTextareaEl.focus();
                }
            });
            sizeCustomInp.addEventListener('blur', () => {
                setTimeout(() => { suppressInlineBlur = false; }, 120);
            });
        }
        if (sizeCustomOk) {
            sizeCustomOk.addEventListener('click', (ev) => {
                ev.stopPropagation();
                commitCardCustomSize();
            });
        }

        if (sizeDecBtn) {
            sizeDecBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const card = getActiveTextCard();
                if (!card) return;
                applyCardFontSize(getPrevFontSizeStep(card.fontSize || 16));
            });
        }

        if (sizeIncBtn) {
            sizeIncBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const card = getActiveTextCard();
                if (!card) return;
                applyCardFontSize(getNextFontSizeStep(card.fontSize || 16));
            });
        }

        if (sizeTriggerBtn && sizeMenu) {
            sizeTriggerBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                if (fontMenu) fontMenu.classList.add('hidden');
                const isOpen = !sizeMenu.classList.contains('hidden');
                if (isOpen) {
                    sizeMenu.classList.add('hidden');
                    suppressInlineBlur = false;
                    return;
                }
                const card = getActiveTextCard();
                const curSize = clampFontSize(card ? (card.fontSize || 16) : 16);
                if (sizeCustomInp) sizeCustomInp.value = String(curSize);
                if (sizePresetsEl) {
                    sizePresetsEl.querySelectorAll('[data-preset-size]').forEach((b) => {
                        b.classList.toggle('is-active', parseInt(b.dataset.presetSize, 10) === curSize);
                    });
                }

                const trigRect = sizeTriggerBtn.getBoundingClientRect();
                const wsRect = workspaceEl.getBoundingClientRect();
                sizeMenu.classList.remove('hidden');
                const menuW = sizeMenu.offsetWidth || 152;
                const menuH = sizeMenu.offsetHeight || 260;
                const left = Math.max(12, Math.min(infW - menuW - 12, (trigRect.left - wsRect.left) - 36));
                let top = (trigRect.bottom - wsRect.top) + 8;
                if (top + menuH > infH - 12) top = Math.max(60, (trigRect.top - wsRect.top) - menuH - 8);
                sizeMenu.style.left = `${left}px`;
                sizeMenu.style.top = `${top}px`;
            });
        }

        cardFormatToolbar.querySelectorAll('[data-card-insert]').forEach((btn) => {
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                applyQuickInsertToActiveText(btn.dataset.cardInsert);
            });
        });

        const editBtn = cardFormatToolbar.querySelector('[data-card-action="edit"]');
        if (editBtn) {
            editBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const card = getActiveTextCard();
                if (card) openInlineTextEditor(card);
            });
        }

        const delBtn = cardFormatToolbar.querySelector('[data-card-action="delete"]');
        if (delBtn) {
            delBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const card = getActiveTextCard();
                if (!card) return;
                const before = cloneCards(state.cards);
                state.cards = state.cards.filter((c) => c.id !== card.id);
                state.textSelection.selectedId = null;
                state.textSelection.editingId = null;
                if (inlineTextareaEl) inlineTextareaEl.classList.add('hidden');
                hideCardFormatToolbar();
                pushHistory({ type: 'cards_change', before, after: cloneCards(state.cards) });
                renderInfiniteBoard();
                renderLiveOverlayNow();
                if (onScheduleSave) onScheduleSave();
            });
        }
    }

    // ------------------------------------------------------------------------
    // HISTORY (UNDO / REDO)
    // ------------------------------------------------------------------------
    function emitHistory() {
        if (onHistoryChange) {
            onHistoryChange({
                canUndo: state.undoStack.length > 0,
                canRedo: state.redoStack.length > 0
            });
        }
    }

    function pushHistory(cmd) {
        state.undoStack.push(cmd);
        if (state.undoStack.length > MAX_HISTORY) state.undoStack.shift();
        state.redoStack = [];
        emitHistory();
    }

    function clearHistory() {
        state.undoStack = [];
        state.redoStack = [];
        emitHistory();
    }

    function undo() {
        if (state.undoStack.length === 0) return false;
        const cmd = state.undoStack.pop();
        clearLassoSelection(false);
        clearTextSelection();

        switch (cmd.type) {
            case 'add_stroke': {
                const idx = state.strokes.lastIndexOf(cmd.stroke);
                if (idx !== -1) state.strokes.splice(idx, 1);
                else if (state.strokes.length > 0) state.strokes.pop();
                break;
            }
            case 'erase_strokes':
            case 'lasso_delete': {
                const sorted = [...cmd.entries].sort((a, b) => a.index - b.index);
                for (const item of sorted) {
                    const insertAt = Math.max(0, Math.min(state.strokes.length, item.index));
                    state.strokes.splice(insertAt, 0, item.stroke);
                }
                break;
            }
            case 'lasso_transform': {
                cmd.indices.forEach((strokeIdx, k) => {
                    const st = state.strokes[strokeIdx];
                    if (!st) return;
                    st.points = cmd.before[k].points.map((p) => ({ ...p }));
                    st.size = cmd.before[k].size;
                    finalizeStrokeBounds(st);
                    invalidateStrokeCache(st);
                });
                break;
            }
            case 'lasso_recolor': {
                cmd.indices.forEach((strokeIdx, k) => {
                    const st = state.strokes[strokeIdx];
                    if (st) st.color = cmd.beforeColors[k];
                });
                break;
            }
            case 'lasso_duplicate': {
                state.strokes.splice(state.strokes.length - cmd.added.length, cmd.added.length);
                break;
            }
            case 'cards_change': {
                state.cards = cloneCards(cmd.before);
                break;
            }
            case 'ocr_replace': {
                const sorted = [...cmd.deletedEntries].sort((a, b) => a.index - b.index);
                for (const item of sorted) {
                    const insertAt = Math.max(0, Math.min(state.strokes.length, item.index));
                    state.strokes.splice(insertAt, 0, item.stroke);
                }
                state.cards = cloneCards(cmd.beforeCards);
                break;
            }
            case 'images_change': {
                state.images = cloneImagesShallow(cmd.before);
                rebuildSpatialImagesDOM();
                break;
            }
        }

        state.redoStack.push(cmd);
        emitHistory();
        renderInfiniteBoard();
        if (onScheduleSave) onScheduleSave();
        return true;
    }

    function redo() {
        if (state.redoStack.length === 0) return false;
        const cmd = state.redoStack.pop();
        clearLassoSelection(false);
        clearTextSelection();

        switch (cmd.type) {
            case 'add_stroke': {
                state.strokes.push(cmd.stroke);
                break;
            }
            case 'erase_strokes':
            case 'lasso_delete': {
                const sortedDesc = [...cmd.entries].sort((a, b) => b.index - a.index);
                for (const item of sortedDesc) {
                    const idx = state.strokes.indexOf(item.stroke);
                    if (idx !== -1) state.strokes.splice(idx, 1);
                    else if (item.index < state.strokes.length) state.strokes.splice(item.index, 1);
                }
                break;
            }
            case 'lasso_transform': {
                cmd.indices.forEach((strokeIdx, k) => {
                    const st = state.strokes[strokeIdx];
                    if (!st) return;
                    st.points = cmd.after[k].points.map((p) => ({ ...p }));
                    st.size = cmd.after[k].size;
                    finalizeStrokeBounds(st);
                    invalidateStrokeCache(st);
                });
                break;
            }
            case 'lasso_recolor': {
                cmd.indices.forEach((strokeIdx) => {
                    const st = state.strokes[strokeIdx];
                    if (st) st.color = cmd.afterColor;
                });
                break;
            }
            case 'lasso_duplicate': {
                for (const st of cmd.added) state.strokes.push(st);
                break;
            }
            case 'cards_change': {
                state.cards = cloneCards(cmd.after);
                break;
            }
            case 'ocr_replace': {
                const sortedDesc = [...cmd.deletedEntries].sort((a, b) => b.index - a.index);
                for (const item of sortedDesc) {
                    const idx = state.strokes.indexOf(item.stroke);
                    if (idx !== -1) state.strokes.splice(idx, 1);
                    else if (item.index < state.strokes.length) state.strokes.splice(item.index, 1);
                }
                state.cards = cloneCards(cmd.afterCards);
                break;
            }
            case 'images_change': {
                state.images = cloneImagesShallow(cmd.after);
                rebuildSpatialImagesDOM();
                break;
            }
        }

        state.undoStack.push(cmd);
        emitHistory();
        renderInfiniteBoard();
        if (onScheduleSave) onScheduleSave();
        return true;
    }

    // ------------------------------------------------------------------------
    // PIPELINE LIVE O(1) IDENTICA AL TRATTO FINALE (PENNA) & PASSAGGIO UNICO (EVIDENZIATORE)
    // ------------------------------------------------------------------------
    function clearLiveCanvas() {
        if (liveRafId !== null) {
            cancelAnimationFrame(liveRafId);
            liveRafId = null;
        }
        liveStrokeRenderedIdx = 0;
        liveCtx.clearRect(0, 0, infW, infH);
    }

    function appendFastLiveStrokeSegments() {
        const stroke = state.activeStroke;
        if (!stroke || !stroke.points || stroke.points.length === 0) return;

        const pts = stroke.points;

        // Evidenziatore o forma raddrizzata: singolo ctx.stroke() pulito (nessun accumulo di opacità)
        if (stroke.isHighlighter || stroke.isSnapped) {
            liveCtx.clearRect(0, 0, infW, infH);
            renderStrokeToContext(liveCtx, stroke, worldToScreen, state.cam.zoom, state.paperTheme);
            liveStrokeRenderedIdx = pts.length;
            return;
        }

        // Penna: append O(1) dei soli nuovi segmenti curvi quadratici (identici al pixel al tratto finale)
        if (pts.length <= liveStrokeRenderedIdx) return;

        const color = resolveInkColor(stroke.color, state.paperTheme, false);
        liveCtx.save();
        liveCtx.lineCap = 'round';
        liveCtx.lineJoin = 'round';
        liveCtx.strokeStyle = color;
        liveCtx.globalAlpha = 1.0;
        liveCtx.lineWidth = (stroke.size || 2.0) * state.cam.zoom;

        liveCtx.beginPath();
        if (pts.length === 1) {
            const p0 = worldToScreen(pts[0].x, pts[0].y);
            liveCtx.moveTo(p0.x, p0.y);
            liveCtx.lineTo(p0.x + 0.05, p0.y + 0.05);
        } else {
            const startIdx = Math.max(1, liveStrokeRenderedIdx);
            for (let i = startIdx; i < pts.length; i++) {
                if (i === 1) {
                    const p0 = worldToScreen(pts[0].x, pts[0].y);
                    const p1 = worldToScreen(pts[1].x, pts[1].y);
                    liveCtx.moveTo(p0.x, p0.y);
                    liveCtx.lineTo((p0.x + p1.x) * 0.5, (p0.y + p1.y) * 0.5);
                } else {
                    const pPrev2 = worldToScreen(pts[i - 2].x, pts[i - 2].y);
                    const pPrev1 = worldToScreen(pts[i - 1].x, pts[i - 1].y);
                    const pCurr = worldToScreen(pts[i].x, pts[i].y);
                    liveCtx.moveTo((pPrev2.x + pPrev1.x) * 0.5, (pPrev2.y + pPrev1.y) * 0.5);
                    liveCtx.quadraticCurveTo(
                        pPrev1.x,
                        pPrev1.y,
                        (pPrev1.x + pCurr.x) * 0.5,
                        (pPrev1.y + pCurr.y) * 0.5
                    );
                }
            }
        }
        liveCtx.stroke();
        liveCtx.restore();
        liveStrokeRenderedIdx = pts.length;
    }

    function scheduleFastLiveStroke() {
        if (liveRafId !== null) return;
        liveRafId = requestAnimationFrame(() => {
            liveRafId = null;
            appendFastLiveStrokeSegments();
        });
    }

    function renderLiveOverlayNow() {
        liveCtx.clearRect(0, 0, infW, infH);
        liveStrokeRenderedIdx = 0;

        if (state.activeStroke) {
            appendFastLiveStrokeSegments();
        }

        const paperCfg = PAPER_THEMES[state.paperTheme] || PAPER_THEMES.obsidian;
        const accentStroke = paperCfg.isLight ? '#0284c7' : '#7dd3fc';

        // Anello gomma
        if (state.eraserCursorScreen && (state.tool === 'eraser' || state.tempEraserActive)) {
            liveCtx.save();
            liveCtx.strokeStyle = paperCfg.isLight ? 'rgba(15, 23, 42, 0.55)' : 'rgba(248, 250, 252, 0.72)';
            liveCtx.fillStyle = paperCfg.isLight ? 'rgba(15, 23, 42, 0.08)' : 'rgba(255, 255, 255, 0.08)';
            liveCtx.lineWidth = 1.5;
            liveCtx.beginPath();
            liveCtx.arc(state.eraserCursorScreen.x, state.eraserCursorScreen.y, 16, 0, Math.PI * 2);
            liveCtx.fill();
            liveCtx.stroke();
            liveCtx.restore();
        }

        // Selezione Testo Libero (riquadro minimale + maniglia larghezza laterale destra)
        if (state.textSelection.selectedId && state.textSelection.editingId !== state.textSelection.selectedId) {
            const card = state.cards.find((c) => c.id === state.textSelection.selectedId);
            if (card) {
                const layout = measureTextCardLayout(card);
                const tl = worldToScreen(layout.wx, layout.wy);
                const br = worldToScreen(layout.wx + layout.width, layout.wy + layout.height);
                const pad = 6;
                const bx = tl.x - pad;
                const by = tl.y - pad;
                const bw = (br.x - tl.x) + pad * 2;
                const bh = (br.y - tl.y) + pad * 2;

                liveCtx.save();
                liveCtx.strokeStyle = accentStroke;
                liveCtx.lineWidth = 1.4;
                liveCtx.setLineDash([5, 4]);
                liveCtx.strokeRect(bx, by, bw, bh);
                liveCtx.setLineDash([]);

                // Maniglia laterale destra per ridimensionare la colonna di testo
                const hx = bx + bw;
                const hy = by + bh * 0.5;
                liveCtx.fillStyle = '#ffffff';
                liveCtx.strokeStyle = accentStroke;
                liveCtx.lineWidth = 2;
                liveCtx.beginPath();
                liveCtx.arc(hx, hy, 6.5, 0, Math.PI * 2);
                liveCtx.fill();
                liveCtx.stroke();
                liveCtx.restore();
            }
        }

        // Tracciato Lazo live
        if (state.lasso.drawing && state.lasso.path.length > 1) {
            const appState = getAppState();
            const [r1, g1, b1] = appState.palette.rgb1;
            liveCtx.save();
            liveCtx.strokeStyle = paperCfg.isLight ? '#0284c7' : `rgba(${r1}, ${g1}, ${b1}, 0.95)`;
            liveCtx.fillStyle = paperCfg.isLight ? 'rgba(2, 132, 199, 0.09)' : `rgba(${r1}, ${g1}, ${b1}, 0.11)`;
            liveCtx.lineWidth = 1.6;
            liveCtx.setLineDash([6, 4]);
            liveCtx.beginPath();
            const p0 = worldToScreen(state.lasso.path[0].x, state.lasso.path[0].y);
            liveCtx.moveTo(p0.x, p0.y);
            for (let i = 1; i < state.lasso.path.length; i++) {
                const sp = worldToScreen(state.lasso.path[i].x, state.lasso.path[i].y);
                liveCtx.lineTo(sp.x, sp.y);
            }
            liveCtx.closePath();
            liveCtx.fill();
            liveCtx.stroke();
            liveCtx.restore();
        }

        // Bounding Box selezione Lazo
        if (state.lasso.selectedIndices.length > 0 && state.lasso.bbox) {
            const { minX, minY, maxX, maxY } = state.lasso.bbox;
            const tl = worldToScreen(minX, minY);
            const br = worldToScreen(maxX, maxY);
            const bw = br.x - tl.x;
            const bh = br.y - tl.y;

            liveCtx.save();
            liveCtx.strokeStyle = accentStroke;
            liveCtx.fillStyle = paperCfg.isLight ? 'rgba(2, 132, 199, 0.06)' : 'rgba(125, 211, 252, 0.08)';
            liveCtx.lineWidth = 1.5;
            liveCtx.setLineDash([5, 4]);
            liveCtx.fillRect(tl.x, tl.y, bw, bh);
            liveCtx.strokeRect(tl.x, tl.y, bw, bh);
            liveCtx.setLineDash([]);

            const corners = [
                { x: tl.x, y: tl.y },
                { x: br.x, y: tl.y },
                { x: tl.x, y: br.y },
                { x: br.x, y: br.y }
            ];
            for (const c of corners) {
                liveCtx.fillStyle = '#ffffff';
                liveCtx.strokeStyle = accentStroke;
                liveCtx.lineWidth = 2;
                liveCtx.beginPath();
                liveCtx.arc(c.x, c.y, 6, 0, Math.PI * 2);
                liveCtx.fill();
                liveCtx.stroke();
            }
            liveCtx.restore();
            positionLassoActionBar(tl, br);
        }
    }

    function scheduleLiveOverlayRender() {
        if (liveRafId !== null) return;
        liveRafId = requestAnimationFrame(() => {
            liveRafId = null;
            renderLiveOverlayNow();
        });
    }

    function renderInfiniteBoard() {
        if (infW <= 0 || infH <= 0) return;
        infCtx.clearRect(0, 0, infW, infH);

        const topLeft = screenToWorld(0, 0);
        const bottomRight = screenToWorld(infW, infH);
        const paperCfg = PAPER_THEMES[state.paperTheme] || PAPER_THEMES.obsidian;
        const appState = getAppState();

        // 1. Griglia proporzionale continua (fino al 1000%)
        if (state.gridStyle !== 'none') {
            let worldStep = 34;
            while (worldStep * state.cam.zoom < 16) worldStep *= 2;

            const screenStep = worldStep * state.cam.zoom;
            const firstWorldX = Math.floor(topLeft.x / worldStep) * worldStep;
            const firstWorldY = Math.floor(topLeft.y / worldStep) * worldStep;
            const startScreen = worldToScreen(firstWorldX, firstWorldY);
            const [r1, g1, b1] = appState.palette.rgb1;

            infCtx.save();
            if (state.gridStyle === 'lines') {
                infCtx.strokeStyle = paperCfg.lineColor || `rgba(${r1}, ${g1}, ${b1}, 0.11)`;
                infCtx.lineWidth = Math.min(1.8, Math.max(1.0, Math.sqrt(state.cam.zoom)));
                infCtx.beginPath();
                for (let x = startScreen.x; x <= infW + screenStep; x += screenStep) {
                    infCtx.moveTo(x, 0);
                    infCtx.lineTo(x, infH);
                }
                for (let y = startScreen.y; y <= infH + screenStep; y += screenStep) {
                    infCtx.moveTo(0, y);
                    infCtx.lineTo(infW, y);
                }
                infCtx.stroke();
            } else if (state.gridStyle === 'dots') {
                const dotR = Math.min(2.8, Math.max(1.1, 1.15 * Math.sqrt(state.cam.zoom)));
                infCtx.fillStyle = paperCfg.dotColor || `rgba(${r1}, ${g1}, ${b1}, 0.24)`;
                infCtx.beginPath();
                for (let x = startScreen.x; x <= infW + screenStep; x += screenStep) {
                    for (let y = startScreen.y; y <= infH + screenStep; y += screenStep) {
                        infCtx.moveTo(x + dotR, y);
                        infCtx.arc(x, y, dotR, 0, Math.PI * 2);
                    }
                }
                infCtx.fill();
            }
            infCtx.restore();
        }

        // 2. Tratti salvati (poligoni calligrafici in cache)
        const pad = 64 / state.cam.zoom;
        const selectedSet = state.lasso.selectedIndices.length > 0 ? new Set(state.lasso.selectedIndices) : null;

        for (let i = 0; i < state.strokes.length; i++) {
            const stroke = state.strokes[i];
            if (stroke.minX === undefined) finalizeStrokeBounds(stroke);
            if (
                stroke.maxX < topLeft.x - pad ||
                stroke.minX > bottomRight.x + pad ||
                stroke.maxY < topLeft.y - pad ||
                stroke.minY > bottomRight.y + pad
            ) {
                continue;
            }
            renderStrokeToContext(
                infCtx,
                stroke,
                worldToScreen,
                state.cam.zoom,
                state.paperTheme,
                { isSelected: selectedSet ? selectedSet.has(i) : false }
            );
        }

        // 3. Testo libero direttamente su canvas (zero riquadri/box)
        renderFreeTextsOnCanvas();

        // 4. Sincronizza immagini, eventuale editor trasparente attivo e overlay
        updateSpatialImagesTransform();
        if (state.textSelection.editingId) {
            syncInlineTextareaTransform();
            positionCardFormatToolbar();
            renderSelectedTextWikiLinks(getActiveTextCard());
        } else if (state.textSelection.selectedId) {
            positionCardFormatToolbar();
            renderSelectedTextWikiLinks(getActiveTextCard());
        }

        if (state.lasso.selectedIndices.length > 0 || state.textSelection.selectedId || state.activeStroke) {
            renderLiveOverlayNow();
        }

        if (zoomHudEl) {
            zoomHudEl.textContent = `${Math.round(state.cam.zoom * 100)}%`;
        }
    }

    function resize() {
        if (!workspaceEl) return;
        const rect = workspaceEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        infW = rect.width;
        infH = rect.height;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        const pixW = Math.floor(infW * dpr);
        const pixH = Math.floor(infH * dpr);

        infCanvas.width = pixW;
        infCanvas.height = pixH;
        infCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

        liveCanvas.width = pixW;
        liveCanvas.height = pixH;
        liveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

        renderInfiniteBoard();
    }

    // ------------------------------------------------------------------------
    // GOMMA & SBLOCCO IMMAGINI
    // ------------------------------------------------------------------------
    function eraseAtWorldPoint(wp) {
        const radius = 16 / state.cam.zoom;
        let removedAny = false;
        for (let i = state.strokes.length - 1; i >= 0; i--) {
            const s = state.strokes[i];
            if (strokeIntersectsCircle(s, wp.x, wp.y, radius)) {
                state.eraserSessionRemoved.push({ index: i, stroke: s });
                state.strokes.splice(i, 1);
                removedAny = true;
            }
        }
        if (removedAny) renderInfiniteBoard();
    }

    function flushEraserSession() {
        if (state.eraserSessionRemoved.length > 0) {
            pushHistory({ type: 'erase_strokes', entries: state.eraserSessionRemoved });
            state.eraserSessionRemoved = [];
            if (onScheduleSave) onScheduleSave();
        }
    }

    function findImageAtWorldPoint(wx, wy) {
        for (let i = state.images.length - 1; i >= 0; i--) {
            const img = state.images[i];
            if (wx >= img.wx && wx <= img.wx + img.width && wy >= img.wy && wy <= img.wy + img.height) {
                return img;
            }
        }
        return null;
    }

    function canDirectInteractWithObjects(e) {
        if (state.tool === 'pan' || state.tool === 'lasso') return true;
        if (e.pointerType === 'touch' && state.inputMode === 'pen-only') return true;
        return false;
    }

    function cancelImageLongPress() {
        clearTimeout(state.imgUnlock.timer);
        state.imgUnlock.timer = null;
        state.imgUnlock.pointerId = null;
    }

    // ------------------------------------------------------------------------
    // STRUMENTO LAZO & OCR
    // ------------------------------------------------------------------------
    function computeLassoBbox() {
        if (state.lasso.selectedIndices.length === 0) {
            state.lasso.bbox = null;
            return;
        }
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const idx of state.lasso.selectedIndices) {
            const s = state.strokes[idx];
            if (!s) continue;
            if (s.minX === undefined) finalizeStrokeBounds(s);
            if (s.minX < minX) minX = s.minX;
            if (s.minY < minY) minY = s.minY;
            if (s.maxX > maxX) maxX = s.maxX;
            if (s.maxY > maxY) maxY = s.maxY;
        }
        const pad = 10 / state.cam.zoom;
        state.lasso.bbox = {
            minX: minX - pad,
            minY: minY - pad,
            maxX: maxX + pad,
            maxY: maxY + pad
        };
    }

    function positionLassoActionBar(tl, br) {
        if (!lassoActionBar) return;
        lassoActionBar.classList.remove('hidden');
        const barW = lassoActionBar.offsetWidth || 300;
        const barH = lassoActionBar.offsetHeight || 40;
        let left = (tl.x + br.x) * 0.5 - barW * 0.5;
        left = Math.max(12, Math.min(infW - barW - 12, left));
        let top = tl.y - barH - 12;
        if (top < 68) top = br.y + 12;
        if (top + barH > infH - 16) top = Math.max(68, infH - barH - 16);
        lassoActionBar.style.left = `${left}px`;
        lassoActionBar.style.top = `${top}px`;
    }

    function clearLassoSelection(redraw = true) {
        state.lasso.drawing = false;
        state.lasso.path = [];
        state.lasso.selectedIndices = [];
        state.lasso.bbox = null;
        state.lasso.dragMode = null;
        state.lasso.beforeSnapshots = null;
        if (lassoActionBar) lassoActionBar.classList.add('hidden');
        if (redraw) {
            clearLiveCanvas();
            renderInfiniteBoard();
        }
    }

    function hitTestLassoHandle(sx, sy) {
        if (!state.lasso.bbox || state.lasso.selectedIndices.length === 0) return null;
        const { minX, minY, maxX, maxY } = state.lasso.bbox;
        const tl = worldToScreen(minX, minY);
        const br = worldToScreen(maxX, maxY);
        const r = 18;
        if (Math.hypot(sx - tl.x, sy - tl.y) <= r) return 'resize-nw';
        if (Math.hypot(sx - br.x, sy - tl.y) <= r) return 'resize-ne';
        if (Math.hypot(sx - tl.x, sy - br.y) <= r) return 'resize-sw';
        if (Math.hypot(sx - br.x, sy - br.y) <= r) return 'resize-se';
        if (sx >= tl.x && sx <= br.x && sy >= tl.y && sy <= br.y) return 'move';
        return null;
    }

    function finishLassoSelection() {
        const poly = state.lasso.path;
        state.lasso.drawing = false;
        if (poly.length < 3) {
            clearLassoSelection(true);
            return;
        }
        let pMinX = Infinity, pMinY = Infinity, pMaxX = -Infinity, pMaxY = -Infinity;
        for (const p of poly) {
            if (p.x < pMinX) pMinX = p.x;
            if (p.y < pMinY) pMinY = p.y;
            if (p.x > pMaxX) pMaxX = p.x;
            if (p.y > pMaxY) pMaxY = p.y;
        }

        const selected = [];
        for (let i = 0; i < state.strokes.length; i++) {
            const s = state.strokes[i];
            if (!s.points || s.points.length === 0) continue;
            if (s.minX === undefined) finalizeStrokeBounds(s);
            if (s.maxX < pMinX || s.minX > pMaxX || s.maxY < pMinY || s.minY > pMaxY) continue;

            let hits = 0;
            const step = Math.max(1, Math.floor(s.points.length / 28));
            let checked = 0;
            for (let k = 0; k < s.points.length; k += step) {
                checked++;
                if (pointInPolygon(s.points[k].x, s.points[k].y, poly)) hits++;
            }
            if (hits > 0 && (hits / checked >= 0.35 || hits >= 1)) {
                selected.push(i);
            }
        }

        state.lasso.path = [];
        state.lasso.selectedIndices = selected;
        if (selected.length === 0) {
            clearLassoSelection(true);
            return;
        }

        computeLassoBbox();
        renderInfiniteBoard();
        renderLiveOverlayNow();
        if (onToast) onToast(`${selected.length} ${selected.length === 1 ? 'tratto selezionato' : 'tratti selezionati'}`);
    }

    function recolorLassoSelection(newColor) {
        if (state.lasso.selectedIndices.length === 0) return;
        const indices = [...state.lasso.selectedIndices];
        const beforeColors = indices.map((i) => state.strokes[i]?.color || 'ink-auto');
        indices.forEach((i) => {
            if (state.strokes[i]) state.strokes[i].color = newColor;
        });
        pushHistory({ type: 'lasso_recolor', indices, beforeColors, afterColor: newColor });
        renderInfiniteBoard();
        if (onScheduleSave) onScheduleSave();
    }

    function duplicateLassoSelection() {
        if (state.lasso.selectedIndices.length === 0) return;
        const offset = 22 / state.cam.zoom;
        const added = [];
        const newIndices = [];
        for (const idx of state.lasso.selectedIndices) {
            const orig = state.strokes[idx];
            if (!orig) continue;
            const copy = {
                color: orig.color,
                size: orig.size,
                isHighlighter: Boolean(orig.isHighlighter),
                isSnapped: Boolean(orig.isSnapped),
                points: orig.points.map((p) => ({ ...p, x: p.x + offset, y: p.y + offset }))
            };
            finalizeStrokeBounds(copy);
            state.strokes.push(copy);
            added.push(copy);
            newIndices.push(state.strokes.length - 1);
        }
        if (added.length > 0) {
            pushHistory({ type: 'lasso_duplicate', added });
            state.lasso.selectedIndices = newIndices;
            computeLassoBbox();
            renderInfiniteBoard();
            if (onScheduleSave) onScheduleSave();
            if (onToast) onToast(`Duplicati ${added.length} tratti`);
        }
    }

    function deleteLassoSelection() {
        if (state.lasso.selectedIndices.length === 0) return;
        const sortedDesc = [...state.lasso.selectedIndices].sort((a, b) => b - a);
        const entries = [];
        for (const idx of sortedDesc) {
            if (state.strokes[idx]) {
                entries.push({ index: idx, stroke: state.strokes[idx] });
                state.strokes.splice(idx, 1);
            }
        }
        if (entries.length > 0) {
            pushHistory({ type: 'lasso_delete', entries });
            clearLassoSelection(true);
            if (onScheduleSave) onScheduleSave();
            if (onToast) onToast('Selezione eliminata');
        }
    }

    function closeOcrPreviewModal() {
        ocrPendingContext = null;
        const ocrSizeMenu = document.getElementById('ocr-size-menu');
        if (ocrSizeMenu) ocrSizeMenu.classList.add('hidden');
        if (ocrPreviewModal) ocrPreviewModal.classList.add('hidden');
    }

    function syncOcrFontSizeUI(size) {
        ocrSelectedFontSize = clampFontSize(size);
        const ta = document.getElementById('ocr-preview-textarea');
        const lbl = document.getElementById('btn-ocr-size-label');
        const customInp = document.getElementById('ocr-size-custom-input');
        const presetsEl = document.getElementById('ocr-size-presets');
        if (lbl) lbl.textContent = String(ocrSelectedFontSize);
        if (customInp && document.activeElement !== customInp) {
            customInp.value = String(ocrSelectedFontSize);
        }
        if (presetsEl) {
            presetsEl.querySelectorAll('[data-preset-size]').forEach((b) => {
                b.classList.toggle('is-active', parseInt(b.dataset.presetSize, 10) === ocrSelectedFontSize);
            });
        }
        if (ta) {
            // In anteprima limita il rendering visivo a 44px per restare editabile nella modale,
            // applicando poi la misura esatta (fino a 200px) sulla lavagna.
            ta.style.fontSize = `${Math.min(44, ocrSelectedFontSize)}px`;
        }
    }

    function openOcrPreviewModal(ocrResult, context, { preserveStyle = false } = {}) {
        if (!ocrPreviewModal) return;
        const recognizedText = ocrResult?.text || '';
        const confidence = ocrResult?.confidence || 0;
        const engine = ocrResult?.engine || 'local';
        const fallbackUsed = Boolean(ocrResult?.fallbackUsed);
        const fallbackReason = ocrResult?.fallbackReason || 'errore connessione';

        ocrPendingContext = { ...context, engine, fallbackUsed };
        if (!preserveStyle) {
            ocrSelectedFontSize = lastPreferredFontSize;
            ocrSelectedFontFamily = lastPreferredFontFamily || 'Plus Jakarta Sans';
            ocrSelectedTextColor = lastPreferredTextColor || 'ink-auto';
        }
        if (ocrResult?.outputMode) {
            ocrSelectedOutputMode = ocrResult.outputMode;
        }

        const ta = document.getElementById('ocr-preview-textarea');
        const confEl = document.getElementById('ocr-confidence-badge');
        const engEl = document.getElementById('ocr-engine-badge');
        const switchBtn = document.getElementById('btn-ocr-switch-engine');
        const fallbackBanner = document.getElementById('ocr-fallback-banner');
        const ctxHint = document.getElementById('ocr-context-hint');
        const appSt = (getAppState && getAppState()) || {};
        const ocrPrefs = appSt.ocrPrefs || {};
        const hasApiKey = Boolean(ocrPrefs.geminiApiKey && ocrPrefs.geminiApiKey.trim());

        renderOcrFontButtons();
        renderOcrColorSwatches();

        if (ta) {
            ta.value = recognizedText;
            ta.style.fontFamily = getTextFontStack(ocrSelectedFontFamily);
        }
        syncOcrFontSizeUI(ocrSelectedFontSize);
        syncOcrColorUI();

        if (engEl) {
            engEl.textContent = engine === 'ai-vision' ? 'AI Vision' : 'OCR Locale';
            engEl.classList.toggle('is-ai', engine === 'ai-vision');
        }
        if (confEl) {
            if (fallbackUsed) {
                confEl.textContent = recognizedText
                    ? `FALLBACK LOCALE · ${Math.max(1, confidence)}%`
                    : 'FALLBACK LOCALE · NESSUN TESTO';
            } else if (engine === 'ai-vision') {
                const modelLabel = ocrResult?.model ? String(ocrResult.model).toUpperCase() : 'GEMINI VISION';
                confEl.textContent = recognizedText ? modelLabel : 'NESSUN TESTO RILEVATO';
            } else {
                confEl.textContent = recognizedText
                    ? `AFFIDABILITÀ ${Math.max(1, confidence)}%`
                    : 'NESSUN TESTO RILEVATO';
            }
        }
        if (fallbackBanner) {
            if (fallbackUsed) {
                fallbackBanner.textContent = `AI Vision non raggiungibile (${fallbackReason}) → usato OCR Locale`;
                fallbackBanner.classList.remove('hidden');
            } else {
                fallbackBanner.classList.add('hidden');
                fallbackBanner.textContent = '';
            }
        }
        if (ctxHint) {
            const cTitle = appSt.activeBoardContext?.title || '';
            const cLobe = appSt.activeBoardContext?.lobeLabel || '';
            if (cTitle || cLobe) {
                ctxHint.textContent = `Contesto: ${[cTitle, cLobe].filter(Boolean).join(' · ')}`;
            } else {
                ctxHint.textContent = '';
            }
        }
        if (switchBtn) {
            if (hasApiKey) {
                switchBtn.classList.remove('hidden');
                switchBtn.disabled = false;
                switchBtn.dataset.targetEngine = engine === 'ai-vision' ? 'local' : 'ai-vision';
                switchBtn.textContent = engine === 'ai-vision'
                    ? 'Rileggi con OCR Locale'
                    : 'Rileggi con AI Vision';
            } else {
                switchBtn.classList.add('hidden');
            }
        }

        ocrPreviewModal.querySelectorAll('[data-ocr-mode]').forEach((b) => {
            b.classList.toggle('is-active', b.dataset.ocrMode === ocrSelectedOutputMode);
        });
        ocrPreviewModal.querySelectorAll('.ocr-font-btn').forEach((b) => {
            b.classList.toggle('is-active', b.dataset.ocrFont === ocrSelectedFontFamily);
        });
        ocrPreviewModal.classList.remove('hidden');
        if (ta) {
            setTimeout(() => {
                ta.focus();
                ta.setSelectionRange(ta.value.length, ta.value.length);
            }, 30);
        }
    }

    async function startLassoOcrConversion(forceEngine = 'auto', rerunContext = null, overrideMode = null) {
        if (ocrBusy) return;

        let selectedIndices;
        let selectedStrokes;
        let bboxCopy;

        if (rerunContext) {
            selectedIndices = rerunContext.selectedIndices;
            selectedStrokes = rerunContext.selectedStrokes;
            bboxCopy = rerunContext.bbox;
        } else {
            if (state.lasso.selectedIndices.length === 0 || !state.lasso.bbox) return;
            selectedIndices = [...state.lasso.selectedIndices];
            selectedStrokes = selectedIndices.map((i) => state.strokes[i]).filter(Boolean);
            bboxCopy = { ...state.lasso.bbox };
        }

        const activeMode = overrideMode || ocrSelectedOutputMode || 'text';
        ocrSelectedOutputMode = activeMode;

        ocrBusy = true;
        const ocrBtn = lassoActionBar ? lassoActionBar.querySelector('[data-lasso-action="ocr"]') : null;
        const switchBtn = document.getElementById('btn-ocr-switch-engine');
        if (ocrBtn) {
            ocrBtn.disabled = true;
            ocrBtn.classList.add('is-active');
        }
        if (switchBtn) switchBtn.disabled = true;

        const appSt = (getAppState && getAppState()) || {};
        const ocrPrefs = appSt.ocrPrefs || {};
        const apiKey = String(ocrPrefs.geminiApiKey || '').trim();
        const modelId = String(ocrPrefs.modelId || '').trim();
        const useAiVision = Boolean(ocrPrefs.useAiVision);
        const contextTitle = appSt.activeBoardContext?.title || '';
        const contextLobe = appSt.activeBoardContext?.lobeLabel || '';
        const willTryAi =
            forceEngine === 'ai-vision'
                ? Boolean(apiKey)
                : (forceEngine !== 'local' && Boolean(apiKey) && useAiVision && navigator.onLine);

        if (onToast) {
            onToast(willTryAi ? 'AI Vision: lettura scrittura...' : 'Lettura scrittura (OCR locale)...');
        }

        try {
            const result = await recognizeHandwriting(selectedStrokes, {
                apiKey,
                modelId,
                useAiVision,
                forceEngine,
                contextTitle,
                contextLobe,
                outputMode: activeMode,
                onModelResolved: onOcrModelResolved,
                onProgress: (m) => {
                    if (m.status === 'loading tesseract core' || m.status === 'loading language traineddata') {
                        if (onToast) onToast('Inizializzazione motore OCR locale...');
                    }
                }
            });

            openOcrPreviewModal(
                result,
                { selectedIndices, selectedStrokes, bbox: bboxCopy },
                { preserveStyle: Boolean(rerunContext) }
            );
        } catch (err) {
            console.error(err);
            if (onToast) onToast('Motore OCR non disponibile offline al primo avvio');
        } finally {
            ocrBusy = false;
            if (ocrBtn) {
                ocrBtn.disabled = false;
                ocrBtn.classList.remove('is-active');
            }
            if (switchBtn) switchBtn.disabled = false;
        }
    }

    function initOcrModalEvents() {
        if (!ocrPreviewModal) return;
        const ta = document.getElementById('ocr-preview-textarea');
        const closeBtn = document.getElementById('btn-close-ocr-modal');
        const replaceBtn = document.getElementById('btn-ocr-replace');
        const keepBtn = document.getElementById('btn-ocr-keep');
        const copyBtn = document.getElementById('btn-ocr-copy');
        const switchBtn = document.getElementById('btn-ocr-switch-engine');
        const ocrSizeDec = document.getElementById('btn-ocr-size-dec');
        const ocrSizeInc = document.getElementById('btn-ocr-size-inc');
        const ocrSizeTrigger = document.getElementById('btn-ocr-size-trigger');
        const ocrSizeMenu = document.getElementById('ocr-size-menu');
        const ocrSizePresets = document.getElementById('ocr-size-presets');
        const ocrSizeCustomInp = document.getElementById('ocr-size-custom-input');
        const ocrSizeCustomOk = document.getElementById('btn-ocr-size-custom-ok');

        if (closeBtn) closeBtn.addEventListener('click', closeOcrPreviewModal);
        ocrPreviewModal.addEventListener('click', (ev) => {
            if (ev.target === ocrPreviewModal) {
                closeOcrPreviewModal();
                return;
            }
            if (
                ocrSizeMenu &&
                !ocrSizeMenu.classList.contains('hidden') &&
                !ocrSizeMenu.contains(ev.target) &&
                ocrSizeTrigger &&
                !ocrSizeTrigger.contains(ev.target)
            ) {
                ocrSizeMenu.classList.add('hidden');
            }
        });

        if (switchBtn) {
            switchBtn.addEventListener('click', () => {
                if (!ocrPendingContext || ocrBusy) return;
                const target = switchBtn.dataset.targetEngine || 'local';
                startLassoOcrConversion(target, ocrPendingContext, ocrSelectedOutputMode);
            });
        }

        ocrPreviewModal.querySelectorAll('[data-ocr-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const nextMode = btn.dataset.ocrMode || 'text';
                ocrSelectedOutputMode = nextMode;
                ocrPreviewModal.querySelectorAll('[data-ocr-mode]').forEach((b) => {
                    b.classList.toggle('is-active', b === btn);
                });
                if (ocrPendingContext && !ocrBusy) {
                    const preferredEngine = ocrPendingContext.engine === 'ai-vision' ? 'ai-vision' : 'auto';
                    startLassoOcrConversion(preferredEngine, ocrPendingContext, nextMode);
                }
            });
        });

        if (ocrSizePresets) {
            renderFontSizePresetButtons(ocrSizePresets, 16, (sz) => {
                syncOcrFontSizeUI(sz);
                lastPreferredFontSize = ocrSelectedFontSize;
                if (ocrSizeMenu) ocrSizeMenu.classList.add('hidden');
            });
        }
        if (ocrSizeDec) {
            ocrSizeDec.addEventListener('click', () => {
                syncOcrFontSizeUI(getPrevFontSizeStep(ocrSelectedFontSize));
                lastPreferredFontSize = ocrSelectedFontSize;
            });
        }
        if (ocrSizeInc) {
            ocrSizeInc.addEventListener('click', () => {
                syncOcrFontSizeUI(getNextFontSizeStep(ocrSelectedFontSize));
                lastPreferredFontSize = ocrSelectedFontSize;
            });
        }
        if (ocrSizeTrigger && ocrSizeMenu) {
            ocrSizeTrigger.addEventListener('click', (ev) => {
                ev.stopPropagation();
                ocrSizeMenu.classList.toggle('hidden');
                if (!ocrSizeMenu.classList.contains('hidden') && ocrSizeCustomInp) {
                    ocrSizeCustomInp.value = String(ocrSelectedFontSize);
                }
            });
        }
        const commitOcrCustomSize = () => {
            if (!ocrSizeCustomInp) return;
            const raw = parseInt(ocrSizeCustomInp.value, 10);
            if (Number.isFinite(raw)) {
                syncOcrFontSizeUI(raw);
                lastPreferredFontSize = ocrSelectedFontSize;
            }
            if (ocrSizeMenu) ocrSizeMenu.classList.add('hidden');
        };
        if (ocrSizeCustomInp) {
            ocrSizeCustomInp.addEventListener('keydown', (ev) => {
                ev.stopPropagation();
                if (ev.key === 'Enter') {
                    ev.preventDefault();
                    commitOcrCustomSize();
                } else if (ev.key === 'Escape') {
                    ev.preventDefault();
                    if (ocrSizeMenu) ocrSizeMenu.classList.add('hidden');
                }
            });
        }
        if (ocrSizeCustomOk) {
            ocrSizeCustomOk.addEventListener('click', (ev) => {
                ev.stopPropagation();
                commitOcrCustomSize();
            });
        }

        renderOcrFontButtons();
        renderOcrColorSwatches();

        // 1. Sostituisci tratti -> testo libero diretto su canvas (zero riquadro, singolo Undo/Redo)
        if (replaceBtn) {
            replaceBtn.addEventListener('click', () => {
                if (!ocrPendingContext) return;
                const finalText = (ta ? ta.value : '').trim();
                if (!finalText) {
                    if (onToast) onToast('Inserisci o correggi il testo prima di confermare');
                    return;
                }
                const { selectedIndices, bbox } = ocrPendingContext;
                const beforeCards = cloneCards(state.cards);
                const sortedDesc = [...selectedIndices].sort((a, b) => b - a);
                const deletedEntries = [];
                for (const idx of sortedDesc) {
                    if (state.strokes[idx]) {
                        deletedEntries.push({ index: idx, stroke: state.strokes[idx] });
                        state.strokes.splice(idx, 1);
                    }
                }

                lastPreferredFontSize = ocrSelectedFontSize;
                lastPreferredFontFamily = ocrSelectedFontFamily;
                lastPreferredTextColor = ocrSelectedTextColor || 'ink-auto';
                notifyTextPrefsChanged();
                const baseW = Math.max(220, Math.min(540, Math.round((bbox.maxX - bbox.minX) + 40)));
                const textW = computeAutoExpandedWidth(baseW, ocrSelectedFontSize);
                addTextCard({
                    wx: bbox.minX,
                    wy: bbox.minY,
                    width: textW,
                    fontSize: ocrSelectedFontSize,
                    fontFamily: ocrSelectedFontFamily,
                    textColor: ocrSelectedTextColor || 'ink-auto',
                    text: finalText,
                    recordHistory: false,
                    focusNew: false
                });

                pushHistory({
                    type: 'ocr_replace',
                    deletedEntries,
                    beforeCards,
                    afterCards: cloneCards(state.cards)
                });

                closeOcrPreviewModal();
                clearLassoSelection(true);
                if (onScheduleSave) onScheduleSave();
                if (onToast) onToast('Tratti convertiti in testo libero');
            });
        }

        // 2. Mantieni entrambi -> testo libero subito sotto i tratti
        if (keepBtn) {
            keepBtn.addEventListener('click', () => {
                if (!ocrPendingContext) return;
                const finalText = (ta ? ta.value : '').trim();
                if (!finalText) {
                    if (onToast) onToast('Inserisci o correggi il testo prima di confermare');
                    return;
                }
                const { bbox } = ocrPendingContext;
                lastPreferredFontSize = ocrSelectedFontSize;
                lastPreferredFontFamily = ocrSelectedFontFamily;
                lastPreferredTextColor = ocrSelectedTextColor || 'ink-auto';
                notifyTextPrefsChanged();
                const baseW = Math.max(220, Math.min(540, Math.round((bbox.maxX - bbox.minX) + 40)));
                const textW = computeAutoExpandedWidth(baseW, ocrSelectedFontSize);
                addTextCard({
                    wx: bbox.minX,
                    wy: bbox.maxY + 14 / state.cam.zoom,
                    width: textW,
                    fontSize: ocrSelectedFontSize,
                    fontFamily: ocrSelectedFontFamily,
                    textColor: ocrSelectedTextColor || 'ink-auto',
                    text: finalText,
                    recordHistory: true,
                    focusNew: false
                });
                closeOcrPreviewModal();
                clearLassoSelection(true);
                if (onToast) onToast('Testo aggiunto sotto i tratti');
            });
        }

        // 3. Copia negli appunti
        if (copyBtn) {
            copyBtn.addEventListener('click', async () => {
                const textToCopy = (ta ? ta.value : '').trim();
                if (!textToCopy) {
                    if (onToast) onToast('Nessun testo da copiare');
                    return;
                }
                try {
                    if (navigator.clipboard && navigator.clipboard.writeText) {
                        await navigator.clipboard.writeText(textToCopy);
                    } else if (ta) {
                        ta.select();
                        document.execCommand('copy');
                    }
                    if (onToast) onToast('Testo copiato negli appunti');
                } catch {
                    if (onToast) onToast('Impossibile accedere agli appunti');
                }
            });
        }
    }

    // ------------------------------------------------------------------------
    // POINTER EVENTS CANVAS (SCRITTURA ANTI-DROP + TESTO DIRETTO SU CANVAS)
    // ------------------------------------------------------------------------
    function countActiveTouchPointers() {
        let count = 0;
        for (const p of state.pointers.values()) {
            if (p.type === 'touch') count++;
        }
        return count;
    }

    function getTouchPointersArray() {
        const arr = [];
        for (const p of state.pointers.values()) {
            if (p.type === 'touch') arr.push(p);
        }
        return arr;
    }

    function isStylusEraserEvent(e) {
        if (e.pointerType !== 'pen') return false;
        return e.button === 5 || (e.buttons & 32) !== 0 || e.button === 2 || (e.buttons & 2) !== 0;
    }

    infCanvas.addEventListener('contextmenu', (e) => e.preventDefault());
    infCanvas.addEventListener('touchstart', (e) => { e.preventDefault(); }, { passive: false });
    infCanvas.addEventListener('touchmove', (e) => { e.preventDefault(); }, { passive: false });

    infCanvas.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
        if (e.pointerType === 'touch' && state.activePenPointerId !== null) return;

        // Se si stava modificando un testo inline, chiude e consolida sul canvas
        if (state.textSelection.editingId) {
            commitInlineTextEdit();
        }

        infCanvas.setPointerCapture(e.pointerId);
        const rect = infCanvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        state.pointers.set(e.pointerId, { x: sx, y: sy, type: e.pointerType });

        // Gesti multi-dito touch
        if (e.pointerType === 'touch') {
            const touchCount = countActiveTouchPointers();
            if (touchCount === 1) {
                state.touchGesture.maxFingers = 1;
                state.touchGesture.startTime = performance.now();
                state.touchGesture.startPos = new Map([[e.pointerId, { x: sx, y: sy }]]);
                state.touchGesture.moved = false;
            } else {
                state.touchGesture.maxFingers = Math.max(state.touchGesture.maxFingers, touchCount);
                state.touchGesture.startPos.set(e.pointerId, { x: sx, y: sy });
            }

            if (touchCount >= 2) {
                clearTimeout(state.snapTimer);
                cancelImageLongPress();
                state.textSelection.dragMode = null;
                state.textSelection.dragPointerId = null;

                if (state.activeStroke && state.activePenPointerId === null) {
                    const age = performance.now() - state.activeStrokeStartTime;
                    if (age <= 80 || state.activeStroke.points.length <= 4) {
                        // Micro-tratto embrionale prima di pinch-zoom -> annulla silenziosamente
                        state.activeStroke = null;
                        state.activeStrokePointerId = null;
                        clearLiveCanvas();
                    } else {
                        commitActiveStroke();
                    }
                }
                state.singleTouchPanId = null;
                state.lasso.drawing = false;
                renderLiveOverlayNow();

                const tPts = getTouchPointersArray();
                state.lastPinchDist = Math.hypot(tPts[0].x - tPts[1].x, tPts[0].y - tPts[1].y);
                state.lastPanCenter = { x: (tPts[0].x + tPts[1].x) * 0.5, y: (tPts[0].y + tPts[1].y) * 0.5 };
                return;
            }
        }

        const wp = screenToWorld(sx, sy);

        // Interazione diretta con testo libero selezionato (sposta / ridimensiona larghezza)
        if (state.textSelection.selectedId && state.pointers.size === 1) {
            const textHit = hitTestSelectedTextHandle(sx, sy);
            if (textHit) {
                const selCard = state.cards.find((c) => c.id === state.textSelection.selectedId);
                if (selCard) {
                    state.textSelection.dragMode = textHit;
                    state.textSelection.dragPointerId = e.pointerId;
                    state.textSelection.startX = sx;
                    state.textSelection.startY = sy;
                    state.textSelection.startWx = selCard.wx;
                    state.textSelection.startWy = selCard.wy;
                    state.textSelection.startW = selCard.width || 260;
                    state.textSelection.moved = false;
                    state.textSelection.beforeDragSnapshot = cloneCards(state.cards);
                    return;
                }
            }
        }

        // Selezione / doppio tap su testo libero (in Pan, Lazo o 1 dito in Solo Penna)
        if (canDirectInteractWithObjects(e) && state.pointers.size === 1) {
            const hitText = findTextAtWorldPoint(wp.x, wp.y);
            if (hitText) {
                const now = performance.now();
                const isDoubleTap =
                    state.textSelection.lastTapId === hitText.id &&
                    (now - state.textSelection.lastTapTime) < 380 &&
                    Math.hypot(sx - state.textSelection.lastTapX, sy - state.textSelection.lastTapY) < 24;

                if (isDoubleTap) {
                    state.textSelection.lastTapId = null;
                    openInlineTextEditor(hitText);
                    return;
                }

                state.textSelection.lastTapId = hitText.id;
                state.textSelection.lastTapTime = now;
                state.textSelection.lastTapX = sx;
                state.textSelection.lastTapY = sy;

                selectTextCard(hitText);
                // Consente subito il trascinamento diretto del testo appena toccato
                state.textSelection.dragMode = 'move';
                state.textSelection.dragPointerId = e.pointerId;
                state.textSelection.startX = sx;
                state.textSelection.startY = sy;
                state.textSelection.startWx = hitText.wx;
                state.textSelection.startWy = hitText.wy;
                state.textSelection.startW = hitText.width || 260;
                state.textSelection.moved = false;
                state.textSelection.beforeDragSnapshot = cloneCards(state.cards);
                return;
            } else if (state.textSelection.selectedId) {
                clearTextSelection();
            }

            // Sblocco diretto immagine bloccata (pressione prolungata 420ms / doppio tap)
            if (!state.imageEditMode && state.images.length > 0) {
                const hitImg = findImageAtWorldPoint(wp.x, wp.y);
                if (hitImg) {
                    state.imgUnlock.pointerId = e.pointerId;
                    state.imgUnlock.imgId = hitImg.id;
                    state.imgUnlock.startX = sx;
                    state.imgUnlock.startY = sy;
                    state.imgUnlock.moved = false;
                    clearTimeout(state.imgUnlock.timer);
                    state.imgUnlock.timer = setTimeout(() => {
                        if (state.imgUnlock.pointerId === e.pointerId && !state.imgUnlock.moved && !state.imageEditMode) {
                            state.singleTouchPanId = null;
                            state.lastPanCenter = null;
                            state.lasso.drawing = false;
                            state.lasso.path = [];
                            clearLiveCanvas();
                            toggleImageEditMode(true);
                        }
                    }, IMAGE_LONG_PRESS_MS);
                }
            }
        } else if (state.textSelection.selectedId) {
            clearTextSelection();
        }

        // Modalità SOLO PENNA: un dito fa pan
        if (e.pointerType === 'touch' && state.inputMode === 'pen-only') {
            state.singleTouchPanId = e.pointerId;
            state.lastPanCenter = { x: sx, y: sy };
            return;
        }

        if (e.pointerType === 'pen') {
            state.activePenPointerId = e.pointerId;
            state.singleTouchPanId = null;
        }

        if ((e.pointerType === 'mouse' && e.button === 1) || state.tool === 'pan') {
            state.lastPanCenter = { x: sx, y: sy };
            return;
        }

        if (isStylusEraserEvent(e)) {
            state.tempEraserActive = true;
            state.eraserSessionRemoved = [];
            state.eraserCursorScreen = { x: sx, y: sy };
            eraseAtWorldPoint(wp);
            renderLiveOverlayNow();
            return;
        }

        if (state.tool === 'eraser') {
            state.eraserSessionRemoved = [];
            state.eraserCursorScreen = { x: sx, y: sy };
            eraseAtWorldPoint(wp);
            renderLiveOverlayNow();
            return;
        }

        if (state.tool === 'lasso') {
            const hit = hitTestLassoHandle(sx, sy);
            if (hit) {
                cancelImageLongPress();
                state.lasso.dragMode = hit;
                state.lasso.dragStartWorld = wp;
                state.lasso.origBbox = { ...state.lasso.bbox };
                state.lasso.beforeSnapshots = state.lasso.selectedIndices.map((idx) => ({
                    points: state.strokes[idx].points.map((p) => ({ ...p })),
                    size: state.strokes[idx].size
                }));
                return;
            }
            clearLassoSelection(true);
            state.lasso.drawing = true;
            state.lasso.path = [wp];
            renderLiveOverlayNow();
            return;
        }

        // ATTACCO A LATENZA ZERO (input grezzo 1:1 diretto su pointerdown, zero filtri)
        state.snappedCurrent = false;
        state.activeStrokePointerId = e.pointerId;
        state.activeStrokeStartTime = performance.now();
        state.activeStroke = {
            color: state.color,
            size: state.size,
            isHighlighter: state.tool === 'highlighter',
            isSnapped: false,
            points: [{ x: wp.x, y: wp.y }]
        };
        clearLiveCanvas();
        appendFastLiveStrokeSegments();
    });

    infCanvas.addEventListener('pointermove', (e) => {
        if (!state.pointers.has(e.pointerId)) {
            if ((state.tool === 'eraser' || isStylusEraserEvent(e)) && e.pointerType !== 'touch') {
                const rect = infCanvas.getBoundingClientRect();
                state.eraserCursorScreen = { x: e.clientX - rect.left, y: e.clientY - rect.top };
                scheduleLiveOverlayRender();
            }
            return;
        }

        const rect = infCanvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        state.pointers.set(e.pointerId, { x: sx, y: sy, type: e.pointerType });

        // Spostamento / ridimensionamento testo libero selezionato
        if (state.textSelection.dragMode && state.textSelection.dragPointerId === e.pointerId) {
            const card = state.cards.find((c) => c.id === state.textSelection.selectedId);
            if (card) {
                const dxScreen = sx - state.textSelection.startX;
                const dyScreen = sy - state.textSelection.startY;
                if (Math.hypot(dxScreen, dyScreen) > 4) state.textSelection.moved = true;

                if (state.textSelection.dragMode === 'move') {
                    card.wx = state.textSelection.startWx + dxScreen / state.cam.zoom;
                    card.wy = state.textSelection.startWy + dyScreen / state.cam.zoom;
                } else if (state.textSelection.dragMode === 'resize') {
                    card.width = Math.round(Math.max(
                        MIN_TEXT_WIDTH,
                        Math.min(MAX_TEXT_WIDTH, state.textSelection.startW + dxScreen / state.cam.zoom)
                    ));
                }
                renderInfiniteBoard();
            }
            return;
        }

        if (state.imgUnlock.pointerId === e.pointerId && !state.imgUnlock.moved) {
            if (Math.hypot(sx - state.imgUnlock.startX, sy - state.imgUnlock.startY) > 12) {
                state.imgUnlock.moved = true;
                cancelImageLongPress();
            }
        }

        if (e.pointerType === 'touch') {
            const orig = state.touchGesture.startPos.get(e.pointerId);
            if (orig && Math.hypot(sx - orig.x, sy - orig.y) > 18) {
                state.touchGesture.moved = true;
            }
        }

        // Pinch-Zoom focal-point + Pan a 2 dita touch
        const touchCount = countActiveTouchPointers();
        if (e.pointerType === 'touch' && touchCount >= 2 && state.activePenPointerId === null) {
            const tPts = getTouchPointersArray();
            const dist = Math.hypot(tPts[0].x - tPts[1].x, tPts[0].y - tPts[1].y);
            const center = { x: (tPts[0].x + tPts[1].x) * 0.5, y: (tPts[0].y + tPts[1].y) * 0.5 };

            if (state.lastPinchDist && state.lastPanCenter && dist > 6) {
                const nextZoom = state.cam.zoom * (dist / state.lastPinchDist);
                applyZoomAtScreenPoint(nextZoom, center.x, center.y, state.lastPanCenter.x, state.lastPanCenter.y);
            }
            state.lastPinchDist = dist;
            state.lastPanCenter = center;
            renderInfiniteBoard();
            return;
        }

        // Pan 1 dito (Solo Penna) o strumento Pan o tasto centrale mouse
        if (
            state.singleTouchPanId === e.pointerId ||
            (state.tool === 'pan' && state.lastPanCenter) ||
            (e.pointerType === 'mouse' && (e.buttons & 4) !== 0 && state.lastPanCenter)
        ) {
            if (state.lastPanCenter) {
                state.cam.x -= (sx - state.lastPanCenter.x) / state.cam.zoom;
                state.cam.y -= (sy - state.lastPanCenter.y) / state.cam.zoom;
                state.lastPanCenter = { x: sx, y: sy };
                renderInfiniteBoard();
            }
            return;
        }

        if (e.pointerType === 'touch' && state.activePenPointerId !== null) return;

        // Gomma
        if (state.tool === 'eraser' || state.tempEraserActive) {
            const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
            for (const ev of events) {
                const esx = ev.clientX - rect.left;
                const esy = ev.clientY - rect.top;
                state.eraserCursorScreen = { x: esx, y: esy };
                eraseAtWorldPoint(screenToWorld(esx, esy));
            }
            scheduleLiveOverlayRender();
            return;
        }

        // Lazo
        if (state.tool === 'lasso') {
            const wp = screenToWorld(sx, sy);
            if (state.lasso.drawing) {
                const last = state.lasso.path[state.lasso.path.length - 1];
                if (!last || Math.hypot(wp.x - last.x, wp.y - last.y) > 4 / state.cam.zoom) {
                    state.lasso.path.push(wp);
                    scheduleLiveOverlayRender();
                }
                return;
            }
            if (state.lasso.dragMode && state.lasso.beforeSnapshots) {
                if (state.lasso.dragMode === 'move') {
                    const dx = wp.x - state.lasso.dragStartWorld.x;
                    const dy = wp.y - state.lasso.dragStartWorld.y;
                    state.lasso.selectedIndices.forEach((strokeIdx, k) => {
                        const st = state.strokes[strokeIdx];
                        const orig = state.lasso.beforeSnapshots[k];
                        if (!st || !orig) return;
                        st.points = orig.points.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy }));
                        finalizeStrokeBounds(st);
                        invalidateStrokeCache(st);
                    });
                    computeLassoBbox();
                    renderInfiniteBoard();
                } else if (state.lasso.dragMode.startsWith('resize-')) {
                    const ob = state.lasso.origBbox;
                    const corner = state.lasso.dragMode.slice(7);
                    const anchorX = corner.includes('w') ? ob.maxX : ob.minX;
                    const anchorY = corner.includes('n') ? ob.maxY : ob.minY;
                    const origW = Math.max(10 / state.cam.zoom, ob.maxX - ob.minX);
                    const origH = Math.max(10 / state.cam.zoom, ob.maxY - ob.minY);
                    const rawScaleX = Math.abs(wp.x - anchorX) / origW;
                    const rawScaleY = Math.abs(wp.y - anchorY) / origH;
                    const scale = Math.max(0.15, Math.min(8.0, (rawScaleX + rawScaleY) * 0.5));

                    state.lasso.selectedIndices.forEach((strokeIdx, k) => {
                        const st = state.strokes[strokeIdx];
                        const orig = state.lasso.beforeSnapshots[k];
                        if (!st || !orig) return;
                        st.points = orig.points.map((p) => ({
                            ...p,
                            x: anchorX + (p.x - anchorX) * scale,
                            y: anchorY + (p.y - anchorY) * scale
                        }));
                        st.size = Math.max(0.6, Math.min(48, orig.size * scale));
                        finalizeStrokeBounds(st);
                        invalidateStrokeCache(st);
                    });
                    computeLassoBbox();
                    renderInfiniteBoard();
                }
                return;
            }
            return;
        }

        // Scrittura attiva: input grezzo 1:1 da getCoalescedEvents + soglia spaziale 1.2 / zoom (zero lag)
        if (state.activeStroke && state.activeStrokePointerId === e.pointerId && !state.snappedCurrent) {
            const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
            const events = coalesced && coalesced.length > 0 ? coalesced : [e];
            const minDist = 1.2 / state.cam.zoom;

            for (const ev of events) {
                const wp = screenToWorld(ev.clientX - rect.left, ev.clientY - rect.top);
                const pts = state.activeStroke.points;
                const lastPt = pts[pts.length - 1];
                if (Math.hypot(wp.x - lastPt.x, wp.y - lastPt.y) >= minDist) {
                    pts.push({ x: wp.x, y: wp.y });
                }

                // Hold-to-Snap forme
                clearTimeout(state.snapTimer);
                state.snapTimer = setTimeout(() => {
                    if (!state.activeStroke || state.snappedCurrent) return;
                    const snapped = recognizeAndSnapShape(state.activeStroke.points, state.cam.zoom);
                    if (snapped) {
                        state.activeStroke.points = snapped.points;
                        state.activeStroke.isSnapped = true;
                        state.snappedCurrent = true;
                        if (onToast) onToast(snapped.label);
                        renderLiveOverlayNow();
                    }
                }, state.snapDelayMs);
            }

            // Penna: disegno sincrono O(1) immediato; Evidenziatore: singolo passaggio su rAF
            if (state.activeStroke.isHighlighter) {
                scheduleFastLiveStroke();
            } else {
                appendFastLiveStrokeSegments();
            }
        }
    });

    function commitActiveStroke() {
        if (!state.activeStroke) return;
        const finished = state.activeStroke;
        state.activeStroke = null;
        state.activeStrokePointerId = null;
        clearLiveCanvas();

        finalizeStrokeBounds(finished);
        state.strokes.push(finished);
        pushHistory({ type: 'add_stroke', stroke: finished });

        // Genera una sola volta il poligono calligrafico definitivo su #infinite-canvas
        renderStrokeToContext(infCtx, finished, worldToScreen, state.cam.zoom, state.paperTheme);

        if (onScheduleSave) onScheduleSave();
        if (onStrokeCommitPulse) onStrokeCommitPulse();
    }

    function handlePointerEnd(e) {
        const wasTouch = e.pointerType === 'touch';
        const rect = infCanvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        // Chiusura spostamento / ridimensionamento testo libero
        if (state.textSelection.dragMode && state.textSelection.dragPointerId === e.pointerId) {
            const wasMoved = state.textSelection.moved;
            const beforeSnap = state.textSelection.beforeDragSnapshot;
            state.textSelection.dragMode = null;
            state.textSelection.dragPointerId = null;
            state.textSelection.beforeDragSnapshot = null;

            if (wasMoved && beforeSnap) {
                pushHistory({ type: 'cards_change', before: beforeSnap, after: cloneCards(state.cards) });
                if (onScheduleSave) onScheduleSave();
            }
            state.pointers.delete(e.pointerId);
            return;
        }

        // Doppio tap diretto su immagine bloccata
        if (state.imgUnlock.pointerId === e.pointerId) {
            const wasUnmoved = !state.imgUnlock.moved && Math.hypot(sx - state.imgUnlock.startX, sy - state.imgUnlock.startY) <= 14;
            const tappedImgId = state.imgUnlock.imgId;
            cancelImageLongPress();

            if (wasUnmoved && tappedImgId && !state.imageEditMode) {
                const now = performance.now();
                const isDoubleTap =
                    state.imgUnlock.lastTapImgId === tappedImgId &&
                    (now - state.imgUnlock.lastTapTime) < 360 &&
                    Math.hypot(sx - state.imgUnlock.lastTapX, sy - state.imgUnlock.lastTapY) < 24;

                if (isDoubleTap) {
                    state.imgUnlock.lastTapImgId = null;
                    state.lasso.drawing = false;
                    state.lasso.path = [];
                    clearLiveCanvas();
                    toggleImageEditMode(true);
                } else {
                    state.imgUnlock.lastTapImgId = tappedImgId;
                    state.imgUnlock.lastTapTime = now;
                    state.imgUnlock.lastTapX = sx;
                    state.imgUnlock.lastTapY = sy;
                }
            }
        }

        const remainingTouchesBeforeDelete = countActiveTouchPointers();
        state.pointers.delete(e.pointerId);

        if (state.activePenPointerId === e.pointerId) state.activePenPointerId = null;
        if (state.singleTouchPanId === e.pointerId) {
            state.singleTouchPanId = null;
            state.lastPanCenter = null;
        }

        // Doppio tap 2 dita = Undo, 3 dita = Redo
        if (wasTouch && countActiveTouchPointers() === 0) {
            const g = state.touchGesture;
            const now = performance.now();
            const duration = now - g.startTime;
            if (!g.moved && duration < 270 && (g.maxFingers === 2 || g.maxFingers === 3)) {
                if (g.lastTapFingers === g.maxFingers && (now - g.lastTapTime) < 390) {
                    g.lastTapFingers = 0;
                    if (g.maxFingers === 2) {
                        if (undo() && onToast) onToast('Annullato (2 dita)');
                    } else if (g.maxFingers === 3) {
                        if (redo() && onToast) onToast('Ripristinato (3 dita)');
                    }
                } else {
                    g.lastTapFingers = g.maxFingers;
                    g.lastTapTime = now;
                }
            }
            g.maxFingers = 0;
            g.startPos.clear();
        }

        if (countActiveTouchPointers() < 2) {
            state.lastPinchDist = null;
            if (!state.singleTouchPanId && state.tool !== 'pan') state.lastPanCenter = null;
        }
        if (state.tool === 'pan' && state.pointers.size === 0) {
            state.lastPanCenter = null;
        }

        clearTimeout(state.snapTimer);

        if (state.tool === 'eraser' || state.tempEraserActive) {
            flushEraserSession();
            state.tempEraserActive = false;
            if (e.pointerType === 'touch' || e.type === 'pointercancel') {
                state.eraserCursorScreen = null;
            }
            renderLiveOverlayNow();
        }

        if (state.tool === 'lasso') {
            if (state.lasso.drawing) {
                finishLassoSelection();
            } else if (state.lasso.dragMode && state.lasso.beforeSnapshots) {
                const afterSnapshots = state.lasso.selectedIndices.map((idx) => ({
                    points: state.strokes[idx].points.map((p) => ({ ...p })),
                    size: state.strokes[idx].size
                }));
                pushHistory({
                    type: 'lasso_transform',
                    indices: [...state.lasso.selectedIndices],
                    before: state.lasso.beforeSnapshots,
                    after: afterSnapshots
                });
                state.lasso.dragMode = null;
                state.lasso.beforeSnapshots = null;
                if (onScheduleSave) onScheduleSave();
            }
        }

        // CONSOLIDAMENTO ANTI-DROP: cattura punto finale (>= 0.1 / zoom) e salva su pointerup / pointercancel
        if (state.activeStroke && state.activeStrokePointerId === e.pointerId) {
            const pts = state.activeStroke.points;
            if (!state.snappedCurrent && Number.isFinite(sx) && Number.isFinite(sy)) {
                const endWp = screenToWorld(sx, sy);
                const lastPt = pts[pts.length - 1];
                if (!lastPt || Math.hypot(endWp.x - lastPt.x, endWp.y - lastPt.y) >= 0.1 / state.cam.zoom) {
                    pts.push({ x: endWp.x, y: endWp.y });
                }
            }

            if (e.type === 'pointerup') {
                commitActiveStroke();
            } else if (e.type === 'pointercancel') {
                // Non scartare tratti reali interrotti da pointercancel su Android se non è un pinch multi-dito
                if (pts.length >= 2 && remainingTouchesBeforeDelete < 2) {
                    commitActiveStroke();
                } else {
                    state.activeStroke = null;
                    state.activeStrokePointerId = null;
                    clearLiveCanvas();
                }
            }
        }
    }

    infCanvas.addEventListener('pointerup', handlePointerEnd);
    infCanvas.addEventListener('pointercancel', handlePointerEnd);
    infCanvas.addEventListener('pointerleave', () => {
        if (state.eraserCursorScreen) {
            state.eraserCursorScreen = null;
            renderLiveOverlayNow();
        }
    });

    infCanvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const rect = infCanvas.getBoundingClientRect();
        const fx = e.clientX - rect.left;
        const fy = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        applyZoomAtScreenPoint(state.cam.zoom * factor, fx, fy);
        renderInfiniteBoard();
    }, { passive: false });

    // ------------------------------------------------------------------------
    // IMMAGINI SPAZIALI
    // ------------------------------------------------------------------------
    function updateSpatialImagesTransform() {
        for (const imgObj of state.images) {
            const el = spatialImagesLayer.querySelector(`[data-img-id="${imgObj.id}"]`);
            if (!el) continue;
            const sp = worldToScreen(imgObj.wx, imgObj.wy);
            el.style.left = `${sp.x}px`;
            el.style.top = `${sp.y}px`;
            el.style.transform = `scale(${state.cam.zoom})`;
        }
    }

    function rebuildSpatialImagesDOM() {
        spatialImagesLayer.innerHTML = '';
        spatialImagesLayer.classList.toggle('editing-images', state.imageEditMode);
        if (onImageEditStateChange) {
            onImageEditStateChange({ count: state.images.length, editing: state.imageEditMode });
        }

        for (const imgObj of state.images) {
            const el = document.createElement('div');
            const isTransparentPdf = Boolean(imgObj.transparentBg || String(imgObj.id || '').startsWith('img_pdf_'));
            el.className = `spatial-image-item ${isTransparentPdf ? 'is-transparent-pdf' : ''} ${state.imageEditMode ? 'is-editable' : ''}`;
            el.style.width = `${imgObj.width}px`;
            el.style.height = `${imgObj.height}px`;
            el.dataset.imgId = imgObj.id;
            el.innerHTML = `<img src="${imgObj.dataUrl}" alt="">`;

            if (state.imageEditMode) {
                const bar = document.createElement('div');
                bar.className = 'img-ctrl-bar';
                bar.innerHTML = `
                    <span class="text-10 font-mono-code accent-text flex items-center gap-1">${ICON_GRIP_SVG}<span>Sposta</span></span>
                    <div class="flex items-center gap-1">
                        <button type="button" class="btn-lock-img text-10 font-mono-code px-2 py-0-5 rounded bg-sky-tint-25 text-sky-200 flex items-center gap-1 cursor-pointer">${ICON_CHECK_SVG}<span>Scrivi sopra</span></button>
                        <button type="button" title="Elimina immagine" class="btn-del-img text-10 font-mono-code px-1-5 py-0-5 rounded bg-rose-tint-30 text-rose-200 flex items-center cursor-pointer">${ICON_CLOSE_SVG}</button>
                    </div>
                `;

                const resizeHandle = document.createElement('div');
                resizeHandle.className = 'img-resize-handle';
                resizeHandle.title = 'Ridimensiona immagine';
                resizeHandle.innerHTML = ICON_RESIZE_SVG;

                el.addEventListener('pointerdown', (ev) => {
                    if (ev.target.closest('button') || ev.target.closest('.img-resize-handle')) return;
                    ev.stopPropagation();
                    activeImageInteraction = {
                        type: 'drag',
                        imgObj,
                        el,
                        startX: ev.clientX,
                        startY: ev.clientY,
                        startWx: imgObj.wx,
                        startWy: imgObj.wy,
                        beforeImages: cloneImagesShallow(state.images)
                    };
                });

                resizeHandle.addEventListener('pointerdown', (ev) => {
                    ev.stopPropagation();
                    activeImageInteraction = {
                        type: 'resize',
                        imgObj,
                        el,
                        startX: ev.clientX,
                        startW: imgObj.width,
                        beforeImages: cloneImagesShallow(state.images)
                    };
                });

                bar.querySelector('.btn-lock-img').addEventListener('pointerdown', (ev) => ev.stopPropagation());
                bar.querySelector('.btn-lock-img').addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    toggleImageEditMode(false);
                });

                bar.querySelector('.btn-del-img').addEventListener('pointerdown', (ev) => ev.stopPropagation());
                bar.querySelector('.btn-del-img').addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    const before = cloneImagesShallow(state.images);
                    state.images = state.images.filter((x) => x.id !== imgObj.id);
                    pushHistory({ type: 'images_change', before, after: cloneImagesShallow(state.images) });
                    if (state.images.length === 0) state.imageEditMode = false;
                    rebuildSpatialImagesDOM();
                    if (onScheduleSave) onScheduleSave();
                });

                el.appendChild(bar);
                el.appendChild(resizeHandle);
            }

            spatialImagesLayer.appendChild(el);
        }
        updateSpatialImagesTransform();
    }

    async function insertImage(fileOrBlob) {
        if (!fileOrBlob) return;
        try {
            if (onToast) onToast('Inserimento immagine...');
            const { dataUrl, naturalW, naturalH } = await compressAndLoadImage(fileOrBlob);
            const displayW = Math.min(340, Math.max(160, naturalW));
            const displayH = Math.round(displayW * (naturalH / naturalW));
            const before = cloneImagesShallow(state.images);

            state.images.push({
                id: 'img_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
                wx: state.cam.x - displayW / 2,
                wy: state.cam.y - displayH / 2,
                width: displayW,
                height: displayH,
                aspect: naturalW / naturalH,
                dataUrl
            });

            pushHistory({ type: 'images_change', before, after: cloneImagesShallow(state.images) });
            state.imageEditMode = true;
            rebuildSpatialImagesDOM();
            if (onScheduleSave) onScheduleSave();
            if (onToast) onToast('Immagine inserita: posiziona o premi Scrivi sopra');
        } catch (err) {
            console.error(err);
            if (onToast) onToast('Immagine non valida');
        }
    }

    function toggleImageEditMode(forceState) {
        if (state.images.length === 0) {
            state.imageEditMode = false;
            rebuildSpatialImagesDOM();
            return;
        }
        state.imageEditMode = typeof forceState === 'boolean' ? forceState : !state.imageEditMode;
        rebuildSpatialImagesDOM();
        if (onToast) {
            onToast(state.imageEditMode
                ? 'Immagini sbloccate: sposta, ridimensiona o elimina'
                : 'Immagini bloccate: puoi scrivere sopra');
        }
    }

    window.addEventListener('pointermove', (ev) => {
        if (activeImageInteraction) {
            const { type, imgObj, el, startX, startY, startWx, startWy, startW } = activeImageInteraction;
            if (type === 'drag') {
                imgObj.wx = startWx + (ev.clientX - startX) / state.cam.zoom;
                imgObj.wy = startWy + (ev.clientY - startY) / state.cam.zoom;
                updateSpatialImagesTransform();
            } else if (type === 'resize') {
                const nextW = Math.max(80, startW + (ev.clientX - startX) / state.cam.zoom);
                imgObj.width = nextW;
                imgObj.height = Math.round(nextW / (imgObj.aspect || 1));
                el.style.width = `${imgObj.width}px`;
                el.style.height = `${imgObj.height}px`;
            }
        }
    });

    function endImageInteraction() {
        if (activeImageInteraction) {
            pushHistory({
                type: 'images_change',
                before: activeImageInteraction.beforeImages,
                after: cloneImagesShallow(state.images)
            });
            activeImageInteraction = null;
            if (onScheduleSave) onScheduleSave();
        }
    }

    window.addEventListener('pointerup', endImageInteraction);
    window.addEventListener('pointercancel', endImageInteraction);

    // ------------------------------------------------------------------------
    // COLOR PICKER CONTINUO HSV + INPUT HEX + PALETTE PERSONALIZZABILE
    // ------------------------------------------------------------------------
    function renderHsvSquare() {
        const svCanvas = document.getElementById('hsv-sv-canvas');
        if (!svCanvas) return;
        const ctx = svCanvas.getContext('2d');
        const w = svCanvas.width;
        const h = svCanvas.height;

        const [hr, hg, hb] = hsvToRgb(hsv.h, 1, 1);
        ctx.fillStyle = `rgb(${hr}, ${hg}, ${hb})`;
        ctx.fillRect(0, 0, w, h);

        const whiteGrad = ctx.createLinearGradient(0, 0, w, 0);
        whiteGrad.addColorStop(0, '#ffffff');
        whiteGrad.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = whiteGrad;
        ctx.fillRect(0, 0, w, h);

        const blackGrad = ctx.createLinearGradient(0, 0, 0, h);
        blackGrad.addColorStop(0, 'rgba(0,0,0,0)');
        blackGrad.addColorStop(1, '#000000');
        ctx.fillStyle = blackGrad;
        ctx.fillRect(0, 0, w, h);

        const rx = hsv.s * w;
        const ry = (1 - hsv.v) * h;
        ctx.save();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(rx, ry, 6, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = '#030408';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(rx, ry, 7.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
    }

    function applyColorSelection(colorValue, syncHsv = true) {
        if (hsvTarget === 'lasso' && state.lasso.selectedIndices.length > 0) {
            recolorLassoSelection(colorValue);
        } else {
            state.color = colorValue;
            if (onColorChange) onColorChange(colorValue, resolveInkColor(colorValue, state.paperTheme, false));
        }

        const hexInp = document.getElementById('hsv-hex-input');
        const prevDot = document.getElementById('hsv-preview-dot');
        const resolved = resolveInkColor(colorValue, state.paperTheme, false);

        if (syncHsv && colorValue !== 'ink-auto') {
            const parsed = hexToHsv(colorValue);
            hsv.h = parsed.h;
            hsv.s = parsed.s;
            hsv.v = parsed.v;
            const hueSlider = document.getElementById('hsv-hue-slider');
            if (hueSlider) hueSlider.value = Math.round(hsv.h);
            renderHsvSquare();
        }
        if (hexInp) {
            hexInp.value = colorValue === 'ink-auto' ? 'AUTO' : colorValue.toUpperCase();
        }
        if (prevDot) {
            prevDot.style.background = colorValue === 'ink-auto'
                ? 'linear-gradient(135deg, #f8fafc 50%, #0f172a 50%)'
                : resolved;
        }
        renderCustomPaletteDOM();
    }

    function renderCustomPaletteDOM() {
        const grid = document.getElementById('custom-palette-grid');
        if (!grid) return;
        grid.innerHTML = '';

        const autoBtn = document.createElement('button');
        autoBtn.type = 'button';
        autoBtn.title = 'Inchiostro Auto (bianco su scuro, nero su foglio chiaro)';
        autoBtn.className = `palette-swatch swatch-auto ${state.color === 'ink-auto' ? 'is-active' : ''}`;
        autoBtn.addEventListener('click', () => applyColorSelection('ink-auto', false));
        grid.appendChild(autoBtn);

        state.customPalette.forEach((hex, idx) => {
            const wrap = document.createElement('div');
            wrap.className = 'palette-swatch-wrap';

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.title = `${hex.toUpperCase()}`;
            btn.className = `palette-swatch ${state.color.toLowerCase() === hex.toLowerCase() ? 'is-active' : ''}`;
            btn.style.background = hex;
            btn.addEventListener('click', () => applyColorSelection(hex, true));
            wrap.appendChild(btn);

            if (state.customPalette.length > 3) {
                const del = document.createElement('button');
                del.type = 'button';
                del.className = 'palette-swatch-del';
                del.textContent = '×';
                del.title = 'Rimuovi dalla palette';
                del.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    state.customPalette.splice(idx, 1);
                    renderCustomPaletteDOM();
                    if (onPaletteChange) onPaletteChange([...state.customPalette]);
                });
                wrap.appendChild(del);
            }
            grid.appendChild(wrap);
        });

        if (state.customPalette.length < 10) {
            const addBtn = document.createElement('button');
            addBtn.type = 'button';
            addBtn.title = 'Salva colore corrente nella palette';
            addBtn.className = 'palette-swatch palette-add-btn';
            addBtn.textContent = '+';
            addBtn.addEventListener('click', () => {
                const [r, g, b] = hsvToRgb(hsv.h, hsv.s, hsv.v);
                const hex = rgbToHex(r, g, b);
                if (!state.customPalette.some((c) => c.toLowerCase() === hex.toLowerCase())) {
                    state.customPalette.push(hex);
                    renderCustomPaletteDOM();
                    if (onPaletteChange) onPaletteChange([...state.customPalette]);
                    if (onToast) onToast(`Colore ${hex.toUpperCase()} salvato in palette`);
                }
            });
            grid.appendChild(addBtn);
        }

        renderCardColorSwatches();
        renderOcrColorSwatches();
    }

    function initColorPickerEvents() {
        const svCanvas = document.getElementById('hsv-sv-canvas');
        const hueSlider = document.getElementById('hsv-hue-slider');
        const hexInput = document.getElementById('hsv-hex-input');

        if (svCanvas) {
            const updateSvFromEvent = (ev) => {
                const rect = svCanvas.getBoundingClientRect();
                hsv.s = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
                hsv.v = 1 - Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
                const [r, g, b] = hsvToRgb(hsv.h, hsv.s, hsv.v);
                renderHsvSquare();
                applyColorSelection(rgbToHex(r, g, b), false);
            };
            svCanvas.addEventListener('pointerdown', (ev) => {
                ev.stopPropagation();
                svCanvas.setPointerCapture(ev.pointerId);
                hsvDragging = true;
                updateSvFromEvent(ev);
            });
            svCanvas.addEventListener('pointermove', (ev) => {
                if (!hsvDragging) return;
                ev.stopPropagation();
                updateSvFromEvent(ev);
            });
            const endDrag = () => { hsvDragging = false; };
            svCanvas.addEventListener('pointerup', endDrag);
            svCanvas.addEventListener('pointercancel', endDrag);
        }

        if (hueSlider) {
            hueSlider.addEventListener('input', () => {
                hsv.h = parseFloat(hueSlider.value) || 0;
                const [r, g, b] = hsvToRgb(hsv.h, hsv.s, hsv.v);
                renderHsvSquare();
                applyColorSelection(rgbToHex(r, g, b), false);
            });
        }

        if (hexInput) {
            hexInput.addEventListener('change', () => {
                const raw = hexInput.value.trim().toUpperCase();
                if (raw === 'AUTO' || raw === 'INK-AUTO') {
                    applyColorSelection('ink-auto', false);
                    return;
                }
                const prefixed = raw.startsWith('#') ? raw : `#${raw}`;
                if (/^#[0-9A-F]{6}$/.test(prefixed)) {
                    applyColorSelection(prefixed.toLowerCase(), true);
                } else {
                    hexInput.value = state.color === 'ink-auto' ? 'AUTO' : state.color.toUpperCase();
                }
            });
        }

        if (lassoActionBar) {
            lassoActionBar.querySelectorAll('[data-lasso-color]').forEach((btn) => {
                btn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    recolorLassoSelection(btn.dataset.lassoColor);
                });
            });
            const dupBtn = lassoActionBar.querySelector('[data-lasso-action="duplicate"]');
            const delBtn = lassoActionBar.querySelector('[data-lasso-action="delete"]');
            const pickBtn = lassoActionBar.querySelector('[data-lasso-action="picker"]');
            const ocrBtn = lassoActionBar.querySelector('[data-lasso-action="ocr"]');
            if (dupBtn) dupBtn.addEventListener('click', (ev) => { ev.stopPropagation(); duplicateLassoSelection(); });
            if (delBtn) delBtn.addEventListener('click', (ev) => { ev.stopPropagation(); deleteLassoSelection(); });
            if (ocrBtn) ocrBtn.addEventListener('click', (ev) => { ev.stopPropagation(); startLassoOcrConversion(); });
            if (pickBtn) {
                pickBtn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    hsvTarget = 'lasso';
                    const pop = document.getElementById('color-picker-popover');
                    if (pop) pop.classList.remove('hidden');
                    renderHsvSquare();
                });
            }
        }

        renderHsvSquare();
        renderCustomPaletteDOM();
    }

    // ------------------------------------------------------------------------
    // API PUBBLICA
    // ------------------------------------------------------------------------
    function setTool(toolName) {
        state.tool = toolName;
        if (toolName !== 'lasso') clearLassoSelection(true);
        if (toolName !== 'pan' && toolName !== 'lasso') clearTextSelection();
        if (state.imageEditMode && (toolName === 'pen' || toolName === 'highlighter' || toolName === 'eraser' || toolName === 'lasso')) {
            toggleImageEditMode(false);
        }
        hsvTarget = 'pen';
        if (onToolChange) onToolChange(toolName);
    }

    function setSize(sz) {
        state.size = Math.max(0.8, Math.min(20, parseFloat(sz) || 2.4));
    }

    function setPaperTheme(themeKey) {
        if (!PAPER_THEMES[themeKey]) return;
        state.paperTheme = themeKey;
        if (workspaceEl) workspaceEl.dataset.paperTheme = themeKey;
        if (onColorChange) onColorChange(state.color, resolveInkColor(state.color, state.paperTheme, false));
        if (state.textSelection.editingId) syncInlineTextareaTransform();
        renderInfiniteBoard();
        renderLiveOverlayNow();
    }

    function setInputMode(mode) {
        state.inputMode = mode === 'pen-only' ? 'pen-only' : 'pen-touch';
    }

    function setGridStyle(style) {
        state.gridStyle = style || 'dots';
        renderInfiniteBoard();
    }

    function setSnapDelay(ms) {
        state.snapDelayMs = parseInt(ms, 10) || 450;
    }

    function setCustomPalette(palette) {
        if (Array.isArray(palette) && palette.length > 0) {
            state.customPalette = palette.slice(0, 10);
        } else {
            state.customPalette = [...DEFAULT_PALETTE];
        }
        renderCustomPaletteDOM();
    }

    function setPickerTarget(target) {
        hsvTarget = target === 'lasso' ? 'lasso' : 'pen';
    }

    function loadNeuron(mem) {
        clearLassoSelection(false);
        clearTextSelection();
        closeOcrPreviewModal();
        clearHistory();
        cancelImageLongPress();
        state.activeStroke = null;
        state.activeStrokePointerId = null;
        state.imageEditMode = false;

        state.cam = mem.viewport ? { ...mem.viewport } : { x: 0, y: 0, zoom: 1.0 };
        state.strokes = JSON.parse(JSON.stringify(mem.strokes || []));
        state.cards = JSON.parse(JSON.stringify(mem.cards || []));
        state.images = JSON.parse(JSON.stringify(mem.images || []));

        ensureInlineTextEditorDOM();
        resize();
        rebuildSpatialImagesDOM();
        clearLiveCanvas();
    }

    function centerView() {
        state.cam = { x: 0, y: 0, zoom: 1.0 };
        renderInfiniteBoard();
        if (onScheduleSave) onScheduleSave();
    }

    function getSnapshot() {
        return {
            strokes: state.strokes,
            cards: state.cards,
            images: state.images,
            viewport: { ...state.cam }
        };
    }

    ensureInlineTextEditorDOM();
    initColorPickerEvents();
    initCardFormatToolbarEvents();
    initOcrModalEvents();
    if (workspaceEl) workspaceEl.dataset.paperTheme = state.paperTheme;

    // Ridisegna automaticamente i testi liberi su canvas appena i Google Fonts completano il swap
    if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(() => {
            renderInfiniteBoard();
        }).catch(() => {});
    }

    return {
        resize,
        render: renderInfiniteBoard,
        loadNeuron,
        getSnapshot,
        setTool,
        setColor: (c) => { hsvTarget = 'pen'; applyColorSelection(c, true); },
        setSize,
        setPaperTheme,
        setInputMode,
        setGridStyle,
        setSnapDelay,
        setCustomPalette,
        setTextPrefs: ({ fontFamily, textColor } = {}) => {
            if (fontFamily && TEXT_FONTS.some((f) => f.key === fontFamily)) {
                lastPreferredFontFamily = fontFamily;
                ocrSelectedFontFamily = fontFamily;
            }
            if (textColor && typeof textColor === 'string') {
                lastPreferredTextColor = textColor;
                ocrSelectedTextColor = textColor;
            }
            renderOcrFontButtons();
            renderOcrColorSwatches();
        },
        setPickerTarget,
        undo,
        redo,
        centerView,
        addTextCard,
        insertImage,
        toggleImageEditMode,
        clearLassoSelection,
        hideCardFormatToolbar: clearTextSelection,
        closeOcrPreviewModal,
        isDrawingActive: () => Boolean(state.activeStroke),
        getState: () => ({
            tool: state.tool,
            color: state.color,
            resolvedColor: resolveInkColor(state.color, state.paperTheme, false),
            size: state.size,
            paperTheme: state.paperTheme,
            inputMode: state.inputMode,
            customPalette: [...state.customPalette]
        })
    };
}
