// ============================================================================
// THALAM // PANNELLO RIFERIMENTO / SPLIT INTERNO (SOLA LETTURA, RIDIMENSIONABILE)
// Permette di consultare una seconda lavagna (formulari, teoria, PDF) accanto
// o sopra alla lavagna principale senza mai modificarla.
// ============================================================================

import { LOBE_CONFIG, LOBE_ORDER, PAPER_THEMES, getCanvasFontSpec } from './db.js';
import { finalizeStrokeBounds, renderStrokeToContext, resolveInkColor } from './ink-engine.js';

function wrapTextLines(ctx, text, maxWidth) {
    const rawLines = String(text || '').split('\n');
    const out = [];
    for (const raw of rawLines) {
        if (!raw.trim()) {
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
    return out;
}

export function createSplitReferenceController({
    getNeurons,
    getActiveNeuronId,
    getPaperTheme,
    getDockSide,
    getLobeDisplayLabel,
    getSubareaName,
    getEffectiveLobe,
    getEffectiveSubareaId,
    onOpenInMainEditor,
    onVisibilityChange,
    onToast
}) {
    const hostEl = document.getElementById('view-board');
    const panel = document.getElementById('split-ref-panel');
    const dragHeader = document.getElementById('split-ref-drag-header');
    const selectEl = document.getElementById('split-ref-select');
    const btnMode = document.getElementById('btn-split-mode-toggle');
    const btnSide = document.getElementById('btn-split-side-toggle');
    const btnClose = document.getElementById('btn-split-close');
    const btnZoomOut = document.getElementById('btn-split-zoom-out');
    const btnZoomFit = document.getElementById('btn-split-zoom-fit');
    const btnZoomIn = document.getElementById('btn-split-zoom-in');
    const zoomLbl = document.getElementById('split-ref-zoom-lbl');
    const btnOpenFull = document.getElementById('btn-split-open-full');
    const stageEl = document.getElementById('split-ref-stage');
    const canvas = document.getElementById('split-ref-canvas');
    const emptyEl = document.getElementById('split-ref-empty');
    const resizeEdge = document.getElementById('split-ref-resize-edge');
    const resizeCorner = document.getElementById('split-ref-resize-corner');

    if (!panel || !canvas || !stageEl) {
        return {
            isOpen: () => false,
            open: () => {},
            close: () => {},
            toggle: () => {},
            refresh: () => {},
            resize: () => {}
        };
    }

    const ctx = canvas.getContext('2d');
    const imgCache = new Map();

    const state = {
        open: false,
        mode: 'docked', // 'docked' | 'floating'
        side: 'left',   // 'left' | 'right' (usato in modalità docked)
        dockedWidth: null,
        floatingRect: { left: 24, top: 82, width: 380, height: 420 },
        neuronId: null,
        view: { x: 0, y: 0, zoom: 1.0 },
        rafId: null
    };

    // Gestione pan / pinch-zoom multi-touch sul canvas di sola lettura
    const activePointers = new Map();
    let panAnchor = null;
    let pinchAnchor = null;

    function isOpen() {
        return state.open && !panel.classList.contains('hidden');
    }

    function getCurrentNeuron() {
        const list = getNeurons() || [];
        return list.find((n) => n.id === state.neuronId) || null;
    }

    function pickDefaultNeuronId() {
        const list = getNeurons() || [];
        const activeId = getActiveNeuronId ? getActiveNeuronId() : null;
        const others = list
            .filter((n) => n.id !== activeId)
            .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
        if (others.length > 0) return others[0].id;
        return list[0] ? list[0].id : null;
    }

    function populateSelector() {
        if (!selectEl) return;
        const list = getNeurons() || [];
        const activeId = getActiveNeuronId ? getActiveNeuronId() : null;

        selectEl.innerHTML = '';
        if (list.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = 'Nessuna lavagna';
            selectEl.appendChild(opt);
            return;
        }

        const byLobe = new Map();
        LOBE_ORDER.forEach((k) => byLobe.set(k, []));
        list.forEach((mem) => {
            const lk = getEffectiveLobe ? getEffectiveLobe(mem) : (mem.lobe || 'CORTEX_FRONTAL');
            if (!byLobe.has(lk)) byLobe.set(lk, []);
            byLobe.get(lk).push(mem);
        });

        LOBE_ORDER.forEach((lobeKey) => {
            const items = (byLobe.get(lobeKey) || []).sort((a, b) =>
                String(b.timestamp || '').localeCompare(String(a.timestamp || ''))
            );
            if (items.length === 0) return;

            const group = document.createElement('optgroup');
            group.label = getLobeDisplayLabel ? getLobeDisplayLabel(lobeKey) : (LOBE_CONFIG[lobeKey]?.name || lobeKey);

            items.forEach((mem) => {
                const opt = document.createElement('option');
                opt.value = mem.id;
                const cleanTitle = String(mem.title || 'Lavagna').replace(/_/g, ' ');
                const subId = getEffectiveSubareaId ? getEffectiveSubareaId(mem, lobeKey) : mem.subareaId;
                const subName = getSubareaName ? getSubareaName(lobeKey, subId) : '';
                const activeSuffix = mem.id === activeId ? ' (attiva)' : '';
                opt.textContent = subName
                    ? `${cleanTitle} [${subName}]${activeSuffix}`
                    : `${cleanTitle}${activeSuffix}`;
                if (mem.id === state.neuronId) opt.selected = true;
                group.appendChild(opt);
            });
            selectEl.appendChild(group);
        });

        if (state.neuronId && list.some((m) => m.id === state.neuronId)) {
            selectEl.value = state.neuronId;
        }
    }

    function getHostSize() {
        const w = (hostEl && hostEl.clientWidth) || window.innerWidth || 1024;
        const h = (hostEl && hostEl.clientHeight) || window.innerHeight || 768;
        return { w, h };
    }

    function applyPanelLayout() {
        panel.classList.remove('split-mode-docked-left', 'split-mode-docked-right', 'split-mode-floating');
        panel.style.left = '';
        panel.style.top = '';
        panel.style.right = '';
        panel.style.bottom = '';
        panel.style.width = '';
        panel.style.height = '';

        if (state.mode === 'floating') {
            panel.classList.add('split-mode-floating');
            clampFloatingRect();
            panel.style.left = `${Math.round(state.floatingRect.left)}px`;
            panel.style.top = `${Math.round(state.floatingRect.top)}px`;
            panel.style.width = `${Math.round(state.floatingRect.width)}px`;
            panel.style.height = `${Math.round(state.floatingRect.height)}px`;
            if (btnMode) {
                btnMode.classList.add('is-active');
                btnMode.title = 'Aggancia come pannello laterale (Split)';
            }
            if (btnSide) btnSide.classList.add('hidden');
        } else {
            panel.classList.add(state.side === 'right' ? 'split-mode-docked-right' : 'split-mode-docked-left');
            if (state.dockedWidth) {
                const { w: vw } = getHostSize();
                const maxW = Math.max(240, vw - 96);
                const clamped = Math.max(240, Math.min(maxW, state.dockedWidth));
                panel.style.width = `${Math.round(clamped)}px`;
            }
            if (btnMode) {
                btnMode.classList.remove('is-active');
                btnMode.title = 'Passa a finestra flottante spostabile';
            }
            if (btnSide) btnSide.classList.remove('hidden');
        }

        resizeCanvas();
    }

    function clampFloatingRect() {
        const { w: vw, h: vh } = getHostSize();
        const minW = 260;
        const minH = 220;
        const maxW = Math.max(minW, vw - 24);
        const maxH = Math.max(minH, vh - 84);
        state.floatingRect.width = Math.max(minW, Math.min(maxW, state.floatingRect.width));
        state.floatingRect.height = Math.max(minH, Math.min(maxH, state.floatingRect.height));
        state.floatingRect.left = Math.max(12, Math.min(vw - state.floatingRect.width - 12, state.floatingRect.left));
        state.floatingRect.top = Math.max(64, Math.min(vh - state.floatingRect.height - 12, state.floatingRect.top));
    }

    function resizeCanvas() {
        if (!isOpen()) return;
        const rect = stageEl.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(1, Math.floor(rect.width));
        const h = Math.max(1, Math.floor(rect.height));
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
        }
        scheduleDraw();
    }

    function updateZoomLabel() {
        if (zoomLbl) {
            zoomLbl.textContent = `${Math.round(state.view.zoom * 100)}%`;
        }
    }

    function computeContentBounds(mem) {
        if (!mem) return null;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

        for (const imgObj of (mem.images || [])) {
            const x1 = Number(imgObj.wx) || 0;
            const y1 = Number(imgObj.wy) || 0;
            const w = Number(imgObj.width) || 300;
            const h = Number(imgObj.height) || 200;
            if (x1 < minX) minX = x1;
            if (y1 < minY) minY = y1;
            if (x1 + w > maxX) maxX = x1 + w;
            if (y1 + h > maxY) maxY = y1 + h;
        }

        for (const s of (mem.strokes || [])) {
            if (!s.points || s.points.length === 0) continue;
            if (s.minX === undefined) finalizeStrokeBounds(s);
            const pad = (s.isHighlighter ? (s.size || 2) * 3.2 : (s.size || 2)) * 0.7;
            if (s.minX - pad < minX) minX = s.minX - pad;
            if (s.minY - pad < minY) minY = s.minY - pad;
            if (s.maxX + pad > maxX) maxX = s.maxX + pad;
            if (s.maxY + pad > maxY) maxY = s.maxY + pad;
        }

        for (const c of (mem.cards || [])) {
            if (!c.text || !c.text.trim()) continue;
            const x1 = Number(c.wx) || 0;
            const y1 = Number(c.wy) || 0;
            const cw = Math.max(160, Math.min(1200, Number(c.width) || 260));
            const fontSize = Math.max(8, Math.min(200, Math.round(Number(c.fontSize) || 16)));
            const approxLines = Math.max(1, String(c.text).split('\n').length + 1);
            const ch = approxLines * Math.round(fontSize * 1.35);
            if (x1 < minX) minX = x1;
            if (y1 < minY) minY = y1;
            if (x1 + cw > maxX) maxX = x1 + cw;
            if (y1 + ch > maxY) maxY = y1 + ch;
        }

        if (!Number.isFinite(minX)) return null;
        return { minX, minY, maxX, maxY, width: Math.max(40, maxX - minX), height: Math.max(40, maxY - minY) };
    }

    function fitToContent() {
        const mem = getCurrentNeuron();
        const rect = stageEl.getBoundingClientRect();
        const w = Math.max(120, rect.width || 340);
        const h = Math.max(120, rect.height || 360);
        const bounds = computeContentBounds(mem);

        if (!bounds) {
            state.view = { x: 0, y: 0, zoom: 1.0 };
            updateZoomLabel();
            scheduleDraw();
            return;
        }

        const pad = 28;
        const availW = Math.max(80, w - pad * 2);
        const availH = Math.max(80, h - pad * 2);

        // Per documenti verticali lunghi (es. PDF multipagina), adatta in larghezza e parti dall'alto
        const zoomByWidth = availW / bounds.width;
        const zoomByHeight = availH / bounds.height;
        const isTallDoc = bounds.height > bounds.width * 1.6;
        const targetZoom = Math.max(0.18, Math.min(2.0, isTallDoc ? zoomByWidth : Math.min(zoomByWidth, zoomByHeight)));

        const centerX = (bounds.minX + bounds.maxX) / 2;
        const topAlignedY = bounds.minY + (availH / targetZoom) * 0.5 - 12 / targetZoom;
        const centerY = isTallDoc ? topAlignedY : (bounds.minY + bounds.maxY) / 2;

        state.view = { x: centerX, y: centerY, zoom: targetZoom };
        updateZoomLabel();
        scheduleDraw();
    }

    function getCachedImage(dataUrl) {
        if (!dataUrl) return null;
        const cached = imgCache.get(dataUrl);
        if (cached) return cached.complete && cached.naturalWidth > 0 ? cached : null;

        const img = new Image();
        img.onload = () => scheduleDraw();
        img.onerror = () => {};
        img.src = dataUrl;
        imgCache.set(dataUrl, img);
        return null;
    }

    function worldToScreen(wx, wy, viewW, viewH) {
        return {
            x: (wx - state.view.x) * state.view.zoom + viewW / 2,
            y: (wy - state.view.y) * state.view.zoom + viewH / 2
        };
    }

    function drawNow() {
        state.rafId = null;
        if (!isOpen()) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewW = canvas.width / dpr;
        const viewH = canvas.height / dpr;
        if (viewW <= 0 || viewH <= 0) return;

        const paperKey = (getPaperTheme && getPaperTheme()) || 'obsidian';
        const paperCfg = PAPER_THEMES[paperKey] || PAPER_THEMES.obsidian;
        const mem = getCurrentNeuron();

        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        // Sfondo coerente con il tema foglio attivo
        ctx.fillStyle = paperCfg.bg || '#030408';
        ctx.fillRect(0, 0, viewW, viewH);

        // Griglia punti leggera per orientamento visivo
        const step = 36 * state.view.zoom;
        if (step >= 12) {
            ctx.fillStyle = paperCfg.grid || 'rgba(148,163,184,0.14)';
            const ox = ((-state.view.x * state.view.zoom + viewW / 2) % step + step) % step;
            const oy = ((-state.view.y * state.view.zoom + viewH / 2) % step + step) % step;
            for (let gx = ox; gx < viewW; gx += step) {
                for (let gy = oy; gy < viewH; gy += step) {
                    ctx.fillRect(gx, gy, 1.2, 1.2);
                }
            }
        }

        const hasContent = mem && (
            (mem.images && mem.images.length > 0) ||
            (mem.strokes && mem.strokes.length > 0) ||
            (mem.cards && mem.cards.some((c) => c.text && c.text.trim()))
        );

        if (emptyEl) {
            if (!mem) {
                emptyEl.innerHTML = `<span class="font-mono-code text-11 text-slate-300">Seleziona una lavagna dal menu in alto</span>`;
                emptyEl.classList.remove('hidden');
            } else if (!hasContent) {
                emptyEl.innerHTML = `<span class="font-mono-code text-11 text-slate-400">Lavagna vuota (sola lettura)</span>`;
                emptyEl.classList.remove('hidden');
            } else {
                emptyEl.classList.add('hidden');
            }
        }

        if (!mem || !hasContent) {
            ctx.restore();
            return;
        }

        const transform = (wx, wy) => worldToScreen(wx, wy, viewW, viewH);

        // 1. Immagini (inclusi PDF impilati)
        for (const imgObj of (mem.images || [])) {
            const p1 = transform(imgObj.wx, imgObj.wy);
            const dw = imgObj.width * state.view.zoom;
            const dh = imgObj.height * state.view.zoom;
            if (p1.x + dw < -40 || p1.y + dh < -40 || p1.x > viewW + 40 || p1.y > viewH + 40) continue;

            const loaded = getCachedImage(imgObj.dataUrl);
            if (loaded) {
                ctx.drawImage(loaded, p1.x, p1.y, dw, dh);
            } else {
                ctx.fillStyle = 'rgba(255,255,255,0.06)';
                ctx.fillRect(p1.x, p1.y, dw, dh);
            }
        }

        // 2. Tratti vettoriali (motore poligonale THALAM)
        for (const stroke of (mem.strokes || [])) {
            if (!stroke.points || stroke.points.length === 0) continue;
            if (stroke.minX === undefined) finalizeStrokeBounds(stroke);
            const pMin = transform(stroke.minX, stroke.minY);
            const pMax = transform(stroke.maxX, stroke.maxY);
            if (pMax.x < -30 || pMax.y < -30 || pMin.x > viewW + 30 || pMin.y > viewH + 30) continue;

            renderStrokeToContext(ctx, stroke, transform, state.view.zoom, paperKey, {
                forPdf: false,
                useCache: false
            });
        }

        // 3. Schede testo libero
        for (const card of (mem.cards || [])) {
            if (!card.text || !card.text.trim()) continue;
            const fontSize = Math.max(8, Math.min(200, Math.round(Number(card.fontSize) || 16)));
            const cw = Math.max(160, Math.min(1400, Number(card.width) || 260));
            const fontFamily = card.fontFamily || 'Plus Jakarta Sans';
            const scaledFontPx = fontSize * state.view.zoom;
            if (scaledFontPx < 3) continue;

            const pos = transform(card.wx, card.wy);
            if (pos.x > viewW + 80 || pos.y > viewH + 80 || pos.x + cw * state.view.zoom < -80) continue;

            ctx.save();
            ctx.font = getCanvasFontSpec(fontFamily, fontSize, state.view.zoom);
            ctx.fillStyle = resolveInkColor(card.textColor || 'ink-auto', paperKey, false);
            ctx.textBaseline = 'top';
            const lineH = fontSize * 1.32 * state.view.zoom;
            const lines = wrapTextLines(ctx, card.text, cw * state.view.zoom);
            for (let i = 0; i < lines.length; i++) {
                ctx.fillText(lines[i], pos.x, pos.y + i * lineH);
            }
            ctx.restore();
        }

        ctx.restore();
    }

    function scheduleDraw() {
        if (state.rafId !== null) return;
        state.rafId = requestAnimationFrame(drawNow);
    }

    function zoomAt(factor, screenX = null, screenY = null) {
        const rect = stageEl.getBoundingClientRect();
        const cx = screenX !== null ? screenX : rect.width / 2;
        const cy = screenY !== null ? screenY : rect.height / 2;

        const worldBeforeX = (cx - rect.width / 2) / state.view.zoom + state.view.x;
        const worldBeforeY = (cy - rect.height / 2) / state.view.zoom + state.view.y;

        const nextZoom = Math.max(0.15, Math.min(4.0, state.view.zoom * factor));
        state.view.zoom = nextZoom;
        state.view.x = worldBeforeX - (cx - rect.width / 2) / nextZoom;
        state.view.y = worldBeforeY - (cy - rect.height / 2) / nextZoom;

        updateZoomLabel();
        scheduleDraw();
    }

    // Isolamento totale eventi input dal canvas principale sottostante
    ['pointerdown', 'touchstart', 'mousedown', 'wheel'].forEach((evName) => {
        panel.addEventListener(evName, (e) => {
            e.stopPropagation();
        }, { passive: evName === 'wheel' ? false : true });
    });

    // Pan + Pinch-Zoom nello stage di sola lettura
    stageEl.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        stageEl.setPointerCapture(e.pointerId);
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (activePointers.size === 1) {
            panAnchor = {
                x: e.clientX,
                y: e.clientY,
                vx: state.view.x,
                vy: state.view.y
            };
            pinchAnchor = null;
        } else if (activePointers.size === 2) {
            const pts = Array.from(activePointers.values());
            const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
            const rect = stageEl.getBoundingClientRect();
            pinchAnchor = {
                dist,
                zoom: state.view.zoom,
                midX: (pts[0].x + pts[1].x) / 2 - rect.left,
                midY: (pts[0].y + pts[1].y) / 2 - rect.top,
                vx: state.view.x,
                vy: state.view.y
            };
            panAnchor = null;
        }
    });

    stageEl.addEventListener('pointermove', (e) => {
        if (!activePointers.has(e.pointerId)) return;
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (activePointers.size === 1 && panAnchor) {
            const dx = e.clientX - panAnchor.x;
            const dy = e.clientY - panAnchor.y;
            state.view.x = panAnchor.vx - dx / state.view.zoom;
            state.view.y = panAnchor.vy - dy / state.view.zoom;
            scheduleDraw();
        } else if (activePointers.size === 2 && pinchAnchor) {
            const pts = Array.from(activePointers.values());
            const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
            const rect = stageEl.getBoundingClientRect();
            const curMidX = (pts[0].x + pts[1].x) / 2 - rect.left;
            const curMidY = (pts[0].y + pts[1].y) / 2 - rect.top;

            const nextZoom = Math.max(0.15, Math.min(4.0, pinchAnchor.zoom * (dist / pinchAnchor.dist)));
            const worldMidX = (pinchAnchor.midX - rect.width / 2) / pinchAnchor.zoom + pinchAnchor.vx;
            const worldMidY = (pinchAnchor.midY - rect.height / 2) / pinchAnchor.zoom + pinchAnchor.vy;

            state.view.zoom = nextZoom;
            state.view.x = worldMidX - (curMidX - rect.width / 2) / nextZoom;
            state.view.y = worldMidY - (curMidY - rect.height / 2) / nextZoom;
            updateZoomLabel();
            scheduleDraw();
        }
    });

    const endStagePointer = (e) => {
        activePointers.delete(e.pointerId);
        if (activePointers.size === 1) {
            const remaining = Array.from(activePointers.values())[0];
            panAnchor = {
                x: remaining.x,
                y: remaining.y,
                vx: state.view.x,
                vy: state.view.y
            };
            pinchAnchor = null;
        } else if (activePointers.size === 0) {
            panAnchor = null;
            pinchAnchor = null;
        }
    };
    stageEl.addEventListener('pointerup', endStagePointer);
    stageEl.addEventListener('pointercancel', endStagePointer);

    stageEl.addEventListener('wheel', (e) => {
        e.preventDefault();
        const rect = stageEl.getBoundingClientRect();
        if (e.ctrlKey || e.metaKey) {
            const factor = e.deltaY < 0 ? 1.12 : 0.89;
            zoomAt(factor, e.clientX - rect.left, e.clientY - rect.top);
        } else {
            state.view.x += e.deltaX / state.view.zoom;
            state.view.y += e.deltaY / state.view.zoom;
            scheduleDraw();
        }
    }, { passive: false });

    // Drag header in modalità finestra flottante
    if (dragHeader) {
        let dragStart = null;
        dragHeader.addEventListener('pointerdown', (e) => {
            if (state.mode !== 'floating') return;
            if (e.target.closest('select, button')) return;
            e.preventDefault();
            dragHeader.setPointerCapture(e.pointerId);
            dragStart = {
                px: e.clientX,
                py: e.clientY,
                left: state.floatingRect.left,
                top: state.floatingRect.top
            };
        });
        dragHeader.addEventListener('pointermove', (e) => {
            if (!dragStart) return;
            state.floatingRect.left = dragStart.left + (e.clientX - dragStart.px);
            state.floatingRect.top = dragStart.top + (e.clientY - dragStart.py);
            clampFloatingRect();
            panel.style.left = `${Math.round(state.floatingRect.left)}px`;
            panel.style.top = `${Math.round(state.floatingRect.top)}px`;
        });
        const stopDrag = () => { dragStart = null; };
        dragHeader.addEventListener('pointerup', stopDrag);
        dragHeader.addEventListener('pointercancel', stopDrag);
    }

    // Ridimensionamento laterale in modalità Split (docked)
    if (resizeEdge) {
        let edgeStart = null;
        resizeEdge.addEventListener('pointerdown', (e) => {
            if (state.mode !== 'docked') return;
            e.preventDefault();
            e.stopPropagation();
            resizeEdge.setPointerCapture(e.pointerId);
            edgeStart = {
                px: e.clientX,
                w: panel.getBoundingClientRect().width
            };
        });
        resizeEdge.addEventListener('pointermove', (e) => {
            if (!edgeStart) return;
            const delta = e.clientX - edgeStart.px;
            const rawW = state.side === 'left' ? (edgeStart.w + delta) : (edgeStart.w - delta);
            const maxW = Math.max(240, window.innerWidth - 96);
            state.dockedWidth = Math.max(240, Math.min(maxW, rawW));
            panel.style.width = `${Math.round(state.dockedWidth)}px`;
            resizeCanvas();
        });
        const stopEdge = () => { edgeStart = null; };
        resizeEdge.addEventListener('pointerup', stopEdge);
        resizeEdge.addEventListener('pointercancel', stopEdge);
    }

    // Ridimensionamento angolo in modalità Finestra Flottante
    if (resizeCorner) {
        let cornerStart = null;
        resizeCorner.addEventListener('pointerdown', (e) => {
            if (state.mode !== 'floating') return;
            e.preventDefault();
            e.stopPropagation();
            resizeCorner.setPointerCapture(e.pointerId);
            cornerStart = {
                px: e.clientX,
                py: e.clientY,
                w: state.floatingRect.width,
                h: state.floatingRect.height
            };
        });
        resizeCorner.addEventListener('pointermove', (e) => {
            if (!cornerStart) return;
            state.floatingRect.width = cornerStart.w + (e.clientX - cornerStart.px);
            state.floatingRect.height = cornerStart.h + (e.clientY - cornerStart.py);
            clampFloatingRect();
            panel.style.width = `${Math.round(state.floatingRect.width)}px`;
            panel.style.height = `${Math.round(state.floatingRect.height)}px`;
            resizeCanvas();
        });
        const stopCorner = () => { cornerStart = null; };
        resizeCorner.addEventListener('pointerup', stopCorner);
        resizeCorner.addEventListener('pointercancel', stopCorner);
    }

    // Controlli barra superiore
    if (selectEl) {
        selectEl.addEventListener('change', () => {
            state.neuronId = selectEl.value || null;
            fitToContent();
        });
    }
    if (btnMode) {
        btnMode.addEventListener('click', () => {
            if (state.mode === 'docked') {
                const r = panel.getBoundingClientRect();
                const hr = hostEl ? hostEl.getBoundingClientRect() : { left: 0, top: 0 };
                const { w: vw, h: vh } = getHostSize();
                state.floatingRect = {
                    left: Math.max(16, r.left - hr.left),
                    top: Math.max(68, r.top - hr.top),
                    width: Math.min(Math.max(300, r.width || 380), vw - 32),
                    height: Math.min(Math.max(280, Math.round(vh * 0.62)), vh - 96)
                };
                state.mode = 'floating';
            } else {
                state.mode = 'docked';
            }
            applyPanelLayout();
        });
    }
    if (btnSide) {
        btnSide.addEventListener('click', () => {
            state.side = state.side === 'left' ? 'right' : 'left';
            applyPanelLayout();
        });
    }
    if (btnClose) {
        btnClose.addEventListener('click', () => close());
    }
    if (btnZoomOut) {
        btnZoomOut.addEventListener('click', () => zoomAt(0.82));
    }
    if (btnZoomIn) {
        btnZoomIn.addEventListener('click', () => zoomAt(1.22));
    }
    if (btnZoomFit) {
        btnZoomFit.addEventListener('click', () => fitToContent());
    }
    if (btnOpenFull) {
        btnOpenFull.addEventListener('click', () => {
            const target = getCurrentNeuron();
            if (!target || !onOpenInMainEditor) return;
            const prevActiveId = getActiveNeuronId ? getActiveNeuronId() : null;
            onOpenInMainEditor(target);
            if (prevActiveId && prevActiveId !== target.id) {
                state.neuronId = prevActiveId;
                populateSelector();
                fitToContent();
            } else {
                close();
            }
        });
    }

    function open(targetNeuronId = null) {
        try {
            const list = getNeurons() || [];
            if (targetNeuronId && list.some((m) => m.id === targetNeuronId)) {
                state.neuronId = targetNeuronId;
            } else if (!state.neuronId || !list.some((m) => m.id === state.neuronId)) {
                state.neuronId = pickDefaultNeuronId();
            }

            // Apri di default sul lato opposto alla dock strumenti per non ostruirla
            if (!state.open && state.mode === 'docked') {
                const dockSide = getDockSide ? getDockSide() : 'right';
                state.side = dockSide === 'left' ? 'right' : 'left';
            }

            state.open = true;
            panel.classList.remove('hidden');
            populateSelector();
            applyPanelLayout();
            requestAnimationFrame(() => {
                try {
                    resizeCanvas();
                    fitToContent();
                } catch (err) {
                    console.error('[THALAM Split] Errore render iniziale:', err);
                    if (onToast) onToast('Errore rendering pannello Split');
                }
            });
            if (onVisibilityChange) onVisibilityChange(true);
        } catch (err) {
            console.error('[THALAM Split] Errore open():', err);
            if (onToast) onToast('Errore apertura pannello Split');
        }
    }

    function close() {
        if (!state.open && panel.classList.contains('hidden')) return;
        state.open = false;
        panel.classList.add('hidden');
        activePointers.clear();
        panAnchor = null;
        pinchAnchor = null;
        if (onVisibilityChange) onVisibilityChange(false);
    }

    function toggle(targetNeuronId = null) {
        try {
            if (isOpen() && (!targetNeuronId || targetNeuronId === state.neuronId)) {
                close();
            } else {
                open(targetNeuronId);
            }
        } catch (err) {
            console.error('[THALAM Split] Errore toggle():', err);
            if (onToast) onToast('Errore apertura pannello Split');
        }
    }

    function refresh() {
        if (!isOpen()) return;
        const list = getNeurons() || [];
        if (!state.neuronId || !list.some((m) => m.id === state.neuronId)) {
            state.neuronId = pickDefaultNeuronId();
        }
        populateSelector();
        scheduleDraw();
    }

    function resize() {
        if (!isOpen()) return;
        applyPanelLayout();
    }

    return {
        isOpen,
        open,
        close,
        toggle,
        refresh,
        resize
    };
}
