// ============================================================================
// THALAM // MOTORE OCR EVOLUTO (MULTI-PASS VETTORIALE + AI VISION CONTESTUALE)
// ============================================================================

import { finalizeStrokeBounds, renderStrokeToContext } from './ink-engine.js';

const TESSERACT_CDN_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
const TESSDATA_BEST_PATH = 'https://tessdata.projectnaptha.com/4.0.0_best';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_DISCOVERY_TIMEOUT_MS = 12000;
const GEMINI_TEST_TIMEOUT_MS = 15000;
const GEMINI_OCR_TIMEOUT_MS = 25000;
const GEMINI_MAX_FALLBACK_CANDIDATES = 5;
const GEMINI_EXCLUDED_MODEL_KEYWORDS = [
    'thinking',
    'tts',
    'image',
    'imagen',
    'veo',
    'audio',
    'lyria',
    'embedding',
    'gemma',
    'learnlm',
    'robotics',
    'live',
    'aqa'
];

let scriptLoadPromise = null;
let workerInstance = null;
let workerInitPromise = null;
let activeProgressCallback = null;

let geminiModelCache = {
    apiKey: '',
    activeModel: null,
    candidates: []
};

// ----------------------------------------------------------------------------
// 1. GESTIONE TESSERACT.JS v5 WORKER PERSISTENTE (4.0.0_best + FALLBACK)
// ----------------------------------------------------------------------------
function ensureTesseractLoaded() {
    if (typeof window !== 'undefined' && window.Tesseract) {
        return Promise.resolve(window.Tesseract);
    }
    if (scriptLoadPromise) return scriptLoadPromise;

    scriptLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = TESSERACT_CDN_URL;
        script.async = true;
        script.crossOrigin = 'anonymous';
        script.onload = () => {
            if (window.Tesseract) resolve(window.Tesseract);
            else {
                scriptLoadPromise = null;
                reject(new Error('Tesseract.js caricato ma non inizializzato.'));
            }
        };
        script.onerror = () => {
            scriptLoadPromise = null;
            reject(new Error('Impossibile caricare Tesseract.js (verifica la connessione al primo avvio).'));
        };
        document.head.appendChild(script);
    });

    return scriptLoadPromise;
}

async function getPersistentWorker() {
    if (workerInstance) return workerInstance;
    if (workerInitPromise) return workerInitPromise;

    workerInitPromise = (async () => {
        const Tesseract = await ensureTesseractLoaded();
        const logger = (m) => {
            if (activeProgressCallback && m && typeof m.progress === 'number') {
                activeProgressCallback(m);
            }
        };

        // 1. Tentativo primario: modello italiano ad alta precisione (4.0.0_best)
        try {
            const wBest = await Tesseract.createWorker('ita', 1, {
                langPath: TESSDATA_BEST_PATH,
                logger
            });
            await wBest.setParameters({
                preserve_interword_spaces: '1',
                user_defined_dpi: '300'
            }).catch(() => {});
            workerInstance = wBest;
            return wBest;
        } catch {
            // 2. Fallback automatico al CDN standard Tesseract ('ita')
            try {
                const wStd = await Tesseract.createWorker('ita', 1, { logger });
                await wStd.setParameters({
                    preserve_interword_spaces: '1',
                    user_defined_dpi: '300'
                }).catch(() => {});
                workerInstance = wStd;
                return wStd;
            } catch (itaErr) {
                // 3. Fallback estremo offline a 'eng' se già presente in cache
                try {
                    const wEng = await Tesseract.createWorker('eng', 1, { logger });
                    await wEng.setParameters({
                        preserve_interword_spaces: '1',
                        user_defined_dpi: '300'
                    }).catch(() => {});
                    workerInstance = wEng;
                    return wEng;
                } catch {
                    workerInitPromise = null;
                    throw itaErr;
                }
            }
        }
    })();

    return workerInitPromise;
}

// ----------------------------------------------------------------------------
// 2. PRE-PROCESSING VETTORIALE: FILTRO, SEGMENTAZIONE RIGHE & AUTO-DESKEW
// ----------------------------------------------------------------------------
function filterTextStrokes(strokes) {
    if (!Array.isArray(strokes) || strokes.length === 0) return [];
    const penStrokes = strokes.filter((s) => !s.isHighlighter && s.points && s.points.length > 0);
    if (penStrokes.length > 0) return penStrokes;
    return strokes.filter((s) => s.points && s.points.length > 0);
}

function computeStrokeMetrics(stroke) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let pathLen = 0;
    const pts = stroke.points || [];
    for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
        if (i > 0) {
            pathLen += Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y);
        }
    }
    if (!Number.isFinite(minX)) {
        return { stroke, minX: 0, minY: 0, maxX: 0, maxY: 0, w: 0, h: 0, cx: 0, cy: 0, pathLen: 0 };
    }
    const w = Math.max(0.5, maxX - minX);
    const h = Math.max(0.5, maxY - minY);
    return {
        stroke,
        minX,
        minY,
        maxX,
        maxY,
        w,
        h,
        cx: (minX + maxX) * 0.5,
        cy: (minY + maxY) * 0.5,
        pathLen
    };
}

function computeMedian(values) {
    if (!values.length) return 24;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function finalizeLineMeta(items) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let sumCy = 0;
    let sumH = 0;

    for (const it of items) {
        if (it.minX < minX) minX = it.minX;
        if (it.minY < minY) minY = it.minY;
        if (it.maxX > maxX) maxX = it.maxX;
        if (it.maxY > maxY) maxY = it.maxY;
        sumCy += it.cy;
        sumH += it.h;
    }

    return {
        items,
        minX,
        minY,
        maxX,
        maxY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
        cy: items.length ? sumCy / items.length : 0,
        avgH: items.length ? sumH / items.length : 24
    };
}

/**
 * Segmenta i tratti vettoriali in righe ordinate dall'alto al basso,
 * gestendo puntini su i/j e accenti senza generare righe fantasma.
 */
export function segmentStrokesIntoLines(strokes) {
    const source = filterTextStrokes(strokes);
    if (source.length === 0) return [];

    const metrics = source.map(computeStrokeMetrics);
    const allHeights = metrics.map((m) => m.h).sort((a, b) => a - b);
    const refIdx = Math.min(allHeights.length - 1, Math.floor(allHeights.length * 0.6));
    const refHeight = Math.max(10, allHeights[refIdx] || 24);

    const mainItems = [];
    const diacritics = [];
    for (const m of metrics) {
        const isSmallMark = m.h < refHeight * 0.42 && m.w < refHeight * 0.58;
        if (isSmallMark) diacritics.push(m);
        else mainItems.push(m);
    }

    const baseItems = mainItems.length > 0 ? mainItems : metrics;
    const orphanMarks = mainItems.length > 0 ? diacritics : [];
    const medianBodyH = Math.max(10, computeMedian(baseItems.map((m) => m.h)));

    const sortedTopDown = [...baseItems].sort((a, b) => a.cy - b.cy || a.minX - b.minX);
    const lines = [];

    for (const item of sortedTopDown) {
        let bestLine = null;
        let bestScore = Infinity;

        for (const line of lines) {
            const overlap = Math.min(item.maxY, line.maxY) - Math.max(item.minY, line.minY);
            const minH = Math.max(1, Math.min(item.h, line.height));
            const overlapRatio = overlap / minH;
            const centroidDist = Math.abs(item.cy - line.cy);
            const maxAllowedDist = 0.65 * Math.max(medianBodyH, line.avgH);

            if (overlapRatio > 0.25 || centroidDist < maxAllowedDist) {
                if (centroidDist < bestScore) {
                    bestScore = centroidDist;
                    bestLine = line;
                }
            }
        }

        if (bestLine) {
            bestLine.items.push(item);
            Object.assign(bestLine, finalizeLineMeta(bestLine.items));
        } else {
            lines.push(finalizeLineMeta([item]));
        }
    }

    // Assegna puntini di i/j e accenti alla riga sottostante più vicina
    for (const mark of orphanMarks) {
        let bestLine = null;
        let bestCost = Infinity;

        for (const line of lines) {
            const horizPad = Math.max(medianBodyH * 1.1, 20);
            const horizDist =
                mark.cx < line.minX - horizPad
                    ? (line.minX - horizPad) - mark.cx
                    : mark.cx > line.maxX + horizPad
                        ? mark.cx - (line.maxX + horizPad)
                        : 0;

            const isBelow = line.cy >= mark.cy - medianBodyH * 0.15;
            const vertDist = isBelow
                ? Math.max(0, line.minY - mark.maxY)
                : Math.abs(mark.cy - line.cy) + medianBodyH * 0.9;

            const cost = vertDist + horizDist * 0.6;
            if (cost < bestCost) {
                bestCost = cost;
                bestLine = line;
            }
        }

        if (bestLine) {
            bestLine.items.push(mark);
            Object.assign(bestLine, finalizeLineMeta(bestLine.items));
        } else {
            lines.push(finalizeLineMeta([mark]));
        }
    }

    lines.sort((a, b) => a.cy - b.cy);
    return lines.map((line) => {
        line.items.sort((a, b) => a.minX - b.minX || a.cx - b.cx);
        return {
            ...line,
            strokes: line.items.map((it) => it.stroke)
        };
    });
}

/**
 * Auto-raddrizzamento (deskew) vettoriale per singola riga tramite regressione lineare
 * sui centri dei tratti (attivo per inclinazioni tra 1.5° e 18°).
 */
export function deskewLineStrokes(line) {
    if (!line || !Array.isArray(line.items) || line.items.length < 3) {
        return line ? line.strokes : [];
    }
    if (line.width <= 2.2 * Math.max(1, line.height)) {
        return line.strokes;
    }

    let sumW = 0;
    let sumX = 0;
    let sumY = 0;
    for (const it of line.items) {
        const weight = Math.max(1, it.w + it.h * 0.5);
        sumW += weight;
        sumX += weight * it.cx;
        sumY += weight * it.cy;
    }
    if (sumW <= 0) return line.strokes;

    const meanX = sumX / sumW;
    const meanY = sumY / sumW;

    let num = 0;
    let den = 0;
    for (const it of line.items) {
        const weight = Math.max(1, it.w + it.h * 0.5);
        const dx = it.cx - meanX;
        const dy = it.cy - meanY;
        num += weight * dx * dy;
        den += weight * dx * dx;
    }
    if (den < 1e-3) return line.strokes;

    const slope = num / den;
    const angleRad = Math.atan(slope);
    const angleDeg = Math.abs((angleRad * 180) / Math.PI);

    if (angleDeg < 1.5 || angleDeg > 18) {
        return line.strokes;
    }

    const cosA = Math.cos(-angleRad);
    const sinA = Math.sin(-angleRad);

    return line.strokes.map((s) => ({
        ...s,
        points: (s.points || []).map((p) => {
            const dx = p.x - meanX;
            const dy = p.y - meanY;
            return {
                ...p,
                x: meanX + dx * cosA - dy * sinA,
                y: meanY + dx * sinA + dy * cosA
            };
        })
    }));
}

/**
 * Deslant vettoriale: stima l'inclinazione prevalente degli steli delle lettere
 * e applica un raddrizzamento orizzontale (shear) tra -28° e +28°.
 */
export function deslantLineStrokes(strokes) {
    if (!Array.isArray(strokes) || strokes.length === 0) return [];

    let sumY = 0;
    let countY = 0;
    const samples = [];

    for (const s of strokes) {
        const pts = s.points || [];
        for (let i = 0; i < pts.length; i++) {
            sumY += pts[i].y;
            countY++;
            if (i > 0) {
                const dx = pts[i].x - pts[i - 1].x;
                const dy = pts[i].y - pts[i - 1].y;
                const absDy = Math.abs(dy);
                const absDx = Math.abs(dx);
                if (absDy < 1.5 || absDx > absDy * 0.78) continue;

                // Vettore orientato sempre verso l'alto (upDy > 0):
                // angolo positivo = corsivo inclinato a destra, negativo = inclinato a sinistra
                const upDx = dy > 0 ? -dx : dx;
                const upDy = absDy;
                const angleRad = Math.atan2(upDx, upDy);
                const angleDeg = (angleRad * 180) / Math.PI;
                if (Math.abs(angleDeg) <= 34) {
                    const weight = Math.hypot(dx, dy);
                    samples.push({ angleRad, weight });
                }
            }
        }
    }

    if (countY === 0 || samples.length < 3) return strokes;

    // Mediana pesata degli angoli degli steli (robusta contro anelli e tratti curvi)
    samples.sort((a, b) => a.angleRad - b.angleRad);
    let totalW = 0;
    for (const sm of samples) totalW += sm.weight;
    if (totalW <= 0) return strokes;

    let accW = 0;
    let medianAngleRad = 0;
    const halfW = totalW * 0.5;
    for (const sm of samples) {
        accW += sm.weight;
        if (accW >= halfW) {
            medianAngleRad = sm.angleRad;
            break;
        }
    }

    const medianDeg = (medianAngleRad * 180) / Math.PI;
    if (Math.abs(medianDeg) < 3) return strokes;

    const clampedDeg = Math.max(-28, Math.min(28, medianDeg));
    const clampedRad = (clampedDeg * Math.PI) / 180;
    const shear = Math.tan(clampedRad);
    const meanY = sumY / countY;

    return strokes.map((s) => ({
        ...s,
        points: (s.points || []).map((p) => ({
            ...p,
            x: p.x + (p.y - meanY) * shear
        }))
    }));
}

/**
 * Raggruppa i tratti della riga in cluster orizzontali ed espande leggermente
 * i gap tra parole (+18%) per evitare parole fuse in Tesseract offline.
 * Restituisce anche i cluster di parole per abilitare il pass PSM 8 mirato.
 */
export function expandLineWordGaps(strokes, expansionRatio = 0.18) {
    if (!Array.isArray(strokes) || strokes.length === 0) {
        return { strokes: [], wordClusters: [], hasClearWordGaps: false };
    }

    const metrics = strokes
        .map(computeStrokeMetrics)
        .filter((m) => m.stroke && m.stroke.points && m.stroke.points.length > 0)
        .sort((a, b) => a.minX - b.minX || a.cx - b.cx);

    if (metrics.length <= 1) {
        return {
            strokes,
            wordClusters: metrics.length === 1 ? [strokes] : [],
            hasClearWordGaps: false
        };
    }

    const heights = metrics.map((m) => m.h).filter((h) => h > 2);
    const medianH = Math.max(10, computeMedian(heights.length ? heights : [24]));

    // 1. Unisci tratti sovrapposti o molto vicini in cluster di lettere/gruppi
    const letterClusters = [];
    for (const m of metrics) {
        const prev = letterClusters[letterClusters.length - 1];
        if (prev && m.minX <= prev.maxX + medianH * 0.08) {
            prev.items.push(m);
            prev.maxX = Math.max(prev.maxX, m.maxX);
            prev.minX = Math.min(prev.minX, m.minX);
        } else {
            letterClusters.push({ minX: m.minX, maxX: m.maxX, items: [m] });
        }
    }

    if (letterClusters.length <= 1) {
        return {
            strokes,
            wordClusters: [strokes],
            hasClearWordGaps: false
        };
    }

    const gaps = [];
    for (let i = 1; i < letterClusters.length; i++) {
        gaps.push(Math.max(0, letterClusters[i].minX - letterClusters[i - 1].maxX));
    }

    const positiveGaps = gaps.filter((g) => g > 1);
    const sortedGaps = [...positiveGaps].sort((a, b) => a - b);
    const smallGapRef = sortedGaps.length > 0
        ? sortedGaps[Math.floor(sortedGaps.length * 0.35)]
        : medianH * 0.14;
    const wordGapThreshold = Math.max(medianH * 0.34, smallGapRef * 2.0, 6);

    // 2. Costruisci parole e applica espansione +18% sui gap inter-parola
    const wordClusters = [];
    const expandedStrokes = [];
    let currentWord = [];
    let cumulativeShift = 0;
    let wordGapCount = 0;

    for (let i = 0; i < letterClusters.length; i++) {
        if (i > 0) {
            const gap = gaps[i - 1];
            if (gap >= wordGapThreshold) {
                wordGapCount++;
                cumulativeShift += Math.max(gap * expansionRatio, medianH * expansionRatio);
                if (currentWord.length > 0) {
                    wordClusters.push(currentWord);
                    currentWord = [];
                }
            }
        }

        for (const it of letterClusters[i].items) {
            const shiftedStroke = cumulativeShift > 0
                ? {
                    ...it.stroke,
                    points: (it.stroke.points || []).map((p) => ({
                        ...p,
                        x: p.x + cumulativeShift
                    }))
                }
                : it.stroke;
            expandedStrokes.push(shiftedStroke);
            currentWord.push(shiftedStroke);
        }
    }
    if (currentWord.length > 0) {
        wordClusters.push(currentWord);
    }

    return {
        strokes: expandedStrokes,
        wordClusters,
        hasClearWordGaps: wordGapCount > 0 && wordClusters.length >= 2
    };
}

/**
 * Soglia adattiva Otsu con rampa morbida per preservare anti-aliasing leggero
 * evitando la chiusura degli occhielli di lettere strette (e, a, o, m).
 */
function applyAdaptiveOtsuSoftThreshold(ctx, width, height) {
    const imgData = ctx.getImageData(0, 0, width, height);
    const data = imgData.data;
    const hist = new Uint32Array(256);
    const total = width * height;

    for (let i = 0; i < data.length; i += 4) {
        const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
        hist[lum]++;
    }

    let sumAll = 0;
    for (let t = 0; t < 256; t++) sumAll += t * hist[t];

    let sumB = 0;
    let wB = 0;
    let maxVar = -1;
    let otsuT = 178;

    for (let t = 0; t < 256; t++) {
        wB += hist[t];
        if (wB === 0) continue;
        const wF = total - wB;
        if (wF === 0) break;
        sumB += t * hist[t];
        const mB = sumB / wB;
        const mF = (sumAll - sumB) / wF;
        const diff = mB - mF;
        const varBetween = wB * wF * diff * diff;
        if (varBetween > maxVar) {
            maxVar = varBetween;
            otsuT = t;
        }
    }

    // Limita la soglia in una fascia sicura per evitare derive su righe quasi vuote
    const threshold = Math.max(142, Math.min(212, otsuT));
    const halfBand = 16;
    const low = threshold - halfBand;
    const high = threshold + halfBand;
    const span = high - low;

    for (let i = 0; i < data.length; i += 4) {
        const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        let out;
        if (lum <= low) out = 0;
        else if (lum >= high) out = 255;
        else out = Math.round(((lum - low) / span) * 255);
        data[i] = out;
        data[i + 1] = out;
        data[i + 2] = out;
        data[i + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
}

/**
 * Rasterizza una singola riga vettoriale:
 * - altezza target 84px, padding 56px orizzontale / 48px verticale
 * - spessore adattivo alla densità (3.8px–5.0px) oppure fisso (es. 3.0px per pass fine)
 * - soglia adattiva Otsu morbida.
 */
export function rasterizeLineForOCR(lineStrokes, { strokePx = null } = {}) {
    if (!Array.isArray(lineStrokes) || lineStrokes.length === 0) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let totalPathLen = 0;

    for (const s of lineStrokes) {
        const pts = s.points || [];
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
            if (i > 0) {
                totalPathLen += Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y);
            }
        }
    }
    if (!Number.isFinite(minX)) return null;

    const rawW = Math.max(8, maxX - minX);
    const rawH = Math.max(8, maxY - minY);

    // Target ottimale 84px per la singola riga
    const targetH = 84;
    let scale = Math.max(0.55, Math.min(6.0, targetH / rawH));
    if (rawW * scale > 2400) {
        scale = Math.max(0.5, 2400 / rawW);
    }

    const padX = 56;
    const padY = 48;
    const canvasW = Math.ceil(rawW * scale) + padX * 2;
    const canvasH = Math.ceil(rawH * scale) + padY * 2;

    const canvas = document.createElement('canvas');
    canvas.width = canvasW;
    canvas.height = canvasH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvasW, canvasH);

    const transform = (wx, wy) => ({
        x: (wx - minX) * scale + padX,
        y: (wy - minY) * scale + padY
    });

    // Densità lineare nello spazio scalato: tratti fitti -> tratto più fine (3.8px), radi -> fino a 5.0px
    const scaledLen = totalPathLen * scale;
    const scaledW = Math.max(1, rawW * scale);
    const densityRatio = scaledLen / scaledW; // tipicamente 2.5 (rado) .. 9+ (fitto/corsivo stretto)
    const densityT = Math.max(0, Math.min(1, (densityRatio - 2.5) / 6.0));
    const targetRasterStrokePx = (typeof strokePx === 'number' && Number.isFinite(strokePx) && strokePx > 0)
        ? strokePx
        : (5.0 - densityT * 1.2); // [3.8px .. 5.0px]
    const uniformWorldSize = targetRasterStrokePx / scale;

    for (const s of lineStrokes) {
        renderStrokeToContext(
            ctx,
            {
                points: s.points,
                color: '#000000',
                size: uniformWorldSize,
                isHighlighter: false,
                isSnapped: Boolean(s.isSnapped)
            },
            transform,
            scale,
            'paper',
            { forPdf: false, useCache: false }
        );
    }

    applyAdaptiveOtsuSoftThreshold(ctx, canvasW, canvasH);
    return canvas;
}

/**
 * Rasterizza l'intera selezione ad alta risoluzione per AI Vision:
 * - maxSide 1600px, sfondo bianco puro #ffffff, padding 64px
 * - preserva geometria naturale anti-aliased (#0f172a, senza binarizzazione aggressiva)
 * - evidenziazioni sotto l'inchiostro in giallo tenue rgba(253, 224, 71, 0.28)
 */
export function rasterizeStrokesForOCR(strokes, { inkColor = '#0f172a', includeHighlighters = true, binarize = false } = {}) {
    if (!Array.isArray(strokes) || strokes.length === 0) return null;

    const validStrokes = strokes.filter((s) => s && s.points && s.points.length > 0);
    if (validStrokes.length === 0) return null;

    const penStrokes = validStrokes.filter((s) => !s.isHighlighter);
    const hlStrokes = includeHighlighters ? validStrokes.filter((s) => s.isHighlighter) : [];
    const boundsSource = penStrokes.length > 0 ? validStrokes : validStrokes;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of boundsSource) {
        if (s.minX === undefined) finalizeStrokeBounds(s);
        if (s.minX < minX) minX = s.minX;
        if (s.minY < minY) minY = s.minY;
        if (s.maxX > maxX) maxX = s.maxX;
        if (s.maxY > maxY) maxY = s.maxY;
    }

    const rawW = Math.max(16, maxX - minX);
    const rawH = Math.max(16, maxY - minY);
    const maxDim = Math.max(rawW, rawH);

    const maxSide = 1600;
    const padding = 64;
    const maxInner = maxSide - padding * 2;
    let scale = 2.8;
    if (maxDim < 220) {
        scale = Math.min(4.0, 720 / maxDim);
    }
    if (maxDim * scale > maxInner) {
        scale = Math.max(0.8, maxInner / maxDim);
    }

    const canvasW = Math.ceil(rawW * scale) + padding * 2;
    const canvasH = Math.ceil(rawH * scale) + padding * 2;

    const canvas = document.createElement('canvas');
    canvas.width = canvasW;
    canvas.height = canvasH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvasW, canvasH);

    const transform = (wx, wy) => ({
        x: (wx - minX) * scale + padding,
        y: (wy - minY) * scale + padding
    });

    // 1. Evidenziatori in giallo molto tenue sotto l'inchiostro (se abilitati)
    for (const s of hlStrokes) {
        const pts = s.points;
        if (!pts || pts.length === 0) continue;
        ctx.save();
        ctx.strokeStyle = 'rgba(253, 224, 71, 0.28)';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(10, (s.size || 3.2) * 3.2 * scale);
        ctx.beginPath();
        const p0 = transform(pts[0].x, pts[0].y);
        ctx.moveTo(p0.x, p0.y);
        for (let i = 1; i < pts.length; i++) {
            const p = transform(pts[i].x, pts[i].y);
            ctx.lineTo(p.x, p.y);
        }
        if (pts.length === 1) ctx.lineTo(p0.x + 0.1, p0.y + 0.1);
        ctx.stroke();
        ctx.restore();
    }

    // 2. Tratti penna anti-aliased #0f172a nitidi sopra gli evidenziatori
    const drawPenSource = penStrokes.length > 0 ? penStrokes : validStrokes;
    const minWorldSize = 3.2 / scale;
    for (const s of drawPenSource) {
        renderStrokeToContext(
            ctx,
            {
                points: s.points,
                color: inkColor,
                size: Math.max(s.size || 2.4, minWorldSize),
                isHighlighter: false,
                isSnapped: Boolean(s.isSnapped)
            },
            transform,
            scale,
            'paper',
            { forPdf: false, useCache: false }
        );
    }

    if (binarize) {
        applyAdaptiveOtsuSoftThreshold(ctx, canvasW, canvasH);
    }
    return canvas;
}

// ----------------------------------------------------------------------------
// 3. POST-PROCESSING LINGUISTICO ITALIANO MIRATO
// ----------------------------------------------------------------------------
export function postProcessItalianOCR(rawText) {
    if (!rawText) return '';
    const rawLines = String(rawText).replace(/\r\n/g, '\n').split('\n');
    const cleaned = [];

    for (const raw of rawLines) {
        if (!raw.trim()) {
            if (cleaned.length > 0 && cleaned[cleaned.length - 1] !== '') {
                cleaned.push('');
            }
            continue;
        }

        let line = raw
            // 1. Pipe dentro parole o davanti a lettera minuscola -> 'l'
            .replace(/([A-Za-zÀ-ÖØ-öø-ÿ])\|([A-Za-zÀ-ÖØ-öø-ÿ])/g, '$1l$2')
            .replace(/(^|\s)\|([a-zà-öø-ÿ])/g, '$1l$2')
            .replace(/(^|\s)\|(?=\s|$)/g, '$1')
            // 2. Artefatti spuri ai bordi della riga
            .replace(/^[~`_^\\|]+\s*/, '')
            .replace(/\s*[~`_^\\|]+$/, '');

        // 3. '0' (singoli o doppi) circondati da lettere -> 'o' (es. n0ta -> nota, c00rd -> coord; preserva numeri puri)
        let prev;
        do {
            prev = line;
            line = line.replace(
                /([A-Za-zÀ-ÖØ-öø-ÿ])(0+)([A-Za-zÀ-ÖØ-öø-ÿ])/g,
                (_, a, zeros, b) => `${a}${'o'.repeat(zeros.length)}${b}`
            );
        } while (line !== prev);

        // 4. '1' circondato da lettere -> 'l' (es. pa1azzo -> palazzo, preservando numeri puri)
        do {
            prev = line;
            line = line.replace(/([A-Za-zÀ-ÖØ-öø-ÿ])1([A-Za-zÀ-ÖØ-öø-ÿ])/g, '$1l$2');
        } while (line !== prev);

        // 5. Spazi prima della punteggiatura, spazi multipli e artefatti singoli spuri ai margini
        line = line
            .replace(/\s+([,.;:!?)\]])/g, '$1')
            .replace(/([(\[])\s+/g, '$1')
            .replace(/[ \t]{2,}/g, ' ')
            .replace(/^[.,;:'"\\/-]\s+/, '')
            .replace(/\s+[\\/_~`^]$/, '')
            .trim();

        if (!line) continue;
        if (/^[|`~_.,'"\\^/-]+$/.test(line) && line.length <= 2) continue;
        cleaned.push(line);
    }

    while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') {
        cleaned.pop();
    }
    return cleaned.join('\n').trim();
}

export function cleanRecognizedText(rawText) {
    return postProcessItalianOCR(rawText);
}

function cleanAiVisionText(rawText) {
    if (!rawText) return '';
    let txt = String(rawText).replace(/\r\n/g, '\n').trim();
    const fenced = txt.match(/^```(?:\w+)?\n([\s\S]*?)\n```$/);
    if (fenced) txt = fenced[1].trim();
    return txt;
}

// ----------------------------------------------------------------------------
// 4. AUTO-DISCOVERY MODELLI GEMINI, PROMPT CONTESTUALE AI VISION & TEST CHIAVE
// ----------------------------------------------------------------------------
export function buildGeminiOcrPrompt({ contextTitle = '', contextLobe = '', outputMode = 'text' } = {}) {
    const cleanTitle = String(contextTitle || '').replace(/_/g, ' ').trim();
    const cleanLobe = String(contextLobe || '').trim();

    const baseRole =
        "L'immagine contiene appunti scritti a mano in italiano (anche in corsivo veloce, calligrafia personale irregolare o con abbreviazioni). " +
        'Se alcune parole sono evidenziate in giallo tenue sotto il tratto, trascrivile normalmente nel loro contesto.';

    let modeInstruction;
    if (outputMode === 'schema') {
        modeInstruction =
            'Modalità Schema: trascrivi conservando fedelmente gerarchie, struttura, elenchi puntati ("• "), rientri con spazi e frecce ("→") dove sono presenti collegamenti o relazioni.';
    } else if (outputMode === 'formulas') {
        modeInstruction =
            'Modalità Formule: preserva equazioni, espressioni, pedici/apici e simboli matematici Unicode puliti e leggibili (α, β, γ, Δ, π, Ω, ≤, ≥, ≠, →, ∑, √, ², ³, ∞, ±, ×, ÷) senza usare blocchi LaTeX.';
    } else {
        modeInstruction =
            'Modalità Testo: esegui una trascrizione fedele e naturale in italiano corretto, rispettando gli a capo logici e i paragrafi.';
    }

    let contextInstruction = '';
    if (cleanTitle || cleanLobe) {
        const ctxParts = [];
        if (cleanTitle) ctxParts.push(`titolo lavagna "${cleanTitle}"`);
        if (cleanLobe) ctxParts.push(`materia/area "${cleanLobe}"`);
        contextInstruction = ` Usa questo contesto solo per decifrare parole poco leggibili, termini tecnici o sigle: ${ctxParts.join(', ')}.`;
    }

    const strictRule =
        ' Regola rigorosa: restituisci SOLO il testo trascritto, senza commenti introduttivi, senza spiegazioni, senza virgolette extra, senza blocchi markdown ``` e senza inventare parole assenti.';

    return `${baseRole} ${modeInstruction}${contextInstruction}${strictRule}`;
}

function sanitizeGeminiModelId(rawName) {
    let id = String(rawName || '').trim();
    id = id.replace(/^\/+/, '');
    while (/^models\//i.test(id)) {
        id = id.slice('models/'.length);
    }
    id = id.replace(/:generateContent$/i, '').replace(/\/+$/, '').trim();
    return id;
}

function buildGeminiGenerateContentUrl(modelId, apiKey) {
    const cleanModelId = sanitizeGeminiModelId(modelId);
    const cleanKey = String(apiKey || '').trim();
    return `${GEMINI_API_BASE}/models/${encodeURIComponent(cleanModelId)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
}

function truncateDiagnosticMessage(msg, maxLen = 140) {
    const clean = String(msg || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

async function readGeminiErrorMessage(res) {
    try {
        const text = await res.text();
        if (!text) return '';
        try {
            const errJson = JSON.parse(text);
            return String(errJson?.error?.message || '').trim();
        } catch {
            return text.trim();
        }
    } catch {
        return '';
    }
}

function formatGeminiHttpError(status, detail = '') {
    const snippet = truncateDiagnosticMessage(detail, 140);
    if (snippet) {
        return `HTTP ${status}: ${snippet}`;
    }
    if (status === 400 || status === 401 || status === 403) {
        return `HTTP ${status}: Chiave API non valida o non autorizzata`;
    }
    if (status === 429) {
        return 'HTTP 429: Quota API esaurita (limite raggiunto)';
    }
    if (status >= 500) {
        return `HTTP ${status}: Servizio Gemini temporaneamente non disponibile`;
    }
    return `HTTP ${status}`;
}

function resetGeminiModelCache(apiKey = '') {
    geminiModelCache = {
        apiKey: String(apiKey || '').trim(),
        activeModel: null,
        candidates: []
    };
}

function markGeminiModelFailed404(apiKey, failedModelId) {
    const cleanKey = String(apiKey || '').trim();
    const cleanId = sanitizeGeminiModelId(failedModelId);
    if (geminiModelCache.apiKey !== cleanKey) return;
    if (geminiModelCache.activeModel === cleanId) {
        geminiModelCache.activeModel = null;
    }
    geminiModelCache.candidates = geminiModelCache.candidates.filter((id) => id !== cleanId);
}

function markGeminiModelWorking(apiKey, modelId) {
    const cleanKey = String(apiKey || '').trim();
    const cleanId = sanitizeGeminiModelId(modelId);
    if (!cleanKey || !cleanId) return;
    if (geminiModelCache.apiKey !== cleanKey) {
        geminiModelCache = { apiKey: cleanKey, activeModel: cleanId, candidates: [cleanId] };
        return;
    }
    geminiModelCache.activeModel = cleanId;
    geminiModelCache.candidates = [
        cleanId,
        ...geminiModelCache.candidates.filter((id) => id !== cleanId)
    ];
}

function shouldDisableThinkingForModel(modelId) {
    const low = String(modelId || '').toLowerCase();
    // Invia thinkingConfig solo su gemini-2.5-flash standard (dove il thinking è attivo di default);
    // evita di inviarlo sui modelli 3.x / 2.0 / flash-lite dove non è necessario.
    return low.includes('2.5-flash') && !low.includes('lite');
}

function buildGeminiGenerationConfig(baseConfig, modelId, allowThinkingConfig = true) {
    const cfg = { ...baseConfig };
    if (allowThinkingConfig && shouldDisableThinkingForModel(modelId)) {
        cfg.thinkingConfig = { thinkingBudget: 0 };
    }
    return cfg;
}

function isThinkingConfigError(status, detail = '') {
    if (status !== 400) return false;
    const low = String(detail || '').toLowerCase();
    return (
        low.includes('thinkingconfig') ||
        low.includes('thinking_config') ||
        low.includes('thinkingbudget') ||
        low.includes('thinking_budget') ||
        low.includes('thinking')
    );
}

function isRetryableCandidateStatus(status) {
    return (
        status === 404 ||
        status === 403 ||
        status === 429 ||
        status === 503 ||
        status === 502 ||
        status === 500
    );
}

function syncDiscoveredModelDropdown(models, selectedModelId = '') {
    if (typeof document === 'undefined' || !Array.isArray(models) || models.length === 0) return;
    const sel = document.getElementById('ocr-model-select') || document.getElementById('set-gemini-model');
    if (!sel || typeof sel.appendChild !== 'function') return;

    const cleanSelected = String(selectedModelId || sel.value || '').trim();
    const unique = [];
    const seen = new Set();
    for (const m of models) {
        const id = String(m || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        unique.push(id);
    }
    if (cleanSelected && !seen.has(cleanSelected)) {
        unique.unshift(cleanSelected);
    }

    sel.textContent = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = 'Automatico (più recente)';
    sel.appendChild(autoOpt);

    for (const id of unique) {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = id;
        sel.appendChild(opt);
    }
    sel.value = cleanSelected;
}

function nowMs() {
    return (typeof performance !== 'undefined' && typeof performance.now === 'function')
        ? performance.now()
        : Date.now();
}

async function postGeminiGenerateContent({
    modelId,
    apiKey,
    contents,
    baseGenerationConfig,
    timeoutMs
}) {
    const url = buildGeminiGenerateContentUrl(modelId, apiKey);
    const tryWithThinking = shouldDisableThinkingForModel(modelId);
    const modes = tryWithThinking ? [true, false] : [false];

    for (let idx = 0; idx < modes.length; idx++) {
        const useThinkingConfig = modes[idx];
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const startedAt = nowMs();

        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: controller.signal,
                body: JSON.stringify({
                    contents,
                    generationConfig: buildGeminiGenerationConfig(
                        baseGenerationConfig,
                        modelId,
                        useThinkingConfig
                    )
                })
            });

            const elapsedMs = Math.max(1, Math.round(nowMs() - startedAt));
            if (res.ok) {
                return { ok: true, res, elapsedMs };
            }

            const errDetail = await readGeminiErrorMessage(res);
            if (useThinkingConfig && isThinkingConfigError(res.status, errDetail)) {
                continue;
            }
            return {
                ok: false,
                status: res.status,
                errDetail,
                reason: formatGeminiHttpError(res.status, errDetail),
                elapsedMs
            };
        } finally {
            clearTimeout(timer);
        }
    }

    return {
        ok: false,
        status: 400,
        errDetail: '',
        reason: 'HTTP 400: Richiesta rifiutata da Gemini API',
        elapsedMs: 1
    };
}

function extractGeminiVersionNumber(modelId) {
    const low = String(modelId || '').toLowerCase();
    const match = low.match(/gemini-(\d+(?:\.\d+)?)/);
    if (match) return parseFloat(match[1]) || 0;
    if (low.includes('latest')) return 0.5;
    return 0;
}

function scoreGeminiModelCandidate(modelId) {
    const low = modelId.toLowerCase();
    const isGemini = low.startsWith('gemini') || low.includes('gemini') ? 1 : 0;
    const isSpecialized = /customtools|computer-use|deep-research|tuning/.test(low) ? 1 : 0;
    const versionNum = extractGeminiVersionNumber(low);
    const isUnstable = /(?:^|-)(?:preview|exp|alpha|beta)(?:-|$)/.test(low) || low.includes('preview') || low.includes('exp');
    const isStable = isUnstable ? 0 : 1;

    // A parità di versione e stabilità: preferisci famiglia flash / flash-lite rispetto a pro
    let familyRank = 0;
    if (low.includes('flash') && !low.includes('lite')) {
        familyRank = 3;
    } else if (low.includes('flash') && low.includes('lite')) {
        familyRank = 2;
    } else if (/(?:^|-)pro(?:-|$)/.test(low)) {
        familyRank = 1;
    }

    // Nome base pulito (es. gemini-3.5-flash-lite) prima di revisioni numeriche (-001)
    const isBaseAlias = (/-\d{3}$/.test(low) || low.includes('latest')) ? 0 : 1;

    return { isGemini, isSpecialized, versionNum, isStable, familyRank, isBaseAlias };
}

function filterAndSortGeminiVisionModels(models) {
    if (!Array.isArray(models)) return [];
    const unique = new Set();

    for (const m of models) {
        if (!m || !Array.isArray(m.supportedGenerationMethods)) continue;
        if (!m.supportedGenerationMethods.includes('generateContent')) continue;

        const cleanId = sanitizeGeminiModelId(m.name);
        if (!cleanId) continue;

        const low = cleanId.toLowerCase();
        if (GEMINI_EXCLUDED_MODEL_KEYWORDS.some((kw) => low.includes(kw))) continue;

        unique.add(cleanId);
    }

    return Array.from(unique).sort((a, b) => {
        const sa = scoreGeminiModelCandidate(a);
        const sb = scoreGeminiModelCandidate(b);

        if (sb.isGemini !== sa.isGemini) return sb.isGemini - sa.isGemini;
        if (sa.isSpecialized !== sb.isSpecialized) return sa.isSpecialized - sb.isSpecialized;
        // 1. Versione numerica più alta prima (es. 3.5 > 3.0 > 2.5 > 2.0)
        if (sb.versionNum !== sa.versionNum) return sb.versionNum - sa.versionNum;
        // 2. A parità di versione: stabili prima di preview/exp
        if (sb.isStable !== sa.isStable) return sb.isStable - sa.isStable;
        // 3. A parità di versione e stabilità: flash / flash-lite prima di pro
        if (sb.familyRank !== sa.familyRank) return sb.familyRank - sa.familyRank;
        if (sb.isBaseAlias !== sa.isBaseAlias) return sb.isBaseAlias - sa.isBaseAlias;
        return b.localeCompare(a, undefined, { numeric: true });
    });
}

/**
 * Scopre dinamicamente i modelli Gemini Vision compatibili con `generateContent`
 * ordinati per versione numerica decrescente (3.5+ -> 3.0 -> 2.5...), preferendo
 * a parità di versione i modelli stabili e la famiglia Flash/Flash-Lite.
 */
export async function discoverVisionModels(apiKey, forceRefresh = false) {
    const cleanKey = String(apiKey || '').trim();
    if (!cleanKey) {
        const e = new Error('Chiave API non configurata');
        e.userReason = 'Chiave API non configurata';
        throw e;
    }

    if (geminiModelCache.apiKey !== cleanKey) {
        resetGeminiModelCache(cleanKey);
    }

    if (!forceRefresh && geminiModelCache.candidates.length > 0) {
        if (geminiModelCache.activeModel) {
            return [
                geminiModelCache.activeModel,
                ...geminiModelCache.candidates.filter((id) => id !== geminiModelCache.activeModel)
            ];
        }
        return [...geminiModelCache.candidates];
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GEMINI_DISCOVERY_TIMEOUT_MS);
    try {
        const res = await fetch(`${GEMINI_API_BASE}/models?key=${encodeURIComponent(cleanKey)}`, {
            method: 'GET',
            signal: controller.signal
        });

        if (!res.ok) {
            const errDetail = await readGeminiErrorMessage(res);
            const reason = formatGeminiHttpError(res.status, errDetail);
            const e = new Error(reason);
            e.status = res.status;
            e.userReason = reason;
            throw e;
        }

        const data = await res.json();
        const candidates = filterAndSortGeminiVisionModels(data?.models);
        if (candidates.length === 0) {
            const e = new Error('Nessun modello Gemini compatibile con generateContent trovato per questa chiave');
            e.userReason = 'Nessun modello Gemini compatibile trovato per questa chiave';
            throw e;
        }

        const keptActive = (!forceRefresh && geminiModelCache.activeModel && candidates.includes(geminiModelCache.activeModel))
            ? geminiModelCache.activeModel
            : null;
        geminiModelCache = {
            apiKey: cleanKey,
            activeModel: keptActive,
            candidates
        };

        if (keptActive) {
            return [keptActive, ...candidates.filter((id) => id !== keptActive)];
        }
        return [...candidates];
    } catch (err) {
        if (err && err.name === 'AbortError') {
            const te = new Error('Timeout scoperta modelli (> 12s)');
            te.userReason = 'Timeout scoperta modelli (> 12s)';
            throw te;
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

export const discoverBestVisionModel = discoverVisionModels;

export async function testGeminiApiKey(apiKey, { preferredModelId = '', onStatus = null, onModelsDiscovered = null } = {}) {
    const cleanKey = String(apiKey || '').trim();
    if (!cleanKey) {
        return { ok: false, reason: 'Inserisci una Gemini API Key prima di testare.' };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false, reason: 'Dispositivo offline' };
    }

    if (typeof onStatus === 'function') {
        onStatus('Ricerca modelli Gemini attivi...');
    }

    let discovered;
    try {
        discovered = await discoverVisionModels(cleanKey, true);
    } catch (err) {
        const reason = err?.userReason || (err?.name === 'AbortError'
            ? 'Timeout scoperta modelli (> 12s)'
            : 'Errore di rete o connessione bloccata');
        return { ok: false, reason };
    }

    const cleanPreferred = sanitizeGeminiModelId(preferredModelId);
    const orderedCandidates = cleanPreferred
        ? [cleanPreferred, ...discovered.filter((id) => id !== cleanPreferred)]
        : [...discovered];

    const selectableModels = discovered.filter((id) => {
        const low = id.toLowerCase();
        return low.includes('flash') || /(?:^|-)pro(?:-|$)/.test(low);
    });
    const exposedModels = selectableModels.length > 0 ? selectableModels : discovered;

    // Popola subito la tendina dei modelli scoperti PRIMA di lanciare il ping di test
    syncDiscoveredModelDropdown(exposedModels, cleanPreferred);
    if (typeof onModelsDiscovered === 'function') {
        try { onModelsDiscovered(exposedModels); } catch {}
    }

    const maxAttempts = Math.min(orderedCandidates.length, GEMINI_MAX_FALLBACK_CANDIDATES);
    let lastFallbackReason = '';

    for (let i = 0; i < maxAttempts; i++) {
        const modelId = orderedCandidates[i];
        if (typeof onStatus === 'function') {
            onStatus(`Test in corso su ${modelId}...`);
        }

        try {
            const attempt = await postGeminiGenerateContent({
                modelId,
                apiKey: cleanKey,
                contents: [{ parts: [{ text: 'OK' }] }],
                baseGenerationConfig: { maxOutputTokens: 4 },
                timeoutMs: GEMINI_TEST_TIMEOUT_MS
            });

            if (attempt.ok) {
                markGeminiModelWorking(cleanKey, modelId);
                return {
                    ok: true,
                    model: modelId,
                    models: exposedModels,
                    latencyMs: attempt.elapsedMs,
                    message: `Connessa · ${modelId} (${attempt.elapsedMs}ms)`
                };
            }

            if (isRetryableCandidateStatus(attempt.status)) {
                if (attempt.status === 404) {
                    markGeminiModelFailed404(cleanKey, modelId);
                }
                lastFallbackReason = attempt.reason;
                continue;
            }
            return { ok: false, models: exposedModels, reason: attempt.reason };
        } catch (err) {
            if (err && err.name === 'AbortError') {
                lastFallbackReason = `Timeout su ${modelId} (> 15s)`;
                continue;
            }
            return { ok: false, models: exposedModels, reason: 'Errore di rete o connessione bloccata' };
        }
    }

    return {
        ok: false,
        models: exposedModels,
        reason: lastFallbackReason || 'HTTP 503: Nessun modello Gemini disponibile ha risposto'
    };
}

async function recognizeWithGeminiVision(
    strokes,
    { apiKey, modelId = '', contextTitle = '', contextLobe = '', outputMode = 'text', onModelResolved = null }
) {
    const cleanKey = String(apiKey || '').trim();
    if (!cleanKey) {
        const e = new Error('Chiave API non configurata');
        e.userReason = 'Chiave API non configurata';
        throw e;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        const e = new Error('Dispositivo offline');
        e.userReason = 'Dispositivo offline';
        throw e;
    }

    const canvas = rasterizeStrokesForOCR(strokes, {
        inkColor: '#0f172a',
        includeHighlighters: true,
        binarize: false
    });
    if (!canvas) {
        return { text: '', confidence: 0, engine: 'ai-vision', fallbackUsed: false, outputMode };
    }

    const dataUrl = canvas.toDataURL('image/png');
    const base64Data = dataUrl.split(',')[1];
    const promptText = buildGeminiOcrPrompt({ contextTitle, contextLobe, outputMode });

    const contents = [{
        parts: [
            { text: promptText },
            {
                inline_data: {
                    mime_type: 'image/png',
                    data: base64Data
                }
            }
        ]
    }];

    const savedPreferredModel = sanitizeGeminiModelId(modelId);
    let candidates = [];
    let discoveredFresh = false;

    if (savedPreferredModel) {
        // Vai diretto sul modello salvato in ThalamDB senza rifare discovery
        candidates = [savedPreferredModel];
        if (geminiModelCache.apiKey === cleanKey && geminiModelCache.candidates.length > 0) {
            for (const c of geminiModelCache.candidates) {
                if (c !== savedPreferredModel) candidates.push(c);
            }
        }
    } else {
        const startedFromCache = geminiModelCache.apiKey === cleanKey && geminiModelCache.candidates.length > 0;
        candidates = await discoverVisionModels(cleanKey, false);
        discoveredFresh = !startedFromCache;
    }

    const triedModels = new Set();
    let lastFallbackReason = '';

    while (triedModels.size < GEMINI_MAX_FALLBACK_CANDIDATES) {
        const nextModel = candidates.find((id) => !triedModels.has(id));
        if (!nextModel) {
            if (!discoveredFresh) {
                discoveredFresh = true;
                resetGeminiModelCache(cleanKey);
                candidates = await discoverVisionModels(cleanKey, true);
                continue;
            }
            break;
        }

        triedModels.add(nextModel);

        try {
            const attempt = await postGeminiGenerateContent({
                modelId: nextModel,
                apiKey: cleanKey,
                contents,
                baseGenerationConfig: { temperature: 0.1 },
                timeoutMs: GEMINI_OCR_TIMEOUT_MS
            });

            if (!attempt.ok) {
                if (isRetryableCandidateStatus(attempt.status)) {
                    if (attempt.status === 404) {
                        markGeminiModelFailed404(cleanKey, nextModel);
                    }
                    lastFallbackReason = attempt.reason;
                    continue;
                }
                const e = new Error(attempt.reason);
                e.status = attempt.status;
                e.userReason = attempt.reason;
                throw e;
            }

            markGeminiModelWorking(cleanKey, nextModel);
            if (typeof onModelResolved === 'function') {
                try { onModelResolved(nextModel); } catch {}
            }

            const payload = await attempt.res.json();
            const parts = payload?.candidates?.[0]?.content?.parts || [];
            const rawOut = parts.map((p) => p.text || '').join('').trim();
            const text = cleanAiVisionText(rawOut);
            return {
                text,
                confidence: text ? 98 : 0,
                engine: 'ai-vision',
                model: nextModel,
                fallbackUsed: false,
                outputMode
            };
        } catch (err) {
            if (err && err.name === 'AbortError') {
                lastFallbackReason = `Timeout OCR su ${nextModel} (> 25s)`;
                continue;
            }
            throw err;
        }
    }

    const finalReason = lastFallbackReason || 'HTTP 503: Nessun modello Gemini disponibile ha risposto';
    const finalErr = new Error(finalReason);
    finalErr.userReason = finalReason;
    throw finalErr;
}

// ----------------------------------------------------------------------------
// 5. RICONOSCIMENTO MULTI-PASS LOCALE OFFLINE (recognizeLineSmart)
// ----------------------------------------------------------------------------
function computeReadabilityScore(text, confidence) {
    if (!text) return -10;
    const alphaNum = (text.match(/[A-Za-zÀ-ÖØ-öø-ÿ0-9]/g) || []).length;
    const total = text.replace(/\s+/g, '').length || 1;
    const alphaRatio = alphaNum / total;
    return confidence + alphaRatio * 18 + Math.min(10, text.length * 0.4);
}

function isDirtyLineResult(text) {
    if (!text) return true;
    const compact = text.replace(/\s+/g, '');
    if (!compact) return true;
    const alphaNum = (compact.match(/[A-Za-zÀ-ÖØ-öø-ÿ0-9]/g) || []).length;
    return alphaNum / compact.length < 0.65;
}

export async function recognizeLineSmart(worker, canvas, lineMeta = { width: 200, height: 40 }) {
    const runPassOnCanvas = async (targetCanvas, psm) => {
        await worker.setParameters({
            tessedit_pageseg_mode: psm,
            preserve_interword_spaces: '1',
            user_defined_dpi: '300'
        }).catch(() => {});
        const res = await worker.recognize(targetCanvas);
        const text = postProcessItalianOCR(res?.data?.text || '');
        const confidence = Math.max(0, Math.min(100, Number(res?.data?.confidence) || 0));
        return { text, confidence, psm };
    };

    // Pass 1: PSM 7 (Single Text Line) standard
    const first = await runPassOnCanvas(canvas, '7');
    let best = first;
    let bestScore = computeReadabilityScore(first.text, first.confidence);

    if (first.confidence >= 72 && first.text && !isDirtyLineResult(first.text)) {
        return first;
    }

    // Pass 2: se confidenza < 72 (o risultato sporco) -> PSM 7 con tratto fine 3.0px
    const preparedStrokes = Array.isArray(lineMeta?.preparedStrokes) ? lineMeta.preparedStrokes : null;
    if (preparedStrokes && preparedStrokes.length > 0) {
        const fineCanvas = rasterizeLineForOCR(preparedStrokes, { strokePx: 3.0 });
        if (fineCanvas) {
            const finePass = await runPassOnCanvas(fineCanvas, '7');
            const fineScore = computeReadabilityScore(finePass.text, finePass.confidence);
            if (fineScore > bestScore) {
                best = { ...finePass, psm: '7-fine' };
                bestScore = fineScore;
            }
        }
    }

    if (best.confidence >= 72 && best.text && !isDirtyLineResult(best.text)) {
        return best;
    }

    // Pass 3: PSM 8 singola parola se la riga ha gap netti tra parole (o parola singola compatta)
    const wordClusters = Array.isArray(lineMeta?.wordClusters) ? lineMeta.wordClusters : [];
    const hasClearWordGaps = Boolean(lineMeta?.hasClearWordGaps) && wordClusters.length >= 2;

    if (hasClearWordGaps) {
        const words = [];
        let confWeighted = 0;
        let charCount = 0;

        for (const clusterStrokes of wordClusters) {
            const wordCanvas = rasterizeLineForOCR(clusterStrokes);
            if (!wordCanvas) continue;
            const wRes = await runPassOnCanvas(wordCanvas, '8');
            if (wRes.text) {
                words.push(wRes.text);
                confWeighted += wRes.confidence * wRes.text.length;
                charCount += wRes.text.length;
            }
        }

        const joinedText = postProcessItalianOCR(words.join(' '));
        const joinedConf = charCount > 0 ? Math.round(confWeighted / charCount) : 0;
        const wordPass = { text: joinedText, confidence: joinedConf, psm: '8-words' };
        const wordScore = computeReadabilityScore(wordPass.text, wordPass.confidence);
        if (wordScore > bestScore) {
            best = wordPass;
            bestScore = wordScore;
        }
    } else {
        const aspect = (lineMeta?.width || 1) / Math.max(1, lineMeta?.height || 1);
        const fallbackPsm = aspect < 3.5 ? '8' : '6';
        const fallbackPass = await runPassOnCanvas(canvas, fallbackPsm);
        const fallbackScore = computeReadabilityScore(fallbackPass.text, fallbackPass.confidence);
        if (fallbackScore > bestScore) {
            best = fallbackPass;
            bestScore = fallbackScore;
        }
    }

    return best;
}

async function recognizeWithLocalVectorTesseract(strokes, onProgress = null, outputMode = 'text') {
    const lines = segmentStrokesIntoLines(strokes);
    if (lines.length === 0) {
        return { text: '', confidence: 0, engine: 'local', fallbackUsed: false, outputMode };
    }

    activeProgressCallback = onProgress;
    try {
        const worker = await getPersistentWorker();
        const recognizedLines = [];
        let weightedConfSum = 0;
        let totalChars = 0;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const deskewed = deskewLineStrokes(line);
            const deslanted = deslantLineStrokes(deskewed);
            const { strokes: preparedStrokes, wordClusters, hasClearWordGaps } = expandLineWordGaps(deslanted, 0.18);
            const canvas = rasterizeLineForOCR(preparedStrokes);
            if (!canvas) continue;

            const best = await recognizeLineSmart(worker, canvas, {
                ...line,
                preparedStrokes,
                wordClusters,
                hasClearWordGaps
            });
            if (best.text) {
                recognizedLines.push(best.text);
                weightedConfSum += best.confidence * best.text.length;
                totalChars += best.text.length;
            }
        }

        const text = postProcessItalianOCR(recognizedLines.join('\n'));
        const confidence = totalChars > 0 ? Math.round(weightedConfSum / totalChars) : 0;
        return { text, confidence, engine: 'local', fallbackUsed: false, outputMode };
    } finally {
        activeProgressCallback = null;
    }
}

// ----------------------------------------------------------------------------
// 6. ENTRY POINT UNIFICATO (DUAL-MODE: AI VISION CONTESTUALE + FALLBACK LOCALE)
// ----------------------------------------------------------------------------
export async function recognizeHandwriting(strokes, onProgressOrOptions = null, extraOptions = null) {
    let onProgress = null;
    let opts = {};

    if (typeof onProgressOrOptions === 'function') {
        onProgress = onProgressOrOptions;
        opts = extraOptions || {};
    } else if (onProgressOrOptions && typeof onProgressOrOptions === 'object') {
        opts = onProgressOrOptions;
        onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    }

    const apiKey = String(opts.apiKey || '').trim();
    const modelId = String(opts.modelId || '').trim();
    const useAiVision = Boolean(opts.useAiVision);
    const forceEngine = opts.forceEngine || 'auto'; // 'auto' | 'local' | 'ai-vision'
    const contextTitle = String(opts.contextTitle || '').trim();
    const contextLobe = String(opts.contextLobe || '').trim();
    const outputMode = ['text', 'schema', 'formulas'].includes(opts.outputMode) ? opts.outputMode : 'text';
    const onModelResolved = typeof opts.onModelResolved === 'function' ? opts.onModelResolved : null;
    const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;

    const shouldTryAi =
        forceEngine === 'ai-vision'
            ? Boolean(apiKey)
            : (forceEngine !== 'local' && Boolean(apiKey) && useAiVision);

    if (shouldTryAi) {
        if (!isOnline) {
            const localRes = await recognizeWithLocalVectorTesseract(strokes, onProgress, outputMode);
            return {
                ...localRes,
                fallbackUsed: true,
                fallbackReason: 'Dispositivo offline'
            };
        }
        try {
            return await recognizeWithGeminiVision(strokes, {
                apiKey,
                modelId,
                contextTitle,
                contextLobe,
                outputMode,
                onModelResolved
            });
        } catch (aiErr) {
            console.warn('AI Vision OCR non disponibile, fallback su Tesseract locale:', aiErr);
            const reason = aiErr?.userReason || aiErr?.message || 'Errore di rete';
            const localRes = await recognizeWithLocalVectorTesseract(strokes, onProgress, outputMode);
            return {
                ...localRes,
                fallbackUsed: true,
                fallbackReason: reason
            };
        }
    }

    return recognizeWithLocalVectorTesseract(strokes, onProgress, outputMode);
}
