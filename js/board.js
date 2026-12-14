// ============================================================================
// THALAM // CONTROLLER LAVAGNA INFINITA (ZERO-LATENCY rAF INK ENGINE,
//           PALM REJECTION, LAZO, UNDO/REDO, SBLOCCO IMMAGINI & HSV PICKER)
// ============================================================================

import { PAPER_THEMES, DEFAULT_PALETTE, escapeHTML } from './db.js';
import {
    OneEuroFilter2D,
    DEFAULT_PEN_THINNING,
    DEFAULT_VELOCITY_INFLUENCE,
    buildStrokePolygon,
    fillPolygonOnContext,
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
const LONG_STROKE_THRESHOLD = 90;
const LONG_STROKE_TAIL_WINDOW = 28;
const IMAGE_LONG_PRESS_MS = 420;
const MIN_CARD_WIDTH = 180;
const MAX_CARD_WIDTH = 680;

const ICON_GRIP_SVG = `<svg class="thalam-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/></svg>`;
const ICON_CHECK_SVG = `<svg class="thalam-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;
const ICON_CLOSE_SVG = `<svg class="thalam-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
const ICON_RESIZE_SVG = `<svg class="thalam-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 9 9 15"/><path d="M21 15v6h-6"/><path d="M21 21 14 14"/></svg>`;
const ICON_BOLT_XS = `<svg style="width:12px;height:12px;flex-shrink:0;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>`;

// ----------------------------------------------------------------------------
// HELPER CONVERSIONE COLORE HSV <-> HEX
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
    onOpenWikiLink
}) {
    const infCtx = infCanvas.getContext('2d', { alpha: true });

    // Feature detection bassa latenza { desynchronized: true } sul canvas live
    let liveCtx = null;
    try {
        liveCtx = liveCanvas.getContext('2d', { alpha: true, desynchronized: true });
    } catch {
        liveCtx = null;
    }
    if (!liveCtx) {
        liveCtx = liveCanvas.getContext('2d', { alpha: true });
    }

    // Buffer offscreen per consolidamento incrementale tratti lunghi (> 90 punti)
    const bakedLiveCanvas = document.createElement('canvas');
    const bakedLiveCtx = bakedLiveCanvas.getContext('2d', { alpha: true });
    let liveBakedUpToIdx = 0;

    // Scheduler rAF decoupled per il layer live
    let liveRafId = null;
    let pendingPredictedPoints = null;

    let infW = 0;
    let infH = 0;
    let currentDpr = 1;

    // Filtro One Euro tarato per reattività immediata (minCutoff = 3.2, beta = 0.03)
    const filter2D = new OneEuroFilter2D(3.2, 0.03, 1.0);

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
        cards: [],
        images: [],
        imageEditMode: false,

        // Stato scrittura / interazione live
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

        // Riconoscitore doppio tap 2/3 dita per Undo/Redo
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

        // Stack Undo / Redo completo
        undoStack: [],
        redoStack: []
    };

    // Stato Color Picker HSV
    const hsv = { h: 199, s: 0.50, v: 0.99 };
    let hsvDragging = false;
    let hsvTarget = 'pen';

    // Stato drag immagini & schede testo
    let activeImageInteraction = null;
    let activeCardDrag = null;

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
                hideCardFormatToolbar();
                rebuildSpatialCardsDOM();
                break;
            }
            case 'ocr_replace': {
                const sorted = [...cmd.deletedEntries].sort((a, b) => a.index - b.index);
                for (const item of sorted) {
                    const insertAt = Math.max(0, Math.min(state.strokes.length, item.index));
                    state.strokes.splice(insertAt, 0, item.stroke);
                }
                state.cards = cloneCards(cmd.beforeCards);
                hideCardFormatToolbar();
                rebuildSpatialCardsDOM();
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
                hideCardFormatToolbar();
                rebuildSpatialCardsDOM();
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
                hideCardFormatToolbar();
                rebuildSpatialCardsDOM();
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
    // RENDERING LIVE INCREMENTALE DECOUPLED (rAF) & CANVAS STATICO
    // ------------------------------------------------------------------------
    function resetBakedLiveBuffer() {
        liveBakedUpToIdx = 0;
        if (infW > 0 && infH > 0) {
            bakedLiveCtx.clearRect(0, 0, infW, infH);
        }
    }

    function clearLiveCanvas() {
        if (liveRafId !== null) {
            cancelAnimationFrame(liveRafId);
            liveRafId = null;
        }
        pendingPredictedPoints = null;
        liveCtx.clearRect(0, 0, infW, infH);
    }

    function renderActiveStrokeIncremental(predictedPoints) {
        const stroke = state.activeStroke;
        if (!stroke || !stroke.points || stroke.points.length === 0) return;

        const pts = stroke.points;
        const canIncrementalBake = !stroke.isHighlighter && !stroke.isSnapped && pts.length > LONG_STROKE_THRESHOLD;

        if (!canIncrementalBake) {
            if (liveBakedUpToIdx > 0) resetBakedLiveBuffer();
            renderStrokeToContext(
                liveCtx,
                stroke,
                worldToScreen,
                state.cam.zoom,
                state.paperTheme,
                { predictedPoints, useCache: false }
            );
            return;
        }

        // Consolidamento incrementale per tratti lunghi (> 90 punti):
        // calcola e fissa i segmenti stabili sul buffer offscreen una sola volta
        const color = resolveInkColor(stroke.color, state.paperTheme, false);
        const targetBakeEnd = pts.length - LONG_STROKE_TAIL_WINDOW;

        if (targetBakeEnd - liveBakedUpToIdx >= 24) {
            const sliceStart = Math.max(0, liveBakedUpToIdx - 3);
            const sliceEnd = targetBakeEnd + 2;
            const chunkPts = pts.slice(sliceStart, sliceEnd);
            const chunkPoly = buildStrokePolygon(chunkPts, {
                size: stroke.size || 2.0,
                scale: state.cam.zoom,
                isHighlighter: false,
                thinning: DEFAULT_PEN_THINNING,
                velocityInfluence: DEFAULT_VELOCITY_INFLUENCE,
                taperStart: liveBakedUpToIdx === 0,
                taperEnd: false
            });
            fillPolygonOnContext(bakedLiveCtx, chunkPoly, worldToScreen, color, 1.0, false);
            liveBakedUpToIdx = targetBakeEnd;
        }

        // 1. Copia istantanea GPU O(1) dei segmenti consolidati
        if (liveBakedUpToIdx > 0) {
            liveCtx.save();
            liveCtx.setTransform(1, 0, 0, 1, 0, 0);
            liveCtx.drawImage(bakedLiveCanvas, 0, 0);
            liveCtx.setTransform(currentDpr, 0, 0, currentDpr, 0, 0);
            liveCtx.restore();
        }

        // 2. Ricalcolo poligonale SOLO sulla finestra attiva finale (+ punti predetti)
        const tailStart = Math.max(0, liveBakedUpToIdx - 3);
        const tailPts = predictedPoints && predictedPoints.length > 0
            ? pts.slice(tailStart).concat(predictedPoints)
            : pts.slice(tailStart);

        const tailPoly = buildStrokePolygon(tailPts, {
            size: stroke.size || 2.0,
            scale: state.cam.zoom,
            isHighlighter: false,
            thinning: DEFAULT_PEN_THINNING,
            velocityInfluence: DEFAULT_VELOCITY_INFLUENCE,
            taperStart: liveBakedUpToIdx === 0,
            taperEnd: true
        });
        fillPolygonOnContext(liveCtx, tailPoly, worldToScreen, color, 1.0, false);
    }

    function renderLiveOverlayNow(predictedPoints = null) {
        liveCtx.clearRect(0, 0, infW, infH);

        if (state.activeStroke) {
            renderActiveStrokeIncremental(predictedPoints);
        }

        // Anello gomma
        if (state.eraserCursorScreen && (state.tool === 'eraser' || state.tempEraserActive)) {
            const paperCfg = PAPER_THEMES[state.paperTheme] || PAPER_THEMES.obsidian;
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

        // Tracciato Lazo live
        if (state.lasso.drawing && state.lasso.path.length > 1) {
            const appState = getAppState();
            const [r1, g1, b1] = appState.palette.rgb1;
            const paperCfg = PAPER_THEMES[state.paperTheme] || PAPER_THEMES.obsidian;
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
            const paperCfg = PAPER_THEMES[state.paperTheme] || PAPER_THEMES.obsidian;
            const strokeCol = paperCfg.isLight ? '#0284c7' : '#7dd3fc';

            liveCtx.save();
            liveCtx.strokeStyle = strokeCol;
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
                liveCtx.strokeStyle = strokeCol;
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

    function scheduleLiveRender(predictedPoints = null) {
        pendingPredictedPoints = predictedPoints;
        if (liveRafId !== null) return;
        liveRafId = requestAnimationFrame(() => {
            liveRafId = null;
            const pred = pendingPredictedPoints;
            pendingPredictedPoints = null;
            renderLiveOverlayNow(pred);
        });
    }

    function renderInfiniteBoard() {
        if (infW <= 0 || infH <= 0) return;
        infCtx.clearRect(0, 0, infW, infH);

        const topLeft = screenToWorld(0, 0);
        const bottomRight = screenToWorld(infW, infH);
        const paperCfg = PAPER_THEMES[state.paperTheme] || PAPER_THEMES.obsidian;
        const appState = getAppState();

        // Griglia proporzionale continua (fino al 1000%)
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

        // Tratti salvati (culling spaziale AABB)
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

        updateSpatialImagesTransform();
        updateSpatialCardsTransform();

        if (state.lasso.selectedIndices.length > 0 || state.activeStroke) {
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
        currentDpr = Math.min(window.devicePixelRatio || 1, 2);

        const pixW = Math.floor(infW * currentDpr);
        const pixH = Math.floor(infH * currentDpr);

        infCanvas.width = pixW;
        infCanvas.height = pixH;
        infCtx.setTransform(currentDpr, 0, 0, currentDpr, 0, 0);

        liveCanvas.width = pixW;
        liveCanvas.height = pixH;
        liveCtx.setTransform(currentDpr, 0, 0, currentDpr, 0, 0);

        bakedLiveCanvas.width = pixW;
        bakedLiveCanvas.height = pixH;
        bakedLiveCtx.setTransform(currentDpr, 0, 0, currentDpr, 0, 0);
        liveBakedUpToIdx = 0;

        renderInfiniteBoard();
    }

    // ------------------------------------------------------------------------
    // GOMMA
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
            pushHistory({
                type: 'erase_strokes',
                entries: state.eraserSessionRemoved
            });
            state.eraserSessionRemoved = [];
            if (onScheduleSave) onScheduleSave();
        }
    }

    // ------------------------------------------------------------------------
    // SBLOCCO DIRETTO IMMAGINI BLOCCATE (DOPPIO TAP / PRESSIONE PROLUNGATA 420ms)
    // ------------------------------------------------------------------------
    function findImageAtWorldPoint(wx, wy) {
        for (let i = state.images.length - 1; i >= 0; i--) {
            const img = state.images[i];
            if (wx >= img.wx && wx <= img.wx + img.width && wy >= img.wy && wy <= img.wy + img.height) {
                return img;
            }
        }
        return null;
    }

    function canDirectUnlockImage(e) {
        if (state.imageEditMode || state.images.length === 0) return false;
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
    // STRUMENTO LAZO (SELEZIONE, SPOSTA, RIDIMENSIONA, RICOLORA, ELIMINA)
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
        const barW = lassoActionBar.offsetWidth || 240;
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

    // ------------------------------------------------------------------------
    // GESTI MULTI-DITO & POINTER EVENTS CANVAS (ATTACCO A LATENZA ZERO)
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
    // Sblocco immediato dello stream touch su Chrome Android (elimina touch-slop / buffering compositor)
    infCanvas.addEventListener('touchstart', (e) => { e.preventDefault(); }, { passive: false });
    infCanvas.addEventListener('touchmove', (e) => { e.preventDefault(); }, { passive: false });

    infCanvas.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;

        // Palm rejection prioritario: ignora tocchi del palmo se un pennino è attivo
        if (e.pointerType === 'touch' && state.activePenPointerId !== null) {
            return;
        }

        infCanvas.setPointerCapture(e.pointerId);
        const rect = infCanvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        state.pointers.set(e.pointerId, { x: sx, y: sy, type: e.pointerType });

        // Tracciamento gesti multi-dito touch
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

            // Se arriva un secondo dito entro 80ms dall'attacco: annulla silenziosamente il micro-tratto embrionale
            if (touchCount >= 2) {
                clearTimeout(state.snapTimer);
                cancelImageLongPress();
                if (state.activeStroke && state.activePenPointerId === null) {
                    const age = performance.now() - state.activeStrokeStartTime;
                    if (age <= 80 || state.activeStroke.points.length <= 4) {
                        state.activeStroke = null;
                        state.activeStrokePointerId = null;
                        resetBakedLiveBuffer();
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

        // Sblocco diretto immagine bloccata (pressione prolungata 420ms o doppio tap)
        if (canDirectUnlockImage(e) && state.pointers.size === 1) {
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

        // Modalità SOLO PENNA: un dito esegue solo pan (oltre a sblocco diretto immagini sopra)
        if (e.pointerType === 'touch' && state.inputMode === 'pen-only') {
            state.singleTouchPanId = e.pointerId;
            state.lastPanCenter = { x: sx, y: sy };
            return;
        }

        if (e.pointerType === 'pen') {
            state.activePenPointerId = e.pointerId;
            state.singleTouchPanId = null;
        }

        // Pan con click centrale mouse o strumento Pan
        if ((e.pointerType === 'mouse' && e.button === 1) || state.tool === 'pan') {
            state.lastPanCenter = { x: sx, y: sy };
            return;
        }

        // Gomma temporanea con tasto laterale / estremità gomma pennino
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

        // ATTACCO A LATENZA ZERO: disegna subito il punto iniziale su liveCanvas
        filter2D.reset();
        resetBakedLiveBuffer();
        const now = e.timeStamp || performance.now();
        const filteredScreen = filter2D.filter(sx, sy, now);
        const startWp = screenToWorld(filteredScreen.x, filteredScreen.y);
        const pressure = e.pointerType === 'pen' ? (e.pressure || 0.5) : 0.5;

        state.snappedCurrent = false;
        state.activeStrokePointerId = e.pointerId;
        state.activeStrokeStartTime = performance.now();
        state.activeStroke = {
            color: state.color,
            size: state.size,
            isHighlighter: state.tool === 'highlighter',
            isSnapped: false,
            points: [{ x: startWp.x, y: startWp.y, p: pressure, t: now }]
        };
        // Rendering sincrono immediato al primo pointerdown (0ms delay)
        renderLiveOverlayNow(null);
    });

    infCanvas.addEventListener('pointermove', (e) => {
        if (!state.pointers.has(e.pointerId)) {
            if ((state.tool === 'eraser' || isStylusEraserEvent(e)) && e.pointerType !== 'touch') {
                const rect = infCanvas.getBoundingClientRect();
                state.eraserCursorScreen = { x: e.clientX - rect.left, y: e.clientY - rect.top };
                scheduleLiveRender(null);
            }
            return;
        }

        const rect = infCanvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        state.pointers.set(e.pointerId, { x: sx, y: sy, type: e.pointerType });

        // Controllo movimento per long-press sblocco immagine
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
            scheduleLiveRender(null);
            return;
        }

        // Lazo
        if (state.tool === 'lasso') {
            const wp = screenToWorld(sx, sy);
            if (state.lasso.drawing) {
                const last = state.lasso.path[state.lasso.path.length - 1];
                if (!last || Math.hypot(wp.x - last.x, wp.y - last.y) > 4 / state.cam.zoom) {
                    state.lasso.path.push(wp);
                    scheduleLiveRender(null);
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

        // Scrittura attiva: massima sensibilità (0.1 / zoom) su tutti i coalescedEvents + rAF decoupled
        if (state.activeStroke && state.activeStrokePointerId === e.pointerId && !state.snappedCurrent) {
            const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
            const events = coalesced && coalesced.length > 0 ? coalesced : [e];
            const minDist = 0.1 / state.cam.zoom;

            for (const ev of events) {
                const esx = ev.clientX - rect.left;
                const esy = ev.clientY - rect.top;
                const ts = ev.timeStamp || performance.now();
                const smoothed = filter2D.filter(esx, esy, ts);
                const wp = screenToWorld(smoothed.x, smoothed.y);
                const pressure = ev.pointerType === 'pen' ? (ev.pressure || 0.5) : 0.5;

                const pts = state.activeStroke.points;
                const lastPt = pts[pts.length - 1];
                if (Math.hypot(wp.x - lastPt.x, wp.y - lastPt.y) > minDist) {
                    pts.push({ x: wp.x, y: wp.y, p: pressure, t: ts });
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
                        resetBakedLiveBuffer();
                        if (onToast) onToast(snapped.label);
                        renderLiveOverlayNow(null);
                    }
                }, state.snapDelayMs);
            }

            let predictedPts = null;
            if (typeof e.getPredictedEvents === 'function') {
                const pred = e.getPredictedEvents();
                if (pred && pred.length > 0) {
                    predictedPts = [];
                    for (let i = 0; i < Math.min(3, pred.length); i++) {
                        const pe = pred[i];
                        const pwp = screenToWorld(pe.clientX - rect.left, pe.clientY - rect.top);
                        predictedPts.push({
                            x: pwp.x,
                            y: pwp.y,
                            p: pe.pointerType === 'pen' ? (pe.pressure || 0.5) : 0.5,
                            t: pe.timeStamp || performance.now()
                        });
                    }
                }
            }

            // Singolo scheduling rAF per evitare ridisegni multipli nello stesso frame
            scheduleLiveRender(predictedPts);
        }
    });

    function commitActiveStroke() {
        if (!state.activeStroke) return;
        const finished = state.activeStroke;
        state.activeStroke = null;
        state.activeStrokePointerId = null;
        resetBakedLiveBuffer();
        clearLiveCanvas();

        finalizeStrokeBounds(finished);
        state.strokes.push(finished);
        pushHistory({ type: 'add_stroke', stroke: finished });

        renderStrokeToContext(infCtx, finished, worldToScreen, state.cam.zoom, state.paperTheme);

        if (onScheduleSave) onScheduleSave();
        if (onStrokeCommitPulse) onStrokeCommitPulse();
    }

    function handlePointerEnd(e) {
        const wasTouch = e.pointerType === 'touch';
        const rect = infCanvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        // Controllo doppio tap diretto su immagine bloccata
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

        if (state.activeStroke && state.activeStrokePointerId === e.pointerId) {
            // Cattura l'estremità finale reale sull'evento pointerup (critico per tratti veloci/brevi)
            if (e.type === 'pointerup' && !state.snappedCurrent) {
                const pts = state.activeStroke.points;
                const upWp = screenToWorld(sx, sy);
                const lastPt = pts[pts.length - 1];
                if (!lastPt || Math.hypot(upWp.x - lastPt.x, upWp.y - lastPt.y) >= 0.15 / state.cam.zoom) {
                    pts.push({
                        x: upWp.x,
                        y: upWp.y,
                        p: e.pointerType === 'pen' ? (e.pressure || (lastPt ? lastPt.p : 0.5)) : 0.5,
                        t: e.timeStamp || performance.now()
                    });
                }
            }
            commitActiveStroke();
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
    // IMMAGINI SPAZIALI (SPOSTA, RIDIMENSIONA, SCRIVI SOPRA, SBLOCCO INTUITIVO)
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
            el.className = `spatial-image-item ${state.imageEditMode ? 'is-editable' : ''}`;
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

    // ------------------------------------------------------------------------
    // SCHEDE TESTO SPAZIALI EVOLUTE (PLUS JAKARTA SANS, AUTO-EXPAND,
    // RIDIMENSIONAMENTO LARGHEZZA, TOOLBAR FORMATTAZIONE & WIKILINKS)
    // ------------------------------------------------------------------------
    let focusedCardId = null;
    let activeCardResize = null;
    let ocrPendingContext = null;
    let ocrSelectedFontSize = 16;
    let ocrBusy = false;

    function autoSizeTextarea(ta) {
        if (!ta) return;
        ta.style.height = 'auto';
        ta.style.height = `${Math.max(28, ta.scrollHeight)}px`;
    }

    function applyCardVisualStyle(card, el, ta) {
        const fontSize = card.fontSize || 16;
        const textColor = card.textColor || 'ink-auto';
        const resolved = resolveInkColor(textColor, state.paperTheme, false);
        if (el) el.style.width = `${card.width || 260}px`;
        if (ta) {
            ta.style.fontSize = `${fontSize}px`;
            ta.style.fontWeight = fontSize >= 20 ? '600' : '400';
            ta.style.color = resolved;
            autoSizeTextarea(ta);
        }
    }

    function renderCardWikiLinks(card, linksEl) {
        if (!linksEl) return;
        const regex = /\[\[([^\]]+)\]\]/g;
        const titles = [];
        const seen = new Set();
        let match;
        while ((match = regex.exec(card.text || '')) !== null) {
            const clean = match[1].trim();
            const key = clean.toLowerCase();
            if (clean && !seen.has(key)) {
                seen.add(key);
                titles.push(clean);
            }
        }
        if (titles.length === 0) {
            linksEl.classList.add('hidden');
            linksEl.innerHTML = '';
            return;
        }
        linksEl.classList.remove('hidden');
        linksEl.innerHTML = titles.map((t) => `
            <button type="button" data-card-wikilink="${escapeHTML(t)}" class="card-wikilink-badge">
                ${ICON_BOLT_XS}
                <span class="truncate" style="max-width:160px;">${escapeHTML(t)}</span>
            </button>
        `).join('');
    }

    function syncCardFormatToolbarUI(card) {
        if (!cardFormatToolbar || !card) return;
        const curSize = card.fontSize || 16;
        const curColor = (card.textColor || 'ink-auto').toLowerCase();
        cardFormatToolbar.querySelectorAll('[data-card-size]').forEach((btn) => {
            btn.classList.toggle('is-active', parseInt(btn.dataset.cardSize, 10) === curSize);
        });
        cardFormatToolbar.querySelectorAll('[data-card-color]').forEach((btn) => {
            btn.classList.toggle('is-active', btn.dataset.cardColor.toLowerCase() === curColor);
        });
    }

    function positionCardFormatToolbar() {
        if (!cardFormatToolbar || !focusedCardId) return;
        const card = state.cards.find((c) => c.id === focusedCardId);
        const el = spatialCardsLayer.querySelector(`[data-card-id="${focusedCardId}"]`);
        if (!card || !el) {
            hideCardFormatToolbar();
            return;
        }
        cardFormatToolbar.classList.remove('hidden');
        syncCardFormatToolbarUI(card);

        const wsRect = workspaceEl.getBoundingClientRect();
        const cardRect = el.getBoundingClientRect();
        const barW = cardFormatToolbar.offsetWidth || 320;
        const barH = cardFormatToolbar.offsetHeight || 42;

        let left = (cardRect.left - wsRect.left) + (cardRect.width * 0.5) - (barW * 0.5);
        left = Math.max(12, Math.min(infW - barW - 12, left));
        let top = (cardRect.top - wsRect.top) - barH - 10;
        if (top < 64) top = (cardRect.bottom - wsRect.top) + 10;
        if (top + barH > infH - 14) top = Math.max(64, infH - barH - 14);

        cardFormatToolbar.style.left = `${left}px`;
        cardFormatToolbar.style.top = `${top}px`;
    }

    function hideCardFormatToolbar() {
        focusedCardId = null;
        if (cardFormatToolbar) cardFormatToolbar.classList.add('hidden');
        spatialCardsLayer.querySelectorAll('.spatial-card.is-focused').forEach((n) => n.classList.remove('is-focused'));
    }

    function applyQuickInsertToFocusedCard(kind) {
        if (!focusedCardId) return;
        const card = state.cards.find((c) => c.id === focusedCardId);
        const el = spatialCardsLayer.querySelector(`[data-card-id="${focusedCardId}"]`);
        const ta = el ? el.querySelector('textarea') : null;
        if (!card || !ta) return;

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
        autoSizeTextarea(ta);
        renderCardWikiLinks(card, el.querySelector('.card-wikilinks-bar'));
        ta.focus();
        positionCardFormatToolbar();
        if (onScheduleSave) onScheduleSave();
    }

    function updateSpatialCardsTransform() {
        for (const card of state.cards) {
            const el = spatialCardsLayer.querySelector(`[data-card-id="${card.id}"]`);
            if (!el) continue;
            const sp = worldToScreen(card.wx, card.wy);
            el.style.left = `${sp.x}px`;
            el.style.top = `${sp.y}px`;
            el.style.transform = `scale(${state.cam.zoom})`;
        }
        if (focusedCardId) positionCardFormatToolbar();
    }

    function refreshAllCardsThemeStyle() {
        for (const card of state.cards) {
            const el = spatialCardsLayer.querySelector(`[data-card-id="${card.id}"]`);
            if (!el) continue;
            applyCardVisualStyle(card, el, el.querySelector('textarea'));
        }
    }

    function rebuildSpatialCardsDOM() {
        spatialCardsLayer.innerHTML = '';
        for (const card of state.cards) {
            const el = document.createElement('div');
            el.className = `spatial-card ${card.id === focusedCardId ? 'is-focused' : ''}`;
            el.style.width = `${card.width || 260}px`;
            el.dataset.cardId = card.id;

            el.innerHTML = `
                <div class="card-drag-bar flex items-center justify-between pb-1">
                    <span class="card-handle-label text-10 font-mono-code uppercase tracking-wider flex items-center gap-1">${ICON_GRIP_SVG}<span>Nota</span></span>
                    <button type="button" title="Elimina nota" class="btn-del-card text-rose-300 bg-rose-tint-15 hover-del px-1-5 py-0-5 rounded flex items-center cursor-pointer">${ICON_CLOSE_SVG}</button>
                </div>
                <textarea rows="1" placeholder="Scrivi testo o [[Nome Lavagna]]..."
                    class="spatial-card-textarea bg-transparent focus-none w-full">${escapeHTML(card.text || '')}</textarea>
                <div class="card-wikilinks-bar hidden"></div>
                <div class="card-resize-right" title="Trascina per ridimensionare la larghezza"></div>
                <div class="card-resize-corner" title="Trascina per ridimensionare la larghezza"></div>
            `;

            const handle = el.querySelector('.card-drag-bar');
            const delBtn = el.querySelector('.btn-del-card');
            const ta = el.querySelector('textarea');
            const linksEl = el.querySelector('.card-wikilinks-bar');
            const resizeRight = el.querySelector('.card-resize-right');
            const resizeCorner = el.querySelector('.card-resize-corner');

            delBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            delBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                if (focusedCardId === card.id) hideCardFormatToolbar();
                const before = cloneCards(state.cards);
                state.cards = state.cards.filter((c) => c.id !== card.id);
                pushHistory({ type: 'cards_change', before, after: cloneCards(state.cards) });
                rebuildSpatialCardsDOM();
                if (onScheduleSave) onScheduleSave();
            });

            handle.addEventListener('pointerdown', (ev) => {
                if (ev.target.closest('.btn-del-card')) return;
                ev.stopPropagation();
                activeCardDrag = {
                    card,
                    startX: ev.clientX,
                    startY: ev.clientY,
                    startWx: card.wx,
                    startWy: card.wy,
                    beforeCards: cloneCards(state.cards)
                };
            });

            const startWidthResize = (ev) => {
                ev.stopPropagation();
                ev.preventDefault();
                activeCardResize = {
                    card,
                    el,
                    ta,
                    startX: ev.clientX,
                    startW: card.width || 260,
                    beforeCards: cloneCards(state.cards)
                };
            };
            resizeRight.addEventListener('pointerdown', startWidthResize);
            resizeCorner.addEventListener('pointerdown', startWidthResize);

            ta.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            ta.addEventListener('focus', () => {
                spatialCardsLayer.querySelectorAll('.spatial-card.is-focused').forEach((n) => n.classList.remove('is-focused'));
                el.classList.add('is-focused');
                focusedCardId = card.id;
                positionCardFormatToolbar();
            });
            ta.addEventListener('input', () => {
                card.text = ta.value;
                autoSizeTextarea(ta);
                renderCardWikiLinks(card, linksEl);
                if (focusedCardId === card.id) positionCardFormatToolbar();
                if (onScheduleSave) onScheduleSave();
            });

            linksEl.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            linksEl.addEventListener('click', (ev) => {
                const badge = ev.target.closest('[data-card-wikilink]');
                if (badge && onOpenWikiLink) {
                    ev.stopPropagation();
                    onOpenWikiLink(badge.dataset.cardWikilink);
                }
            });

            spatialCardsLayer.appendChild(el);
            applyCardVisualStyle(card, el, ta);
            renderCardWikiLinks(card, linksEl);
        }
        updateSpatialCardsTransform();
    }

    function addTextCard(customOpts = {}) {
        const before = cloneCards(state.cards);
        const newCard = {
            id: 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 4),
            wx: customOpts.wx !== undefined ? customOpts.wx : state.cam.x - 130,
            wy: customOpts.wy !== undefined ? customOpts.wy : state.cam.y - 45,
            width: Math.max(MIN_CARD_WIDTH, Math.min(MAX_CARD_WIDTH, customOpts.width || 260)),
            fontSize: customOpts.fontSize || 16,
            textColor: customOpts.textColor || 'ink-auto',
            text: customOpts.text || ''
        };
        state.cards.push(newCard);
        if (customOpts.recordHistory !== false) {
            pushHistory({ type: 'cards_change', before, after: cloneCards(state.cards) });
        }
        rebuildSpatialCardsDOM();
        if (onScheduleSave) onScheduleSave();

        if (customOpts.focusNew !== false) {
            const newTa = spatialCardsLayer.querySelector(`[data-card-id="${newCard.id}"] textarea`);
            if (newTa) {
                requestAnimationFrame(() => {
                    newTa.focus();
                    autoSizeTextarea(newTa);
                });
            }
        }
        return newCard;
    }

    function initCardFormatToolbarEvents() {
        if (!cardFormatToolbar) return;
        // Impedisce alla toolbar di rubare il focus (e chiudere la tastiera virtuale tablet)
        cardFormatToolbar.addEventListener('pointerdown', (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
        });

        cardFormatToolbar.querySelectorAll('[data-card-size]').forEach((btn) => {
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                if (!focusedCardId) return;
                const card = state.cards.find((c) => c.id === focusedCardId);
                const el = spatialCardsLayer.querySelector(`[data-card-id="${focusedCardId}"]`);
                if (!card || !el) return;
                const nextSize = parseInt(btn.dataset.cardSize, 10) || 16;
                if ((card.fontSize || 16) === nextSize) return;
                const before = cloneCards(state.cards);
                card.fontSize = nextSize;
                pushHistory({ type: 'cards_change', before, after: cloneCards(state.cards) });
                applyCardVisualStyle(card, el, el.querySelector('textarea'));
                positionCardFormatToolbar();
                if (onScheduleSave) onScheduleSave();
            });
        });

        cardFormatToolbar.querySelectorAll('[data-card-color]').forEach((btn) => {
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                if (!focusedCardId) return;
                const card = state.cards.find((c) => c.id === focusedCardId);
                const el = spatialCardsLayer.querySelector(`[data-card-id="${focusedCardId}"]`);
                if (!card || !el) return;
                const nextColor = btn.dataset.cardColor || 'ink-auto';
                const before = cloneCards(state.cards);
                card.textColor = nextColor;
                pushHistory({ type: 'cards_change', before, after: cloneCards(state.cards) });
                applyCardVisualStyle(card, el, el.querySelector('textarea'));
                syncCardFormatToolbarUI(card);
                if (onScheduleSave) onScheduleSave();
            });
        });

        cardFormatToolbar.querySelectorAll('[data-card-insert]').forEach((btn) => {
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                applyQuickInsertToFocusedCard(btn.dataset.cardInsert);
            });
        });

        // Nascondi toolbar quando si tocca fuori dalla scheda e dalla toolbar stessa
        document.addEventListener('pointerdown', (ev) => {
            if (!focusedCardId) return;
            if (cardFormatToolbar.contains(ev.target)) return;
            const activeEl = spatialCardsLayer.querySelector(`[data-card-id="${focusedCardId}"]`);
            if (activeEl && activeEl.contains(ev.target)) return;
            hideCardFormatToolbar();
        });
    }

    // ------------------------------------------------------------------------
    // CONVERSIONE SCRITTURA A MANO -> TESTO (OCR LOCALE DA SELEZIONE LAZO)
    // ------------------------------------------------------------------------
    function closeOcrPreviewModal() {
        ocrPendingContext = null;
        if (ocrPreviewModal) ocrPreviewModal.classList.add('hidden');
    }

    function openOcrPreviewModal(recognizedText, confidence, context) {
        if (!ocrPreviewModal) return;
        ocrPendingContext = context;
        ocrSelectedFontSize = 16;

        const ta = document.getElementById('ocr-preview-textarea');
        const confEl = document.getElementById('ocr-confidence-badge');
        if (ta) {
            ta.value = recognizedText || '';
            ta.style.fontSize = `${ocrSelectedFontSize}px`;
        }
        if (confEl) {
            confEl.textContent = recognizedText
                ? `AFFIDABILITÀ ${Math.max(1, confidence)}%`
                : 'NESSUN TESTO RILEVATO';
        }
        ocrPreviewModal.querySelectorAll('.ocr-size-btn').forEach((b) => {
            b.classList.toggle('is-active', parseInt(b.dataset.ocrSize, 10) === ocrSelectedFontSize);
        });
        ocrPreviewModal.classList.remove('hidden');
        if (ta) {
            setTimeout(() => {
                ta.focus();
                ta.setSelectionRange(ta.value.length, ta.value.length);
            }, 30);
        }
    }

    async function startLassoOcrConversion() {
        if (ocrBusy || state.lasso.selectedIndices.length === 0 || !state.lasso.bbox) return;
        ocrBusy = true;

        const ocrBtn = lassoActionBar ? lassoActionBar.querySelector('[data-lasso-action="ocr"]') : null;
        if (ocrBtn) {
            ocrBtn.disabled = true;
            ocrBtn.classList.add('is-active');
        }

        const selectedIndices = [...state.lasso.selectedIndices];
        const selectedStrokes = selectedIndices.map((i) => state.strokes[i]).filter(Boolean);
        const bboxCopy = { ...state.lasso.bbox };

        if (onToast) onToast('Lettura scrittura...');

        try {
            const { text, confidence } = await recognizeHandwriting(selectedStrokes, (m) => {
                if (m.status === 'loading tesseract core' || m.status === 'loading language traineddata') {
                    if (onToast) onToast('Inizializzazione motore OCR locale...');
                }
            });

            openOcrPreviewModal(text, confidence, {
                selectedIndices,
                bbox: bboxCopy
            });
        } catch (err) {
            console.error(err);
            if (onToast) onToast('Motore OCR non disponibile offline al primo avvio');
        } finally {
            ocrBusy = false;
            if (ocrBtn) {
                ocrBtn.disabled = false;
                ocrBtn.classList.remove('is-active');
            }
        }
    }

    function initOcrModalEvents() {
        if (!ocrPreviewModal) return;
        const ta = document.getElementById('ocr-preview-textarea');
        const closeBtn = document.getElementById('btn-close-ocr-modal');
        const replaceBtn = document.getElementById('btn-ocr-replace');
        const keepBtn = document.getElementById('btn-ocr-keep');
        const copyBtn = document.getElementById('btn-ocr-copy');

        if (closeBtn) closeBtn.addEventListener('click', closeOcrPreviewModal);
        ocrPreviewModal.addEventListener('click', (ev) => {
            if (ev.target === ocrPreviewModal) closeOcrPreviewModal();
        });

        ocrPreviewModal.querySelectorAll('.ocr-size-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                ocrSelectedFontSize = parseInt(btn.dataset.ocrSize, 10) || 16;
                ocrPreviewModal.querySelectorAll('.ocr-size-btn').forEach((b) => {
                    b.classList.toggle('is-active', b === btn);
                });
                if (ta) ta.style.fontSize = `${ocrSelectedFontSize}px`;
            });
        });

        // 1. Sostituisci tratti (singolo passo atomico Undo/Redo)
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

                const cardW = Math.max(220, Math.min(540, Math.round((bbox.maxX - bbox.minX) + 44)));
                addTextCard({
                    wx: bbox.minX,
                    wy: bbox.minY,
                    width: cardW,
                    fontSize: ocrSelectedFontSize,
                    textColor: 'ink-auto',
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
                if (onToast) onToast('Tratti convertiti in scheda testo');
            });
        }

        // 2. Mantieni entrambi (crea la scheda testo subito sotto i tratti)
        if (keepBtn) {
            keepBtn.addEventListener('click', () => {
                if (!ocrPendingContext) return;
                const finalText = (ta ? ta.value : '').trim();
                if (!finalText) {
                    if (onToast) onToast('Inserisci o correggi il testo prima di confermare');
                    return;
                }
                const { bbox } = ocrPendingContext;
                const cardW = Math.max(220, Math.min(540, Math.round((bbox.maxX - bbox.minX) + 44)));
                addTextCard({
                    wx: bbox.minX,
                    wy: bbox.maxY + 14 / state.cam.zoom,
                    width: cardW,
                    fontSize: ocrSelectedFontSize,
                    textColor: 'ink-auto',
                    text: finalText,
                    recordHistory: true,
                    focusNew: false
                });
                closeOcrPreviewModal();
                clearLassoSelection(true);
                if (onToast) onToast('Scheda testo aggiunta sotto i tratti');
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
        if (activeCardDrag) {
            const { card, startX, startY, startWx, startWy } = activeCardDrag;
            card.wx = startWx + (ev.clientX - startX) / state.cam.zoom;
            card.wy = startWy + (ev.clientY - startY) / state.cam.zoom;
            updateSpatialCardsTransform();
        }
        if (activeCardResize) {
            const { card, el, ta, startX, startW } = activeCardResize;
            const nextW = Math.round(Math.max(MIN_CARD_WIDTH, Math.min(MAX_CARD_WIDTH, startW + (ev.clientX - startX) / state.cam.zoom)));
            card.width = nextW;
            el.style.width = `${nextW}px`;
            autoSizeTextarea(ta);
            if (focusedCardId === card.id) positionCardFormatToolbar();
        }
    });

    function endDomInteractions() {
        if (activeImageInteraction) {
            pushHistory({
                type: 'images_change',
                before: activeImageInteraction.beforeImages,
                after: cloneImagesShallow(state.images)
            });
            activeImageInteraction = null;
            if (onScheduleSave) onScheduleSave();
        }
        if (activeCardDrag) {
            pushHistory({
                type: 'cards_change',
                before: activeCardDrag.beforeCards,
                after: cloneCards(state.cards)
            });
            activeCardDrag = null;
            if (onScheduleSave) onScheduleSave();
        }
        if (activeCardResize) {
            pushHistory({
                type: 'cards_change',
                before: activeCardResize.beforeCards,
                after: cloneCards(state.cards)
            });
            activeCardResize = null;
            if (onScheduleSave) onScheduleSave();
        }
    }

    window.addEventListener('pointerup', endDomInteractions);
    window.addEventListener('pointercancel', endDomInteractions);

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
        refreshAllCardsThemeStyle();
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
        hideCardFormatToolbar();
        closeOcrPreviewModal();
        clearHistory();
        cancelImageLongPress();
        state.activeStroke = null;
        state.activeStrokePointerId = null;
        state.imageEditMode = false;
        resetBakedLiveBuffer();

        state.cam = mem.viewport ? { ...mem.viewport } : { x: 0, y: 0, zoom: 1.0 };
        state.strokes = JSON.parse(JSON.stringify(mem.strokes || []));
        state.cards = JSON.parse(JSON.stringify(mem.cards || []));
        state.images = JSON.parse(JSON.stringify(mem.images || []));

        resize();
        rebuildSpatialImagesDOM();
        rebuildSpatialCardsDOM();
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

    initColorPickerEvents();
    initCardFormatToolbarEvents();
    initOcrModalEvents();
    if (workspaceEl) workspaceEl.dataset.paperTheme = state.paperTheme;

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
        setPickerTarget,
        undo,
        redo,
        centerView,
        addTextCard,
        insertImage,
        toggleImageEditMode,
        clearLassoSelection,
        hideCardFormatToolbar,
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
