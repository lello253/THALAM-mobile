// ============================================================================
// THALAM // MOTORE OCR EVOLUTO (PIPELINE VETTORIALE MULTI-RIGA + AI VISION)
// ============================================================================

import { finalizeStrokeBounds, renderStrokeToContext } from './ink-engine.js';

const TESSERACT_CDN_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
const TESSDATA_BEST_PATH = 'https://tessdata.projectnaptha.com/4.0.0_best';
const GEMINI_VISION_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';
const GEMINI_TIMEOUT_MS = 10000;

const GEMINI_OCR_PROMPT =
    "Trascrivi fedelmente in testo semplice solo ciò che è scritto a mano nell'immagine (lingua principale italiano). " +
    'Mantieni a capo, elenchi puntati e formule matematiche/simboli. Non aggiungere spiegazioni, virgolette o markdown extra.';

let scriptLoadPromise = null;
let workerInstance = null;
let workerInitPromise = null;
let activeProgressCallback = null;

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
    const pts = stroke.points || [];
    for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minX)) {
        return { stroke, minX: 0, minY: 0, maxX: 0, maxY: 0, w: 0, h: 0, cx: 0, cy: 0 };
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
        cy: (minY + maxY) * 0.5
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
    // Usa il 60° percentile come altezza di riferimento per evitare che puntini/accenti schiaccino la mediana
    const refIdx = Math.min(allHeights.length - 1, Math.floor(allHeights.length * 0.6));
    const refHeight = Math.max(10, allHeights[refIdx] || 24);

    // Distingue i tratti corpo principale da puntini su i/j e accenti brevi
    const mainItems = [];
    const diacritics = [];
    for (const m of metrics) {
        const isSmallMark = m.h < refHeight * 0.42 && m.w < refHeight * 0.58;
        if (isSmallMark) diacritics.push(m);
        else mainItems.push(m);
    }

    // Se tutti i tratti sono minuscoli (es. punteggiatura isolata), raggruppali normalmente
    const baseItems = mainItems.length > 0 ? mainItems : metrics;
    const orphanMarks = mainItems.length > 0 ? diacritics : [];
    const medianBodyH = Math.max(10, computeMedian(baseItems.map((m) => m.h)));

    // Ordina dall'alto al basso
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
            const updated = finalizeLineMeta(bestLine.items);
            Object.assign(bestLine, updated);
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

            // Privilegia la riga immediatamente sotto il puntino/accento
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

    // Ordina le righe dall'alto al basso e i tratti di ogni riga da sinistra a destra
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

function applyCrispBinarization(ctx, width, height) {
    const imgData = ctx.getImageData(0, 0, width, height);
    const data = imgData.data;
    for (let i = 0; i < data.length; i += 4) {
        const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        const out = lum < 178 ? 0 : 255;
        data[i] = out;
        data[i + 1] = out;
        data[i + 2] = out;
        data[i + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
}

/**
 * Rasterizza una singola riga vettoriale con target altezza 72px (~300 DPI),
 * padding 44px, spessore uniforme 4.5-5.5px e binarizzazione ad alto contrasto.
 */
export function rasterizeLineForOCR(lineStrokes) {
    if (!Array.isArray(lineStrokes) || lineStrokes.length === 0) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const s of lineStrokes) {
        const pts = s.points || [];
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
        }
    }
    if (!Number.isFinite(minX)) return null;

    const rawW = Math.max(8, maxX - minX);
    const rawH = Math.max(8, maxY - minY);

    // Scala altezza utile della riga al target ottimale di 72px
    const targetH = 72;
    let scale = Math.max(0.55, Math.min(6.0, targetH / rawH));
    if (rawW * scale > 2400) {
        scale = Math.max(0.5, 2400 / rawW);
    }

    const padding = 44;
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

    // Spessore uniforme ~4.8px (range 4.5–5.5px) proporzionale all'altezza target
    const renderedH = rawH * scale;
    const targetRasterStrokePx = Math.max(4.5, Math.min(5.5, renderedH * 0.068));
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

    applyCrispBinarization(ctx, canvasW, canvasH);
    return canvas;
}

/**
 * Rasterizza l'intera selezione in un'immagine pulita ad alta risoluzione
 * (usata da AI Vision e compatibile con eventuali chiamate dirette).
 */
export function rasterizeStrokesForOCR(strokes, { inkColor = '#0f172a', binarize = false } = {}) {
    const sourceStrokes = filterTextStrokes(strokes);
    if (sourceStrokes.length === 0) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of sourceStrokes) {
        if (s.minX === undefined) finalizeStrokeBounds(s);
        if (s.minX < minX) minX = s.minX;
        if (s.minY < minY) minY = s.minY;
        if (s.maxX > maxX) maxX = s.maxX;
        if (s.maxY > maxY) maxY = s.maxY;
    }

    const rawW = Math.max(16, maxX - minX);
    const rawH = Math.max(16, maxY - minY);

    let scale = 2.6;
    const maxDim = Math.max(rawW, rawH);
    if (maxDim < 220) {
        scale = Math.min(4.0, 680 / maxDim);
    } else if (maxDim * scale > 1600) {
        scale = Math.max(1.0, 1600 / maxDim);
    }

    const padding = 56;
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

    const minWorldSize = 3.2 / scale;
    for (const s of sourceStrokes) {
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
        applyCrispBinarization(ctx, canvasW, canvasH);
    }
    return canvas;
}

// ----------------------------------------------------------------------------
// 3. PULIZIA TESTO RICONOSCIUTO (OTTIMIZZATA PER L'ITALIANO)
// ----------------------------------------------------------------------------
export function cleanRecognizedText(rawText) {
    if (!rawText) return '';
    const rawLines = String(rawText).replace(/\r\n/g, '\n').split('\n');
    const cleaned = [];

    for (const raw of rawLines) {
        const wasBlank = !raw.trim();
        if (wasBlank) {
            if (cleaned.length > 0 && cleaned[cleaned.length - 1] !== '') {
                cleaned.push('');
            }
            continue;
        }

        const line = raw
            // Pipe in mezzo a parola spesso corrisponde a 'l' o 'i'
            .replace(/([A-Za-zÀ-ÖØ-öø-ÿ])\|([A-Za-zÀ-ÖØ-öø-ÿ])/g, '$1l$2')
            // Pipe iniziale prima di una lettera minuscola
            .replace(/(^|\s)\|([a-zà-öø-ÿ])/g, '$1l$2')
            // Pipe isolato tra spazi
            .replace(/(^|\s)\|(?=\s|$)/g, '$1')
            // Artefatti isolati ai margini
            .replace(/^[~`_\\]+\s*/, '')
            .replace(/\s*[~`_\\]+$/, '')
            .replace(/[ \t]{2,}/g, ' ')
            .trim();

        // Se la riga non era vuota ma conteneva solo artefatti/rumore, scartala senza creare righe vuote
        if (!line) continue;
        if (/^[|`~_.,'"\\-]+$/.test(line) && line.length <= 2) continue;
        cleaned.push(line);
    }

    while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') {
        cleaned.pop();
    }
    return cleaned.join('\n').trim();
}

function cleanAiVisionText(rawText) {
    if (!rawText) return '';
    let txt = String(rawText).replace(/\r\n/g, '\n').trim();
    // Rimuove eventuali blocchi markdown ``` ... ``` se presenti
    const fenced = txt.match(/^```(?:\w+)?\n([\s\S]*?)\n```$/);
    if (fenced) txt = fenced[1].trim();
    return txt;
}

// ----------------------------------------------------------------------------
// 4. MOTORE AI VISION OPZIONALE (GEMINI 2.5 FLASH)
// ----------------------------------------------------------------------------
async function recognizeWithGeminiVision(strokes, apiKey) {
    const cleanKey = String(apiKey || '').trim();
    if (!cleanKey) throw new Error('API key Gemini non configurata.');
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new Error('Dispositivo offline.');
    }

    const canvas = rasterizeStrokesForOCR(strokes, { inkColor: '#0f172a', binarize: false });
    if (!canvas) {
        return { text: '', confidence: 0, engine: 'ai-vision', fallbackUsed: false };
    }

    const dataUrl = canvas.toDataURL('image/png');
    const base64Data = dataUrl.split(',')[1];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

    try {
        const res = await fetch(`${GEMINI_VISION_URL}?key=${encodeURIComponent(cleanKey)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
                contents: [{
                    parts: [
                        { text: GEMINI_OCR_PROMPT },
                        {
                            inline_data: {
                                mime_type: 'image/png',
                                data: base64Data
                            }
                        }
                    ]
                }],
                generationConfig: {
                    temperature: 0.1
                }
            })
        });

        if (!res.ok) {
            throw new Error(`Gemini Vision HTTP ${res.status}`);
        }

        const payload = await res.json();
        const parts = payload?.candidates?.[0]?.content?.parts || [];
        const rawOut = parts.map((p) => p.text || '').join('').trim();
        const text = cleanAiVisionText(rawOut);
        return {
            text,
            confidence: text ? 98 : 0,
            engine: 'ai-vision',
            fallbackUsed: false
        };
    } finally {
        clearTimeout(timer);
    }
}

// ----------------------------------------------------------------------------
// 5. PIPELINE TESSERACT OFFLINE RIGA PER RIGA
// ----------------------------------------------------------------------------
async function recognizeWithLocalVectorTesseract(strokes, onProgress = null) {
    const lines = segmentStrokesIntoLines(strokes);
    if (lines.length === 0) {
        return { text: '', confidence: 0, engine: 'local', fallbackUsed: false };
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

            // PSM 7 (Single Line) per righe normali; PSM 6 se c'è un solo blocco molto alto multi-riga
            const isTallSingleBlock =
                lines.length === 1 &&
                line.height > 120 &&
                line.width / Math.max(1, line.height) < 2.2;
            const psm = isTallSingleBlock ? '6' : '7';

            await worker.setParameters({
                tessedit_pageseg_mode: psm,
                preserve_interword_spaces: '1',
                user_defined_dpi: '300'
            }).catch(() => {});

            const result = await worker.recognize(canvas);
            const lineText = cleanRecognizedText(result?.data?.text || '');
            if (lineText) {
                recognizedLines.push(lineText);
                const conf = Math.max(0, Math.min(100, Number(result?.data?.confidence) || 0));
                weightedConfSum += conf * lineText.length;
                totalChars += lineText.length;
            }
        }

        const text = cleanRecognizedText(recognizedLines.join('\n'));
        const confidence = totalChars > 0 ? Math.round(weightedConfSum / totalChars) : 0;
        return { text, confidence, engine: 'local', fallbackUsed: false };
    } finally {
        activeProgressCallback = null;
    }
}

// ----------------------------------------------------------------------------
// 6. ENTRY POINT UNIFICATO (DUAL-MODE: AI VISION + FALLBACK LOCALE OFFLINE)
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
    const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;

    const shouldTryAi =
        forceEngine === 'ai-vision'
            ? Boolean(apiKey)
            : (forceEngine !== 'local' && Boolean(apiKey) && useAiVision && isOnline);

    if (shouldTryAi) {
        try {
            return await recognizeWithGeminiVision(strokes, apiKey);
        } catch (aiErr) {
            console.warn('AI Vision OCR non disponibile, fallback su Tesseract locale:', aiErr);
            const localRes = await recognizeWithLocalVectorTesseract(strokes, onProgress);
            return {
                ...localRes,
                fallbackUsed: true,
                fallbackReason: aiErr && aiErr.name === 'AbortError' ? 'Timeout AI Vision' : 'Fallback locale'
            };
        }
    }

    return recognizeWithLocalVectorTesseract(strokes, onProgress);
}
