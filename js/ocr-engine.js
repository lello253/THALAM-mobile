// ============================================================================
// THALAM // MOTORE OCR LOCALE SCRITTURA A MANO -> TESTO (TESSERACT.JS v5)
// ============================================================================

import { finalizeStrokeBounds, renderStrokeToContext } from './ink-engine.js';

const TESSERACT_CDN_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

let scriptLoadPromise = null;
let workerInstance = null;
let workerInitPromise = null;
let activeProgressCallback = null;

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

        try {
            const w = await Tesseract.createWorker('ita', 1, { logger });
            await w.setParameters({
                preserve_interword_spaces: '1'
            }).catch(() => {});
            workerInstance = w;
            return w;
        } catch (itaErr) {
            // Fallback offline/rete a 'eng' se 'ita' non è ancora in cache
            try {
                const wEng = await Tesseract.createWorker('eng', 1, { logger });
                await wEng.setParameters({
                    preserve_interword_spaces: '1'
                }).catch(() => {});
                workerInstance = wEng;
                return wEng;
            } catch {
                workerInitPromise = null;
                throw itaErr;
            }
        }
    })();

    return workerInitPromise;
}

function applySoftBinarization(ctx, width, height) {
    const imgData = ctx.getImageData(0, 0, width, height);
    const data = imgData.data;
    for (let i = 0; i < data.length; i += 4) {
        const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        let out;
        if (lum <= 145) {
            out = 0;
        } else if (lum >= 218) {
            out = 255;
        } else {
            // Transizione morbida per preservare anti-aliasing naturale dei tratti
            out = Math.round(((lum - 145) / (218 - 145)) * 255);
        }
        data[i] = out;
        data[i + 1] = out;
        data[i + 2] = out;
        data[i + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
}

/**
 * Pre-processing ottimizzato per scrittura a mano:
 * sfondo bianco puro, padding 64px, scala normalizzata (altezza utile ~240-420px),
 * inchiostro nero pieno (>= 3.5px raster) e binarizzazione morbida.
 */
export function rasterizeStrokesForOCR(strokes) {
    if (!Array.isArray(strokes) || strokes.length === 0) return null;

    const penStrokes = strokes.filter((s) => !s.isHighlighter && s.points && s.points.length > 0);
    const sourceStrokes = penStrokes.length > 0
        ? penStrokes
        : strokes.filter((s) => s.points && s.points.length > 0);

    if (sourceStrokes.length === 0) return null;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of sourceStrokes) {
        if (s.minX === undefined) finalizeStrokeBounds(s);
        if (s.minX < minX) minX = s.minX;
        if (s.minY < minY) minY = s.minY;
        if (s.maxX > maxX) maxX = s.maxX;
        if (s.maxY > maxY) maxY = s.maxY;
    }

    const rawW = Math.max(16, maxX - minX);
    const rawH = Math.max(16, maxY - minY);

    // Calibra la scala per ottenere un'altezza blocco ideale (240px - 420px)
    let scale = 2.8;
    if (rawH < 110) {
        scale = Math.min(3.5, Math.max(2.5, 290 / rawH));
    } else if (rawH <= 180) {
        scale = Math.min(3.0, 340 / rawH);
    } else if (rawH > 420) {
        scale = Math.max(1.0, 420 / rawH);
    } else {
        scale = Math.min(2.2, 380 / rawH);
    }

    // Limite larghezza massima per velocità di inferenza su tablet
    if (rawW * scale > 2100) {
        scale = Math.max(0.85, 2100 / rawW);
    }

    const padding = 64;
    const canvasW = Math.ceil(rawW * scale) + padding * 2;
    const canvasH = Math.ceil(rawH * scale) + padding * 2;

    const canvas = document.createElement('canvas');
    canvas.width = canvasW;
    canvas.height = canvasH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    // Sfondo bianco puro
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvasW, canvasH);

    const ocrTransform = (wx, wy) => ({
        x: (wx - minX) * scale + padding,
        y: (wy - minY) * scale + padding
    });

    // Garantisce spessore minimo leggibile >= 3.5px nello spazio raster
    const minWorldSize = 3.6 / scale;

    for (const s of sourceStrokes) {
        const normalizedStroke = {
            points: s.points,
            color: '#000000',
            size: Math.max(s.size || 2.2, minWorldSize),
            isHighlighter: false,
            isSnapped: Boolean(s.isSnapped)
        };
        renderStrokeToContext(ctx, normalizedStroke, ocrTransform, scale, 'paper', {
            forPdf: false,
            useCache: false
        });
    }

    applySoftBinarization(ctx, canvasW, canvasH);
    return canvas;
}

export function cleanRecognizedText(rawText) {
    if (!rawText) return '';
    const lines = String(rawText)
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim());

    const cleaned = [];
    for (const line of lines) {
        if (!line) {
            if (cleaned.length > 0 && cleaned[cleaned.length - 1] !== '') {
                cleaned.push('');
            }
            continue;
        }
        // Scarta righe spurie di solo rumore (es. singolo pipe/apostrofo isolato)
        if (/^[|`~_.,'"-]+$/.test(line) && line.length <= 2) continue;
        cleaned.push(line);
    }

    while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') {
        cleaned.pop();
    }
    return cleaned.join('\n').trim();
}

export async function recognizeHandwriting(strokes, onProgress = null) {
    const canvas = rasterizeStrokesForOCR(strokes);
    if (!canvas) {
        return { text: '', confidence: 0 };
    }

    activeProgressCallback = onProgress;
    try {
        const worker = await getPersistentWorker();
        const result = await worker.recognize(canvas);
        const text = cleanRecognizedText(result?.data?.text || '');
        const confidence = Math.round(result?.data?.confidence || 0);
        return { text, confidence };
    } finally {
        activeProgressCallback = null;
    }
}
