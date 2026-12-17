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
const GEMINI_TEST_MAX_ATTEMPTS = 2;
const GEMINI_OCR_MAX_404_ATTEMPTS = 5;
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
 * - spessore adattivo alla densità (3.8px–5.0px) per non chiudere e/a/o/m
 * - soglia adattiva Otsu morbida.
 */
export function rasterizeLineForOCR(lineStrokes) {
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
    const targetRasterStrokePx = 5.0 - densityT * 1.2; // [3.8px .. 5.0px]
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
 * - maxSide 1600px, sfondo bianco puro #ffffff, padding 56px
 * - include gli evidenziatori in giallo chiaro semitrasparente rgba(253, 224, 71, 0.35) sotto l'inchiostro #0f172a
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
    const padding = 56;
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

    // 1. Evidenziatori in giallo chiaro semitrasparente sotto il testo (se abilitati)
    for (const s of hlStrokes) {
        const pts = s.points;
        if (!pts || pts.length === 0) continue;
        ctx.save();
        ctx.strokeStyle = 'rgba(253, 224, 71, 0.35)';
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

    let modeInstruction;
    if (outputMode === 'schema') {
        modeInstruction =
            "Trascrivi gli appunti schematici scritti a mano nell'immagine (lingua principale italiano) " +
            'conservando fedelmente la struttura: usa punti elenco "• ", rientri con spazi e frecce "→" dove sono presenti collegamenti o relazioni. ' +
            'Se alcune parole sono evidenziate in giallo, trascrivile normalmente nel loro contesto. Non aggiungere commenti, virgolette o markdown extra.';
    } else if (outputMode === 'formulas') {
        modeInstruction =
            "Trascrivi fedelmente appunti, simboli ed equazioni scritti a mano nell'immagine (lingua principale italiano), " +
            'usando simboli matematici Unicode puliti e leggibili (α, β, γ, Δ, π, Ω, ≤, ≥, ≠, →, ∑, √, ², ³, ∞, ±, ×, ÷) ' +
            'senza blocchi LaTeX, virgolette o spiegazioni extra.';
    } else {
        modeInstruction =
            "Trascrivi fedelmente in testo semplice e paragrafi puliti solo ciò che è scritto a mano nell'immagine (lingua principale italiano). " +
            'Mantieni gli a capo logici. Non aggiungere spiegazioni, virgolette o markdown extra.';
    }

    if (cleanTitle || cleanLobe) {
        const ctxParts = [];
        if (cleanTitle) ctxParts.push(`titolo lavagna "${cleanTitle}"`);
        if (cleanLobe) ctxParts.push(`area/materia "${cleanLobe}"`);
        return `${modeInstruction} Contesto semantico per disambiguare termini tecnici o sigle: ${ctxParts.join(', ')}.`;
    }
    return modeInstruction;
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
    return String(modelId || '').toLowerCase().includes('2.5');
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

function scoreGeminiModelCandidate(modelId) {
    const low = modelId.toLowerCase();
    const isGemini = low.startsWith('gemini') || low.includes('gemini') ? 1 : 0;
    const isUnstable = /(?:^|-)(?:preview|exp|alpha|beta)(?:-|$)/.test(low) || low.includes('preview') || low.includes('exp');
    const isPro = /(?:^|-)pro(?:-|$)/.test(low) || low.includes('2.5-pro');
    const isFlash = low.includes('flash');
    const isLite = low.includes('lite');
    const isSpecialized = /customtools|computer-use|deep-research|tuning/.test(low);

    // Priorità esplicita:
    // 5: gemini-2.5-flash (stabile)
    // 4: gemini-2.5-flash-lite (stabile)
    // 3: gemini-2.0-flash (stabile)
    // 2: altri gemini-*-flash stabili (versione decrescente)
    // 1: preview / exp / pro / altri solo come ultimo ripiego
    let tier = 1;
    if (low === 'gemini-2.5-flash') {
        tier = 5;
    } else if (low === 'gemini-2.5-flash-lite') {
        tier = 4;
    } else if (low === 'gemini-2.0-flash') {
        tier = 3;
    } else if (isGemini && isFlash && !isUnstable && !isPro && !isSpecialized) {
        tier = 2;
    }

    const verMatch = low.match(/gemini-(\d+(?:\.\d+)?)/);
    let versionNum = 0;
    if (verMatch) {
        versionNum = parseFloat(verMatch[1]) || 0;
    } else if (low.includes('latest')) {
        versionNum = 0.5;
    }

    // Sub-ordinamento all'interno di tier 2 e tier 1
    let subRank = 0;
    if (tier === 2) {
        // Flash standard prima di flash-lite a parità di versione, base prima di -001/-latest
        subRank = (isLite ? 0 : 10) + (/-\d{3}$/.test(low) || low.includes('latest') ? 0 : 2);
    } else if (tier === 1) {
        // Ultimo ripiego: flash preview prima di pro, pro prima di exp/specialized
        if (isFlash && !isPro && !isSpecialized) subRank = isUnstable ? 4 : 5;
        else if (isPro && !isUnstable && !isSpecialized) subRank = 3;
        else if (isPro && !isSpecialized) subRank = 2;
        else if (!isSpecialized) subRank = 1;
        else subRank = 0;
    }

    return { isGemini, tier, versionNum, subRank };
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
        if (sb.tier !== sa.tier) return sb.tier - sa.tier;
        if (sb.versionNum !== sa.versionNum) return sb.versionNum - sa.versionNum;
        if (sb.subRank !== sa.subRank) return sb.subRank - sa.subRank;
        return b.localeCompare(a, undefined, { numeric: true });
    });
}

/**
 * Scopre dinamicamente i modelli Gemini Vision compatibili con `generateContent`
 * per l'API key fornita, dando priorità netta ai modelli Flash stabili e veloci
 * e mantenendo una cache di sessione invalidata su cambio chiave o errore 404.
 */
export async function discoverBestVisionModel(apiKey, forceRefresh = false) {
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

export async function testGeminiApiKey(apiKey, { onStatus = null } = {}) {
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

    let candidates;
    try {
        candidates = await discoverBestVisionModel(cleanKey, true);
    } catch (err) {
        const reason = err?.userReason || (err?.name === 'AbortError'
            ? 'Timeout scoperta modelli (> 12s)'
            : 'Errore di rete o connessione bloccata');
        return { ok: false, reason };
    }

    const maxAttempts = Math.min(candidates.length, GEMINI_TEST_MAX_ATTEMPTS);
    let last404Reason = '';

    for (let i = 0; i < maxAttempts; i++) {
        const modelId = candidates[i];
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
                    latencyMs: attempt.elapsedMs,
                    message: `Connessa (${modelId} · ${attempt.elapsedMs}ms)`
                };
            }

            if (attempt.status === 404) {
                markGeminiModelFailed404(cleanKey, modelId);
                last404Reason = attempt.reason;
                continue;
            }
            return { ok: false, reason: attempt.reason };
        } catch (err) {
            if (err && err.name === 'AbortError') {
                return { ok: false, reason: `Timeout su ${modelId} (> 15s)` };
            }
            return { ok: false, reason: 'Errore di rete o connessione bloccata' };
        }
    }

    return {
        ok: false,
        reason: last404Reason || 'HTTP 404: Nessun modello Gemini disponibile ha risposto'
    };
}

async function recognizeWithGeminiVision(strokes, { apiKey, contextTitle = '', contextLobe = '', outputMode = 'text' }) {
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

    const startedFromCache = geminiModelCache.apiKey === cleanKey && geminiModelCache.candidates.length > 0;
    let candidates = await discoverBestVisionModel(cleanKey, false);
    let refreshedAfter404 = !startedFromCache;
    const triedModels = new Set();
    let last404Reason = '';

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

    while (triedModels.size < GEMINI_OCR_MAX_404_ATTEMPTS) {
        const nextModel = candidates.find((id) => !triedModels.has(id));
        if (!nextModel) {
            if (!refreshedAfter404) {
                refreshedAfter404 = true;
                resetGeminiModelCache(cleanKey);
                candidates = await discoverBestVisionModel(cleanKey, true);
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
                if (attempt.status === 404) {
                    markGeminiModelFailed404(cleanKey, nextModel);
                    last404Reason = attempt.reason;
                    continue;
                }
                const e = new Error(attempt.reason);
                e.status = attempt.status;
                e.userReason = attempt.reason;
                throw e;
            }

            markGeminiModelWorking(cleanKey, nextModel);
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
                const te = new Error(`Timeout OCR su ${nextModel} (> 25s)`);
                te.userReason = `Timeout OCR su ${nextModel} (> 25s)`;
                throw te;
            }
            throw err;
        }
    }

    const finalReason = last404Reason || 'HTTP 404: Nessun modello Gemini disponibile ha risposto';
    const finalErr = new Error(finalReason);
    finalErr.userReason = finalReason;
    throw finalErr;
}

// ----------------------------------------------------------------------------
// 5. RICONOSCIMENTO MULTI-PASS LOCALE (recognizeLineSmart)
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
    const runPass = async (psm) => {
        await worker.setParameters({
            tessedit_pageseg_mode: psm,
            preserve_interword_spaces: '1',
            user_defined_dpi: '300'
        }).catch(() => {});
        const res = await worker.recognize(canvas);
        const text = postProcessItalianOCR(res?.data?.text || '');
        const confidence = Math.max(0, Math.min(100, Number(res?.data?.confidence) || 0));
        return { text, confidence, psm };
    };

    // Pass 1: Single Text Line (PSM 7)
    const first = await runPass('7');
    if (first.confidence >= 68 && first.text && !isDirtyLineResult(first.text)) {
        return first;
    }

    // Pass 2: se riga corta -> PSM 8 (Single Word), altrimenti -> PSM 6 (Uniform Block)
    const aspect = (lineMeta?.width || 1) / Math.max(1, lineMeta?.height || 1);
    const secondPsm = aspect < 3.5 ? '8' : '6';
    const second = await runPass(secondPsm);

    const score1 = computeReadabilityScore(first.text, first.confidence);
    const score2 = computeReadabilityScore(second.text, second.confidence);
    return score2 > score1 ? second : first;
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
            const canvas = rasterizeLineForOCR(deskewed);
            if (!canvas) continue;

            const best = await recognizeLineSmart(worker, canvas, line);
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
    const useAiVision = Boolean(opts.useAiVision);
    const forceEngine = opts.forceEngine || 'auto'; // 'auto' | 'local' | 'ai-vision'
    const contextTitle = String(opts.contextTitle || '').trim();
    const contextLobe = String(opts.contextLobe || '').trim();
    const outputMode = ['text', 'schema', 'formulas'].includes(opts.outputMode) ? opts.outputMode : 'text';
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
                contextTitle,
                contextLobe,
                outputMode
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
