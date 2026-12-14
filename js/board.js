// ============================================================================
// THALAM // CONTROLLER LAVAGNA INFINITA (DUAL-CANVAS, PALM REJECTION, LAZO,
//           UNDO/REDO, SCHEDE TESTO, IMMAGINI & COLOR PICKER HSV)
// ============================================================================

import { PAPER_THEMES, DEFAULT_PALETTE, escapeHTML } from './db.js';
import {
    OneEuroFilter2D,
    renderStrokeToContext,
    resolveInkColor,
    recognizeAndSnapShape,
    finalizeStrokeBounds,
    invalidateStrokeCache,
    pointInPolygon,
    strokeIntersectsCircle
} from './ink-engine.js';

const MAX_BOARD_ZOOM = 10.0; // 1000%
const MIN_BOARD_ZOOM = 0.25; // 25%
const MAX_HISTORY = 60;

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
    zoomHudEl,
    getAppState,
    onScheduleSave,
    onStrokeCommitPulse,
    onToast,
    onHistoryChange,
    onImageEditStateChange,
    onToolChange,
    onColorChange,
    onPaletteChange
}) {
    const infCtx = infCanvas.getContext('2d', { alpha: true });

    // Feature detection per bassa latenza { desynchronized: true } sul canvas live
    let liveCtx = null;
    try {
        liveCtx = liveCanvas.getContext('2d', { alpha: true, desynchronized: true });
    } catch {
        liveCtx = null;
    }
    if (!liveCtx) {
        liveCtx = liveCanvas.getContext('2d', { alpha: true });
    }

    let infW = 0;
    let infH = 0;

    const filter2D = new OneEuroFilter2D(1.6, 0.008, 1.0);

    const state = {
        cam: { x: 0, y: 0, zoom: 1.0 },
        tool: 'pen', // 'pen' | 'highlighter' | 'eraser' | 'lasso' | 'pan'
        color: 'ink-auto',
        size: 2.4,
        paperTheme: 'obsidian',
        inputMode: 'pen-touch', // 'pen-only' | 'pen-touch'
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

        // Pointer tracking (touch/mouse/pen)
        pointers: new Map(), // pointerId -> { x, y, type }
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

        // Strumento Lazo
        lasso: {
            drawing: false,
            path: [],
            selectedIndices: [],
            bbox: null,
            dragMode: null, // 'move' | 'resize-nw' | 'resize-ne' | 'resize-sw' | 'resize-se'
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
    let hsvTarget = 'pen'; // 'pen' | 'lasso'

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
        if (state.undoStack.length > MAX_HISTORY) {
            state.undoStack.shift();
        }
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
    // RENDERING CANVAS STATICO & CANVAS LIVE
    // ------------------------------------------------------------------------
    function clearLiveCanvas() {
        liveCtx.clearRect(0, 0, infW, infH);
    }

    function renderLiveOverlay(predictedPoints = null) {
        clearLiveCanvas();

        if (state.activeStroke) {
            renderStrokeToContext(
                liveCtx,
                state.activeStroke,
                worldToScreen,
                state.cam.zoom,
                state.paperTheme,
                { predictedPoints, useCache: false }
            );
        }

        // Anello gomma quando si cancella con gomma o tasto pennino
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

            // 4 maniglie d'angolo per ridimensionamento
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
            renderLiveOverlay();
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

        infCanvas.width = Math.floor(infW * dpr);
        infCanvas.height = Math.floor(infH * dpr);
        infCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

        liveCanvas.width = Math.floor(infW * dpr);
        liveCanvas.height = Math.floor(infH * dpr);
        liveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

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
        if (removedAny) {
            renderInfiniteBoard();
        }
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
        if (top < 64) top = br.y + 12;
        if (top + barH > infH - 16) top = Math.max(64, infH - barH - 16);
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
            if (onToast) onToast('Nessun tratto nel lazo');
            return;
        }

        computeLassoBbox();
        renderInfiniteBoard();
        renderLiveOverlay();
        if (onToast) onToast(`✦ ${selected.length} ${selected.length === 1 ? 'tratto selezionato' : 'tratti selezionati'}`);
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
            if (onToast) onToast(`✦ Duplicati ${added.length} tratti`);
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
            if (onToast) onToast('🗑 Selezione eliminata');
        }
    }

    // ------------------------------------------------------------------------
    // GESTI MULTI-DITO (2 DITA = UNDO, 3 DITA = REDO) & POINTER EVENTS CANVAS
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

    infCanvas.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;

        // Palm rejection: se c'è già un pennino attivo, ignora qualsiasi tocco del palmo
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

            // Pinch-zoom & pan a 2+ dita: annulla eventuale micro-tratto appena iniziato da 1 dito
            if (touchCount >= 2) {
                clearTimeout(state.snapTimer);
                if (state.activeStroke && state.activePenPointerId === null) {
                    const age = performance.now() - state.activeStrokeStartTime;
                    if (age < 120 || state.activeStroke.points.length <= 6) {
                        state.activeStroke = null;
                        state.activeStrokePointerId = null;
                    } else {
                        commitActiveStroke();
                    }
                }
                state.singleTouchPanId = null;
                state.lasso.drawing = false;
                renderLiveOverlay();

                const tPts = getTouchPointersArray();
                state.lastPinchDist = Math.hypot(tPts[0].x - tPts[1].x, tPts[0].y - tPts[1].y);
                state.lastPanCenter = { x: (tPts[0].x + tPts[1].x) * 0.5, y: (tPts[0].y + tPts[1].y) * 0.5 };
                return;
            }

            // Modalità SOLO PENNA: un singolo dito esegue SOLO pan della lavagna (mai scrive/cancella)
            if (state.inputMode === 'pen-only') {
                state.singleTouchPanId = e.pointerId;
                state.lastPanCenter = { x: sx, y: sy };
                return;
            }
        }

        // Priorità assoluta pennino: annulla eventuali pan touch residui
        if (e.pointerType === 'pen') {
            state.activePenPointerId = e.pointerId;
            state.singleTouchPanId = null;
        }

        // Click centrale mouse o strumento Pan
        if ((e.pointerType === 'mouse' && e.button === 1) || state.tool === 'pan') {
            state.lastPanCenter = { x: sx, y: sy };
            return;
        }

        // Gomma temporanea tramite estremità gomma o tasto laterale pennino
        const stylusEraser = isStylusEraserEvent(e);
        if (stylusEraser) {
            state.tempEraserActive = true;
            state.eraserSessionRemoved = [];
            state.eraserCursorScreen = { x: sx, y: sy };
            eraseAtWorldPoint(screenToWorld(sx, sy));
            renderLiveOverlay();
            return;
        }

        const wp = screenToWorld(sx, sy);

        // Strumento Gomma
        if (state.tool === 'eraser') {
            state.eraserSessionRemoved = [];
            state.eraserCursorScreen = { x: sx, y: sy };
            eraseAtWorldPoint(wp);
            renderLiveOverlay();
            return;
        }

        // Strumento Lazo
        if (state.tool === 'lasso') {
            const hit = hitTestLassoHandle(sx, sy);
            if (hit) {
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
            renderLiveOverlay();
            return;
        }

        // Scrittura Penna / Evidenziatore con One Euro Filter
        filter2D.reset();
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
        renderLiveOverlay();
    });

    infCanvas.addEventListener('pointermove', (e) => {
        if (!state.pointers.has(e.pointerId)) {
            // Mostra anello gomma in hover pennino/mouse
            if ((state.tool === 'eraser' || isStylusEraserEvent(e)) && e.pointerType !== 'touch') {
                const rect = infCanvas.getBoundingClientRect();
                state.eraserCursorScreen = { x: e.clientX - rect.left, y: e.clientY - rect.top };
                renderLiveOverlay();
            }
            return;
        }

        const rect = infCanvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        state.pointers.set(e.pointerId, { x: sx, y: sy, type: e.pointerType });

        // Aggiorna soglia movimento per riconoscimento tap 2/3 dita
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

        // Pan con 1 dito (in modalità Solo Penna) o strumento Pan o tasto centrale mouse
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

        // Ignora tocchi se è in corso un tratto pennino
        if (e.pointerType === 'touch' && state.activePenPointerId !== null) return;

        // Gomma (strumento o tasto laterale/gomma pennino)
        if (state.tool === 'eraser' || state.tempEraserActive) {
            const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
            for (const ev of events) {
                const esx = ev.clientX - rect.left;
                const esy = ev.clientY - rect.top;
                state.eraserCursorScreen = { x: esx, y: esy };
                eraseAtWorldPoint(screenToWorld(esx, esy));
            }
            renderLiveOverlay();
            return;
        }

        // Lazo: disegno o manipolazione (sposta / ridimensiona)
        if (state.tool === 'lasso') {
            const wp = screenToWorld(sx, sy);
            if (state.lasso.drawing) {
                const last = state.lasso.path[state.lasso.path.length - 1];
                if (!last || Math.hypot(wp.x - last.x, wp.y - last.y) > 4 / state.cam.zoom) {
                    state.lasso.path.push(wp);
                    renderLiveOverlay();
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

        // Scrittura attiva: getCoalescedEvents + One Euro Filter + getPredictedEvents
        if (state.activeStroke && state.activeStrokePointerId === e.pointerId && !state.snappedCurrent) {
            const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
            const events = coalesced && coalesced.length > 0 ? coalesced : [e];

            for (const ev of events) {
                const esx = ev.clientX - rect.left;
                const esy = ev.clientY - rect.top;
                const ts = ev.timeStamp || performance.now();
                const smoothed = filter2D.filter(esx, esy, ts);
                const wp = screenToWorld(smoothed.x, smoothed.y);
                const pressure = ev.pointerType === 'pen' ? (ev.pressure || 0.5) : 0.5;

                const pts = state.activeStroke.points;
                const lastPt = pts[pts.length - 1];
                if (Math.hypot(wp.x - lastPt.x, wp.y - lastPt.y) > 0.55 / state.cam.zoom) {
                    pts.push({ x: wp.x, y: wp.y, p: pressure, t: ts });
                }

                // Timer Hold-to-Snap forme
                clearTimeout(state.snapTimer);
                state.snapTimer = setTimeout(() => {
                    if (!state.activeStroke || state.snappedCurrent) return;
                    const snapped = recognizeAndSnapShape(state.activeStroke.points, state.cam.zoom);
                    if (snapped) {
                        state.activeStroke.points = snapped.points;
                        state.activeStroke.isSnapped = true;
                        state.snappedCurrent = true;
                        if (onToast) onToast(`✨ ${snapped.label}`);
                        renderLiveOverlay(null);
                    }
                }, state.snapDelayMs);
            }

            // Punti predetti (solo preview effimera su liveCanvas, mai salvati)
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

            renderLiveOverlay(predictedPts);
        }
    });

    function commitActiveStroke() {
        if (!state.activeStroke) return;
        const finished = state.activeStroke;
        state.activeStroke = null;
        state.activeStrokePointerId = null;

        finalizeStrokeBounds(finished);
        state.strokes.push(finished);
        pushHistory({ type: 'add_stroke', stroke: finished });

        clearLiveCanvas();
        renderStrokeToContext(infCtx, finished, worldToScreen, state.cam.zoom, state.paperTheme);

        if (onScheduleSave) onScheduleSave();
        if (onStrokeCommitPulse) onStrokeCommitPulse();
    }

    function handlePointerEnd(e) {
        const wasTouch = e.pointerType === 'touch';
        state.pointers.delete(e.pointerId);

        if (state.activePenPointerId === e.pointerId) {
            state.activePenPointerId = null;
        }
        if (state.singleTouchPanId === e.pointerId) {
            state.singleTouchPanId = null;
            state.lastPanCenter = null;
        }

        // Gestione riconoscimento doppio tap 2/3 dita quando si solleva l'ultimo dito
        if (wasTouch && countActiveTouchPointers() === 0) {
            const g = state.touchGesture;
            const now = performance.now();
            const duration = now - g.startTime;
            if (!g.moved && duration < 270 && (g.maxFingers === 2 || g.maxFingers === 3)) {
                if (g.lastTapFingers === g.maxFingers && (now - g.lastTapTime) < 390) {
                    g.lastTapFingers = 0;
                    if (g.maxFingers === 2) {
                        if (undo() && onToast) onToast('↩ Annullato (2 dita)');
                    } else if (g.maxFingers === 3) {
                        if (redo() && onToast) onToast('↪ Ripristinato (3 dita)');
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
            if (!state.singleTouchPanId && state.tool !== 'pan') {
                state.lastPanCenter = null;
            }
        }
        if (state.tool === 'pan' && state.pointers.size === 0) {
            state.lastPanCenter = null;
        }

        clearTimeout(state.snapTimer);

        // Chiusura gomma (permanente o tasto laterale)
        if (state.tool === 'eraser' || state.tempEraserActive) {
            flushEraserSession();
            state.tempEraserActive = false;
            if (e.pointerType === 'touch' || e.type === 'pointercancel') {
                state.eraserCursorScreen = null;
            }
            renderLiveOverlay();
        }

        // Chiusura Lazo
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

        // Commit tratto attivo
        if (state.activeStroke && state.activeStrokePointerId === e.pointerId) {
            commitActiveStroke();
        }
    }

    infCanvas.addEventListener('pointerup', handlePointerEnd);
    infCanvas.addEventListener('pointercancel', handlePointerEnd);
    infCanvas.addEventListener('pointerleave', () => {
        if (state.eraserCursorScreen) {
            state.eraserCursorScreen = null;
            renderLiveOverlay();
        }
    });

    // Zoom focal-point con rotella mouse / trackpad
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
    // IMMAGINI SPAZIALI (SPOSTA, RIDIMENSIONA, SCRIVI SOPRA)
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
                    <span class="text-9 font-mono-code accent-text">⠿ Sposta</span>
                    <div class="flex items-center gap-1">
                        <button type="button" class="btn-lock-img text-9 font-mono-code px-1-5 py-0-5 rounded bg-sky-tint-25 text-sky-200 cursor-pointer">✓ Scrivi sopra</button>
                        <button type="button" class="btn-del-img text-9 font-mono-code px-1-5 py-0-5 rounded bg-rose-tint-30 text-rose-200 cursor-pointer">✕</button>
                    </div>
                `;

                const resizeHandle = document.createElement('div');
                resizeHandle.className = 'img-resize-handle';
                resizeHandle.textContent = '↘';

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
            if (onToast) onToast('🖼️ Inserimento immagine...');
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
            if (onToast) onToast('🖼️ Trascina o blocca (📐) per scriverci sopra');
        } catch (err) {
            console.error(err);
            if (onToast) onToast('❌ Immagine non valida');
        }
    }

    function toggleImageEditMode(forceState) {
        state.imageEditMode = typeof forceState === 'boolean' ? forceState : !state.imageEditMode;
        rebuildSpatialImagesDOM();
        if (onToast) {
            onToast(state.imageEditMode
                ? '📐 Immagini sbloccate: sposta o ridimensiona'
                : '✒️ Immagini bloccate: ora puoi scriverci sopra');
        }
    }

    // ------------------------------------------------------------------------
    // SCHEDE TESTO SPAZIALI (ADATTIVE AL TEMA FOGLIO)
    // ------------------------------------------------------------------------
    function updateSpatialCardsTransform() {
        for (const card of state.cards) {
            const el = spatialCardsLayer.querySelector(`[data-card-id="${card.id}"]`);
            if (!el) continue;
            const sp = worldToScreen(card.wx, card.wy);
            el.style.left = `${sp.x}px`;
            el.style.top = `${sp.y}px`;
            el.style.transform = `scale(${state.cam.zoom})`;
        }
    }

    function rebuildSpatialCardsDOM() {
        spatialCardsLayer.innerHTML = '';
        for (const card of state.cards) {
            const el = document.createElement('div');
            el.className = 'spatial-card';
            el.style.width = `${card.width || 240}px`;
            el.dataset.cardId = card.id;

            el.innerHTML = `
                <div class="card-drag-bar flex items-center justify-between pb-1">
                    <span class="card-handle-label text-9 font-mono-code uppercase tracking-wider">⠿ Nota Testo</span>
                    <button type="button" title="Elimina nota" class="btn-del-card text-11 text-rose-300 bg-rose-tint-15 hover-del px-2 py-0-5 rounded cursor-pointer">✕</button>
                </div>
                <textarea rows="3" placeholder="Scrivi testo o [[Nome Lavagna]]..."
                    class="spatial-card-textarea bg-transparent text-xs focus-none resize-y leading-relaxed w-full">${escapeHTML(card.text || '')}</textarea>
            `;

            const handle = el.querySelector('.card-drag-bar');
            const delBtn = el.querySelector('.btn-del-card');

            delBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            delBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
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

            const ta = el.querySelector('textarea');
            ta.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            ta.addEventListener('input', () => {
                card.text = ta.value;
                if (onScheduleSave) onScheduleSave();
            });

            spatialCardsLayer.appendChild(el);
        }
        updateSpatialCardsTransform();
    }

    function addTextCard() {
        const before = cloneCards(state.cards);
        state.cards.push({
            id: 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 4),
            wx: state.cam.x - 115,
            wy: state.cam.y - 50,
            width: 245,
            text: ''
        });
        pushHistory({ type: 'cards_change', before, after: cloneCards(state.cards) });
        rebuildSpatialCardsDOM();
        if (onScheduleSave) onScheduleSave();
    }

    // Eventi globali per drag immagini & schede testo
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

        // Reticolo posizione corrente (S, V)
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
            if (colorValue === 'ink-auto') {
                prevDot.style.background = 'linear-gradient(135deg, #f8fafc 50%, #0f172a 50%)';
            } else {
                prevDot.style.background = resolved;
            }
        }
        renderCustomPaletteDOM();
    }

    function renderCustomPaletteDOM() {
        const grid = document.getElementById('custom-palette-grid');
        if (!grid) return;
        grid.innerHTML = '';

        // 1. Swatch fisso Inchiostro Adattivo (ink-auto)
        const autoBtn = document.createElement('button');
        autoBtn.type = 'button';
        autoBtn.title = 'Inchiostro Auto (bianco su scuro, nero su foglio chiaro)';
        autoBtn.className = `palette-swatch swatch-auto ${state.color === 'ink-auto' ? 'is-active' : ''}`;
        autoBtn.addEventListener('click', () => applyColorSelection('ink-auto', false));
        grid.appendChild(autoBtn);

        // 2. Palette personalizzabile
        state.customPalette.forEach((hex, idx) => {
            const wrap = document.createElement('div');
            wrap.className = 'palette-swatch-wrap';

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.title = `${hex.toUpperCase()} (tieni premuto o clicca ✕ per rimuovere)`;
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

        // 3. Pulsante + per salvare il colore HSV attuale nella palette rapida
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
                    if (onToast) onToast(`🎨 Salvato ${hex.toUpperCase()} nella palette`);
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

        // Azioni barra contestuale Lazo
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
            if (dupBtn) dupBtn.addEventListener('click', (ev) => { ev.stopPropagation(); duplicateLassoSelection(); });
            if (delBtn) delBtn.addEventListener('click', (ev) => { ev.stopPropagation(); deleteLassoSelection(); });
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
    // API PUBBLICA DEL CONTROLLER LAVAGNA
    // ------------------------------------------------------------------------
    function setTool(toolName) {
        state.tool = toolName;
        if (toolName !== 'lasso') {
            clearLassoSelection(true);
        }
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
        if (workspaceEl) {
            workspaceEl.dataset.paperTheme = themeKey;
        }
        if (onColorChange) {
            onColorChange(state.color, resolveInkColor(state.color, state.paperTheme, false));
        }
        renderInfiniteBoard();
        renderLiveOverlay();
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
        clearHistory();
        state.activeStroke = null;
        state.activeStrokePointerId = null;
        state.imageEditMode = false;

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
