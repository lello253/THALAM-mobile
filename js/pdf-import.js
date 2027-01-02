// ============================================================================
// THALAM // IMPORTAZIONE LAVAGNE DA FILE PDF (VETTORIALE + RASTER TRASPARENTE)
// Zero-bundler ES Module — compatibile con Capacitor Android WebView & Web PWA
// ============================================================================

import { finalizeStrokeBounds } from './ink-engine.js';

let _pdfjsPromise = null;

// Costanti DrawOPS usate internamente da pdfjs-dist v6 in constructPath
const DRAW_OP_MOVE_TO = 0;
const DRAW_OP_LINE_TO = 1;
const DRAW_OP_CURVE_TO = 2;
const DRAW_OP_QUAD_CURVE_TO = 3;
const DRAW_OP_CLOSE_PATH = 4;

async function loadPdfJs() {
    if (!_pdfjsPromise) {
        _pdfjsPromise = import('./vendor/pdf.min.mjs').then((lib) => {
            if (lib && lib.GlobalWorkerOptions) {
                lib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;
            }
            return lib;
        }).catch((err) => {
            _pdfjsPromise = null;
            throw err;
        });
    }
    return _pdfjsPromise;
}

/**
 * Usa sempre image/png per immagini con sfondo trasparente: su alcune Android WebView
 * image/webp da canvas può perdere o premoltiplicare male il canale alpha,
 * mentre PNG garantisce trasparenza lossless al 100% e comprime benissimo le aree vuote (0,0,0,0).
 */
function encodeCanvasTransparentPng(canvas) {
    return { dataUrl: canvas.toDataURL('image/png'), mime: 'image/png' };
}

function estimateBase64Bytes(dataUrl) {
    if (!dataUrl) return 0;
    const idx = dataUrl.indexOf(',');
    if (idx === -1) return 0;
    return Math.ceil((dataUrl.length - idx - 1) * 0.75);
}

function clamp(v, min, max) {
    return v < min ? min : (v > max ? max : v);
}

// ----------------------------------------------------------------------------
// PARSING INTERVALLI PAGINE ("1-5, 8, 10-12")
// ----------------------------------------------------------------------------
export function parsePageRangeExpression(rawExpr, totalPages) {
    const max = Math.max(0, Math.floor(Number(totalPages) || 0));
    const trimmed = String(rawExpr || '').trim();
    if (!trimmed || max <= 0) {
        return { pages: [], invalid: Boolean(trimmed) };
    }

    const parts = trimmed.split(/[,;\s]+/).filter(Boolean);
    const chosen = new Set();
    let invalid = false;

    for (const token of parts) {
        const singleMatch = /^(\d+)$/.exec(token);
        if (singleMatch) {
            const n = parseInt(singleMatch[1], 10);
            if (n >= 1 && n <= max) chosen.add(n);
            else invalid = true;
            continue;
        }
        const rangeMatch = /^(\d+)\s*[-–]\s*(\d+)$/.exec(token);
        if (rangeMatch) {
            let start = parseInt(rangeMatch[1], 10);
            let end = parseInt(rangeMatch[2], 10);
            if (start > end) [start, end] = [end, start];
            if (end < 1 || start > max) {
                invalid = true;
                continue;
            }
            const clampedStart = Math.max(1, start);
            const clampedEnd = Math.min(max, end);
            for (let p = clampedStart; p <= clampedEnd; p++) {
                chosen.add(p);
            }
            continue;
        }
        invalid = true;
    }

    return {
        pages: Array.from(chosen).sort((a, b) => a - b),
        invalid
    };
}

// ----------------------------------------------------------------------------
// APERTURA DOCUMENTO PDF, MINIATURE & ANTEPRIMA RIMOZIONE BIANCO LIVE
// ----------------------------------------------------------------------------
export async function openPdfDocument(file) {
    if (!file) throw new Error('Nessun file PDF selezionato.');
    const pdfjsLib = await loadPdfJs();
    const arrayBuffer = await file.arrayBuffer();
    const data = new Uint8Array(arrayBuffer);

    const loadingTask = pdfjsLib.getDocument({
        data,
        isEvalSupported: false,
        useSystemFonts: true
    });

    const pdfDoc = await loadingTask.promise;
    const fileName = file.name || 'Documento.pdf';
    const defaultTitle = fileName
        .replace(/\.pdf$/i, '')
        .replace(/[_]+/g, ' ')
        .trim()
        .slice(0, 80) || 'PDF_Importato';

    return {
        pdfDoc,
        pdfjsLib,
        numPages: pdfDoc.numPages || 0,
        fileName,
        defaultTitle,
        async cleanup() {
            try {
                if (typeof pdfDoc.destroy === 'function') await pdfDoc.destroy();
                else if (typeof loadingTask.destroy === 'function') await loadingTask.destroy();
            } catch {
                // ignore cleanup errors
            }
        }
    };
}

export async function renderPdfPageThumbnail(pdfDoc, pageNum, maxWidth = 120) {
    const page = await pdfDoc.getPage(pageNum);
    try {
        const vp1 = page.getViewport({ scale: 1 });
        const scale = Math.max(0.12, Math.min(0.65, maxWidth / Math.max(1, vp1.width)));
        const viewport = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({ canvasContext: ctx, viewport }).promise;
        const dataUrl = canvas.toDataURL('image/jpeg', 0.62);
        canvas.width = 0;
        canvas.height = 0;
        return dataUrl;
    } finally {
        try { page.cleanup(); } catch {}
    }
}

/**
 * Rasterizza la pagina 1 in un ImageData grezzo riutilizzabile per l'anteprima
 * live dello slider "Soglia rimozione bianco" a 60fps senza ri-eseguire pdf.js.
 */
export async function capturePdfPageRawImageData(pdfDoc, pageNum = 1, maxWidth = 360) {
    const page = await pdfDoc.getPage(pageNum);
    try {
        const vp1 = page.getViewport({ scale: 1 });
        const scale = Math.max(0.25, Math.min(1.0, maxWidth / Math.max(1, vp1.width)));
        const viewport = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({ canvasContext: ctx, viewport }).promise;
        const rawImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        canvas.width = 0;
        canvas.height = 0;
        return rawImageData;
    } finally {
        try { page.cleanup(); } catch {}
    }
}

/**
 * Applica rimozione aggressiva ma pulita dello sfondo bianco/grigio chiaro/carta avorio
 * su un buffer ImageData RGBA, azzerando i pixel trasparenti (0,0,0,0) per evitare
 * aloni bianchi e ridurre drasticamente il peso del PNG trasparente.
 */
export function applyWhiteRemovalToImageData(srcImageData, {
    whiteThreshold = 220,
    adaptDarkInk = false,
    stripEdgeBorderPx = 3
} = {}) {
    const width = srcImageData.width;
    const height = srcImageData.height;
    const src = srcImageData.data;
    const out = new Uint8ClampedArray(src.length);

    const thr = clamp(Math.round(Number(whiteThreshold) || 220), 120, 252);
    const featherBand = 34;
    const softStart = Math.max(90, thr - featherBand);

    for (let y = 0; y < height; y++) {
        const isOuterEdge = stripEdgeBorderPx > 0 && (
            y < stripEdgeBorderPx || y >= height - stripEdgeBorderPx
        );
        const rowOff = y * width;

        for (let x = 0; x < width; x++) {
            const idx = (rowOff + x) * 4;
            const r = src[idx];
            const g = src[idx + 1];
            const b = src[idx + 2];
            const a = src[idx + 3];

            if (a < 8) {
                out[idx] = 0;
                out[idx + 1] = 0;
                out[idx + 2] = 0;
                out[idx + 3] = 0;
                continue;
            }

            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
            const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
            const chroma = maxC - minC;

            const onBorder = isOuterEdge || (
                stripEdgeBorderPx > 0 && (x < stripEdgeBorderPx || x >= width - stripEdgeBorderPx)
            );

            // Rimuove cornici/ombre leggere lungo il bordo esterno del foglio PDF
            if (onBorder && lum > 145 && chroma < 38) {
                out[idx] = 0;
                out[idx + 1] = 0;
                out[idx + 2] = 0;
                out[idx + 3] = 0;
                continue;
            }

            // Rimuove sfondo bianco, grigio chiarissimo e carta leggermente avorio/giallina/azzurrina
            const isBrightBackground =
                (lum >= thr && chroma < 56) ||
                (minC >= thr - 6) ||
                (lum >= Math.min(250, thr + 12) && chroma < 78);

            if (isBrightBackground) {
                out[idx] = 0;
                out[idx + 1] = 0;
                out[idx + 2] = 0;
                out[idx + 3] = 0;
                continue;
            }

            // Sfumatura anti-aliasing morbida sui bordi dell'inchiostro (zero aloni bianchi)
            if (lum > softStart && chroma < 52) {
                const ratio = clamp((thr - lum) / featherBand, 0, 1);
                const nextAlpha = Math.round(ratio * ratio * 255);
                if (nextAlpha < 10) {
                    out[idx] = 0;
                    out[idx + 1] = 0;
                    out[idx + 2] = 0;
                    out[idx + 3] = 0;
                    continue;
                }
                if (adaptDarkInk) {
                    out[idx] = 226;
                    out[idx + 1] = 232;
                    out[idx + 2] = 240;
                    out[idx + 3] = nextAlpha;
                } else {
                    // Scurisce leggermente il bordo per evitare frange biancastre su fondi scuri
                    out[idx] = Math.round(r * 0.72);
                    out[idx + 1] = Math.round(g * 0.72);
                    out[idx + 2] = Math.round(b * 0.72);
                    out[idx + 3] = nextAlpha;
                }
                continue;
            }

            // Inchiostro / contenuto reale mantenuto opaco e nitido
            if (adaptDarkInk && lum < 128 && chroma < 38) {
                // Su temi scuri (Ossidiana/Ardesia) converte nero/grigio scuro in bianco morbido nitido
                const inv = clamp(Math.round(246 - lum * 0.58), 172, 248);
                out[idx] = inv;
                out[idx + 1] = clamp(inv + 3, 0, 255);
                out[idx + 2] = clamp(inv + 7, 0, 255);
                out[idx + 3] = 255;
            } else {
                out[idx] = r;
                out[idx + 1] = g;
                out[idx + 2] = b;
                out[idx + 3] = 255;
            }
        }
    }

    return new ImageData(out, width, height);
}

export function renderTransparentPreviewToCanvas(rawImageData, targetCanvas, options = {}) {
    if (!rawImageData || !targetCanvas) return;
    targetCanvas.width = rawImageData.width;
    targetCanvas.height = rawImageData.height;
    const ctx = targetCanvas.getContext('2d');
    const processed = applyWhiteRemovalToImageData(rawImageData, options);
    ctx.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
    ctx.putImageData(processed, 0, 0);
}

// ----------------------------------------------------------------------------
// UTILITY MATRICI AFFINI 2D, COLORI & CURVE DI BEZIER
// ----------------------------------------------------------------------------
function multiplyMatrix(m1, m2) {
    return [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
}

function applyMatrix(m, x, y) {
    return {
        x: m[0] * x + m[2] * y + m[4],
        y: m[1] * x + m[3] * y + m[5]
    };
}

function rgbToHex(r, g, b) {
    const cr = clamp(Math.round(r), 0, 255);
    const cg = clamp(Math.round(g), 0, 255);
    const cb = clamp(Math.round(b), 0, 255);
    return '#' + ((1 << 24) | (cr << 16) | (cg << 8) | cb).toString(16).slice(1);
}

function parseColorArgsToRgb(args, kind) {
    if (!args || args.length === 0) return null;
    const first = args[0];

    if (typeof first === 'string') {
        const str = first.trim().toLowerCase();
        if (str === 'transparent' || str === 'none') return { r: 255, g: 255, b: 255, transparent: true };
        const hex3 = /^#([0-9a-f]{3})$/i.exec(str);
        if (hex3) {
            return {
                r: parseInt(hex3[1][0] + hex3[1][0], 16),
                g: parseInt(hex3[1][1] + hex3[1][1], 16),
                b: parseInt(hex3[1][2] + hex3[1][2], 16)
            };
        }
        const hex6 = /^#([0-9a-f]{6})$/i.exec(str);
        if (hex6) {
            return {
                r: parseInt(hex6[1].slice(0, 2), 16),
                g: parseInt(hex6[1].slice(2, 4), 16),
                b: parseInt(hex6[1].slice(4, 6), 16)
            };
        }
        const rgbMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(str);
        if (rgbMatch) {
            return {
                r: Number(rgbMatch[1]),
                g: Number(rgbMatch[2]),
                b: Number(rgbMatch[3])
            };
        }
        return null;
    }

    if (kind === 'gray' && typeof first === 'number') {
        const v = first <= 1 ? first * 255 : first;
        return { r: v, g: v, b: v };
    }
    if (kind === 'rgb' && args.length >= 3) {
        const scale = (args[0] <= 1 && args[1] <= 1 && args[2] <= 1) ? 255 : 1;
        return { r: args[0] * scale, g: args[1] * scale, b: args[2] * scale };
    }
    if (kind === 'cmyk' && args.length >= 4) {
        const [c, m, y, k] = args;
        return {
            r: 255 * (1 - c) * (1 - k),
            g: 255 * (1 - m) * (1 - k),
            b: 255 * (1 - y) * (1 - k)
        };
    }
    return null;
}

function classifyPdfRgbForThalam(rgb) {
    if (!rgb || rgb.transparent) return { skip: true, color: 'ink-auto' };
    const r = clamp(Math.round(rgb.r), 0, 255);
    const g = clamp(Math.round(rgb.g), 0, 255);
    const b = clamp(Math.round(rgb.b), 0, 255);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);

    // Scarta bianco/quasi-bianco (sfondi pagina o maschere bianche del PDF)
    if (lum > 234 && chroma < 24) {
        return { skip: true, color: '#ffffff' };
    }
    // Nero o grigio molto scuro neutro -> 'ink-auto' (si adatta a Ossidiana e Carta Bianca!)
    if (lum < 68 && chroma < 26) {
        return { skip: false, color: 'ink-auto' };
    }
    return { skip: false, color: rgbToHex(r, g, b) };
}

function sampleCubicBezier(p0, p1, p2, p3, outPts) {
    const chord = Math.hypot(p3.x - p0.x, p3.y - p0.y);
    const ctrlLen = Math.hypot(p1.x - p0.x, p1.y - p0.y) + Math.hypot(p2.x - p1.x, p2.y - p1.y) + Math.hypot(p3.x - p2.x, p3.y - p2.y);
    const steps = clamp(Math.ceil((chord + ctrlLen) / 14), 2, 10);
    for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        const x = mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x;
        const y = mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y;
        outPts.push({ x, y });
    }
}

function sampleQuadBezier(p0, p1, p2, outPts) {
    const chord = Math.hypot(p2.x - p0.x, p2.y - p0.y);
    const steps = clamp(Math.ceil(chord / 10), 2, 8);
    for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        const x = mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x;
        const y = mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y;
        outPts.push({ x, y });
    }
}

function decimatePoints(pts, minDist = 1.4) {
    if (!pts || pts.length <= 2) return pts || [];
    const minDistSq = minDist * minDist;
    const out = [pts[0]];
    let last = pts[0];
    for (let i = 1; i < pts.length - 1; i++) {
        const p = pts[i];
        const dx = p.x - last.x;
        const dy = p.y - last.y;
        if (dx * dx + dy * dy >= minDistSq) {
            out.push(p);
            last = p;
        }
    }
    const end = pts[pts.length - 1];
    if (Math.hypot(end.x - last.x, end.y - last.y) >= 0.3 || out.length === 1) {
        out.push(end);
    }
    return out;
}

function extractSubpathsFromDrawOps(drawOps, ctm) {
    if (!drawOps || drawOps.length === 0) return [];
    const subpaths = [];
    let current = null;
    let startPt = null;
    let curPt = null;

    const flushCurrent = () => {
        if (current && current.points.length >= 2) {
            subpaths.push(current);
        }
        current = null;
    };

    for (let i = 0, len = drawOps.length; i < len;) {
        const op = drawOps[i++];
        if (op === DRAW_OP_MOVE_TO) {
            flushCurrent();
            const pt = applyMatrix(ctm, drawOps[i++], drawOps[i++]);
            current = { points: [pt], hasCurves: false, closed: false };
            startPt = pt;
            curPt = pt;
        } else if (op === DRAW_OP_LINE_TO) {
            const pt = applyMatrix(ctm, drawOps[i++], drawOps[i++]);
            if (!current) {
                current = { points: [pt], hasCurves: false, closed: false };
                startPt = pt;
            } else {
                current.points.push(pt);
            }
            curPt = pt;
        } else if (op === DRAW_OP_CURVE_TO) {
            const p1 = applyMatrix(ctm, drawOps[i++], drawOps[i++]);
            const p2 = applyMatrix(ctm, drawOps[i++], drawOps[i++]);
            const p3 = applyMatrix(ctm, drawOps[i++], drawOps[i++]);
            if (!current) {
                current = { points: [p1], hasCurves: true, closed: false };
                startPt = p1;
                curPt = p1;
            }
            current.hasCurves = true;
            sampleCubicBezier(curPt, p1, p2, p3, current.points);
            curPt = p3;
        } else if (op === DRAW_OP_QUAD_CURVE_TO) {
            const p1 = applyMatrix(ctm, drawOps[i++], drawOps[i++]);
            const p2 = applyMatrix(ctm, drawOps[i++], drawOps[i++]);
            if (!current) {
                current = { points: [p1], hasCurves: true, closed: false };
                startPt = p1;
                curPt = p1;
            }
            current.hasCurves = true;
            sampleQuadBezier(curPt, p1, p2, current.points);
            curPt = p2;
        } else if (op === DRAW_OP_CLOSE_PATH) {
            if (current && startPt) {
                current.closed = true;
                const last = current.points[current.points.length - 1];
                if (!last || Math.hypot(last.x - startPt.x, last.y - startPt.y) > 0.5) {
                    current.points.push({ x: startPt.x, y: startPt.y });
                }
                curPt = startPt;
            }
        } else {
            break;
        }
    }
    flushCurrent();
    return subpaths;
}

function getPointsBBox(pts) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
    }
    return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

// ----------------------------------------------------------------------------
// MODALITÀ 1: ESTRAZIONE VETTORIALE (STROKES + TEXT CARDS MODIFICABILI)
// ----------------------------------------------------------------------------
async function extractPageVectorsAndText(page, OPS, pageWx, pageWy, displayWidth, batchTag, pageNum) {
    const vp1 = page.getViewport({ scale: 1 });
    const naturalW = Math.max(1, vp1.width);
    const naturalH = Math.max(1, vp1.height);
    const worldScale = displayWidth / naturalW;
    const worldH = Math.max(120, Math.round(naturalH * worldScale));

    const viewport = page.getViewport({ scale: worldScale });
    const pageOffsetMat = [1, 0, 0, 1, pageWx, pageWy];
    const baseCtm = multiplyMatrix(pageOffsetMat, viewport.transform);

    const strokes = [];
    const MAX_STROKES_PER_PAGE = 3500;
    let embeddedImageCount = 0;

    // 1. Estrai tracciati vettoriali da page.getOperatorList()
    const opList = await page.getOperatorList();
    const fnArray = opList.fnArray || [];
    const argsArray = opList.argsArray || [];

    let gState = {
        ctm: [...baseCtm],
        lineWidth: 1.5,
        strokeRgb: { r: 0, g: 0, b: 0 },
        fillRgb: { r: 0, g: 0, b: 0 },
        strokeAlpha: 1.0,
        fillAlpha: 1.0
    };
    const stateStack = [];
    const cloneGState = (s) => ({
        ctm: [...s.ctm],
        lineWidth: s.lineWidth,
        strokeRgb: s.strokeRgb ? { ...s.strokeRgb } : null,
        fillRgb: s.fillRgb ? { ...s.fillRgb } : null,
        strokeAlpha: s.strokeAlpha,
        fillAlpha: s.fillAlpha
    });

    const STROKE_PAINT_OPS = new Set([
        OPS.stroke,
        OPS.closeStroke,
        OPS.fillStroke,
        OPS.eoFillStroke,
        OPS.closeFillStroke,
        OPS.closeEOFillStroke
    ]);
    const FILL_PAINT_OPS = new Set([
        OPS.fill,
        OPS.eoFill,
        OPS.fillStroke,
        OPS.eoFillStroke,
        OPS.closeFillStroke,
        OPS.closeEOFillStroke
    ]);
    const IMAGE_PAINT_OPS = new Set([
        OPS.paintImageXObject,
        OPS.paintInlineImageXObject,
        OPS.paintImageMaskXObject,
        OPS.paintImageXObjectRepeat,
        OPS.paintImageMaskXObjectRepeat,
        OPS.paintJpegXObject
    ].filter((v) => v !== undefined));

    const pushThalamStroke = (points, { color, size, isHighlighter, isSnapped }) => {
        if (strokes.length >= MAX_STROKES_PER_PAGE) return;
        const cleanPts = decimatePoints(points, isSnapped ? 0.6 : 1.35).map((p) => ({
            x: Math.round(p.x * 10) / 10,
            y: Math.round(p.y * 10) / 10
        }));
        if (cleanPts.length < 2) return;
        const stroke = {
            id: `s_pdf_${batchTag}_${pageNum}_${strokes.length}`,
            color,
            size: Math.round(size * 10) / 10,
            isHighlighter: Boolean(isHighlighter),
            isSnapped: Boolean(isSnapped),
            points: cleanPts
        };
        finalizeStrokeBounds(stroke);
        strokes.push(stroke);
    };

    for (let i = 0; i < fnArray.length; i++) {
        const fn = fnArray[i];
        const args = argsArray[i];

        if (IMAGE_PAINT_OPS.has(fn)) {
            embeddedImageCount += 1;
            continue;
        }
        if (fn === OPS.save) {
            stateStack.push(cloneGState(gState));
            continue;
        }
        if (fn === OPS.restore) {
            if (stateStack.length > 0) gState = stateStack.pop();
            continue;
        }
        if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
            gState.ctm = multiplyMatrix(gState.ctm, args);
            continue;
        }
        if (fn === OPS.paintFormXObjectBegin) {
            stateStack.push(cloneGState(gState));
            if (Array.isArray(args) && Array.isArray(args[0]) && args[0].length >= 6) {
                gState.ctm = multiplyMatrix(gState.ctm, args[0]);
            }
            continue;
        }
        if (fn === OPS.paintFormXObjectEnd) {
            if (stateStack.length > 0) gState = stateStack.pop();
            continue;
        }
        if (fn === OPS.setLineWidth && Array.isArray(args) && typeof args[0] === 'number') {
            gState.lineWidth = args[0];
            continue;
        }
        if (fn === OPS.setGState && Array.isArray(args) && Array.isArray(args[0])) {
            for (const pair of args[0]) {
                if (!Array.isArray(pair) || pair.length < 2) continue;
                const [k, v] = pair;
                if (k === 'LW' && typeof v === 'number') gState.lineWidth = v;
                else if (k === 'CA' && typeof v === 'number') gState.strokeAlpha = clamp(v, 0, 1);
                else if (k === 'ca' && typeof v === 'number') gState.fillAlpha = clamp(v, 0, 1);
            }
            continue;
        }
        if (fn === OPS.setStrokeRGBColor) {
            const parsed = parseColorArgsToRgb(args, 'rgb');
            if (parsed) gState.strokeRgb = parsed;
            continue;
        }
        if (fn === OPS.setStrokeGray) {
            const parsed = parseColorArgsToRgb(args, 'gray');
            if (parsed) gState.strokeRgb = parsed;
            continue;
        }
        if (fn === OPS.setStrokeCMYKColor) {
            const parsed = parseColorArgsToRgb(args, 'cmyk');
            if (parsed) gState.strokeRgb = parsed;
            continue;
        }
        if (fn === OPS.setStrokeTransparent) {
            gState.strokeRgb = { r: 255, g: 255, b: 255, transparent: true };
            continue;
        }
        if (fn === OPS.setFillRGBColor) {
            const parsed = parseColorArgsToRgb(args, 'rgb');
            if (parsed) gState.fillRgb = parsed;
            continue;
        }
        if (fn === OPS.setFillGray) {
            const parsed = parseColorArgsToRgb(args, 'gray');
            if (parsed) gState.fillRgb = parsed;
            continue;
        }
        if (fn === OPS.setFillCMYKColor) {
            const parsed = parseColorArgsToRgb(args, 'cmyk');
            if (parsed) gState.fillRgb = parsed;
            continue;
        }
        if (fn === OPS.setFillTransparent) {
            gState.fillRgb = { r: 255, g: 255, b: 255, transparent: true };
            continue;
        }

        if (fn === OPS.constructPath && Array.isArray(args)) {
            const paintOp = args[0];
            const isStroked = STROKE_PAINT_OPS.has(paintOp);
            const isFilled = FILL_PAINT_OPS.has(paintOp);
            if (!isStroked && !isFilled) continue;

            const rawOps = Array.isArray(args[1]) ? args[1][0] : args[1];
            const subpaths = extractSubpathsFromDrawOps(rawOps, gState.ctm);
            if (subpaths.length === 0) continue;

            const ctmScale = Math.max(0.05, (Math.hypot(gState.ctm[0], gState.ctm[1]) + Math.hypot(gState.ctm[2], gState.ctm[3])) * 0.5);

            // Tracciati disegnati con stroke()
            if (isStroked && gState.strokeAlpha >= 0.06) {
                const colInfo = classifyPdfRgbForThalam(gState.strokeRgb);
                if (!colInfo.skip) {
                    const worldLW = Math.max(0.9, (gState.lineWidth || 1) * ctmScale);
                    const isHL = gState.strokeAlpha < 0.68;
                    const size = isHL ? clamp(worldLW / 3.2, 1.8, 16) : clamp(worldLW, 1.1, 14);
                    for (const sp of subpaths) {
                        const bb = getPointsBBox(sp.points);
                        if (bb.w > displayWidth * 0.96 && bb.h > worldH * 0.96 && sp.closed && sp.points.length <= 6) {
                            continue;
                        }
                        if (bb.w < 0.8 && bb.h < 0.8) continue;
                        pushThalamStroke(sp.points, {
                            color: colInfo.color,
                            size,
                            isHighlighter: isHL,
                            isSnapped: !sp.hasCurves
                        });
                    }
                }
            }

            // Tracciati disegnati solo con fill() (es. inchiostro calligrafico / evidenziatori)
            if (isFilled && !isStroked && gState.fillAlpha >= 0.06) {
                const colInfo = classifyPdfRgbForThalam(gState.fillRgb);
                if (!colInfo.skip) {
                    const isHL = gState.fillAlpha < 0.68;
                    for (const sp of subpaths) {
                        const bb = getPointsBBox(sp.points);
                        if (bb.w > displayWidth * 0.82 && bb.h > worldH * 0.82) continue;
                        if (bb.w < 1.2 && bb.h < 1.2) continue;

                        if (isHL && bb.w > bb.h * 2.2 && bb.h <= 46) {
                            const midY = (bb.minY + bb.maxY) * 0.5;
                            pushThalamStroke(
                                [{ x: bb.minX, y: midY }, { x: bb.maxX, y: midY }],
                                {
                                    color: colInfo.color,
                                    size: clamp(bb.h / 3.2, 2.2, 16),
                                    isHighlighter: true,
                                    isSnapped: true
                                }
                            );
                        } else {
                            const estSize = isHL
                                ? clamp(Math.min(bb.w, bb.h) / 3.2, 2.0, 14)
                                : clamp(Math.min(bb.w, bb.h) * 0.28, 1.3, 2.8);
                            pushThalamStroke(sp.points, {
                                color: colInfo.color,
                                size: estSize,
                                isHighlighter: isHL,
                                isSnapped: !sp.hasCurves
                            });
                        }
                    }
                }
            }
        }
    }

    // 2. Estrai testo selezionabile da page.getTextContent() e raggruppalo in card modificabili
    const cards = [];
    try {
        const textContent = await page.getTextContent();
        const rawItems = (textContent && Array.isArray(textContent.items)) ? textContent.items : [];
        const positioned = [];

        for (const item of rawItems) {
            const text = String(item.str || '');
            if (!text.trim()) continue;
            const tr = Array.isArray(item.transform) && item.transform.length >= 6
                ? item.transform
                : [12, 0, 0, 12, 0, 0];

            const m = multiplyMatrix(baseCtm, tr);
            const fontSize = clamp(Math.round(Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || 14), 10, 68);
            const worldWidth = Math.max(8, (Number(item.width) || 0) * worldScale);
            const wx = m[4];
            const wy = m[5] - fontSize * 0.85;

            positioned.push({
                str: text,
                wx,
                wy,
                right: wx + worldWidth,
                fontSize,
                hasEOL: Boolean(item.hasEOL)
            });
        }

        positioned.sort((a, b) => {
            const dy = a.wy - b.wy;
            if (Math.abs(dy) > Math.min(a.fontSize, b.fontSize) * 0.55) return dy;
            return a.wx - b.wx;
        });

        const lines = [];
        for (const it of positioned) {
            const lastLine = lines[lines.length - 1];
            if (
                lastLine &&
                Math.abs(it.wy - lastLine.wy) <= Math.max(lastLine.fontSize, it.fontSize) * 0.58 &&
                it.wx >= lastLine.right - it.fontSize * 0.6 &&
                it.wx - lastLine.right <= Math.max(lastLine.fontSize, it.fontSize) * 4.5
            ) {
                const gap = it.wx - lastLine.right;
                const needsSpace = gap > it.fontSize * 0.22 && !lastLine.text.endsWith(' ') && !it.str.startsWith(' ');
                lastLine.text += (needsSpace ? ' ' : '') + it.str;
                lastLine.right = Math.max(lastLine.right, it.right);
                lastLine.fontSize = Math.round((lastLine.fontSize + it.fontSize) * 0.5);
            } else {
                lines.push({
                    wx: it.wx,
                    wy: it.wy,
                    right: it.right,
                    fontSize: it.fontSize,
                    text: it.str
                });
            }
        }

        const blocks = [];
        for (const ln of lines) {
            const cleanLine = ln.text.replace(/\s+/g, ' ').trim();
            if (!cleanLine) continue;
            const prev = blocks[blocks.length - 1];
            const lineHeight = prev ? prev.fontSize * 1.45 : ln.fontSize * 1.45;
            const vGap = prev ? (ln.wy - prev.lastWy) : Infinity;

            if (
                prev &&
                Math.abs(ln.wx - prev.wx) <= 32 &&
                Math.abs(ln.fontSize - prev.fontSize) <= 3 &&
                vGap >= prev.fontSize * 0.55 &&
                vGap <= lineHeight * 1.55
            ) {
                prev.lines.push(cleanLine);
                prev.lastWy = ln.wy;
                prev.maxRight = Math.max(prev.maxRight, ln.right);
            } else {
                blocks.push({
                    wx: ln.wx,
                    wy: ln.wy,
                    lastWy: ln.wy,
                    maxRight: ln.right,
                    fontSize: ln.fontSize,
                    lines: [cleanLine]
                });
            }
        }

        blocks.forEach((blk, idx) => {
            const rawWidth = Math.max(180, Math.min(displayWidth - 24, Math.round(blk.maxRight - blk.wx + 34)));
            cards.push({
                id: `c_pdf_${batchTag}_${pageNum}_${idx}`,
                wx: Math.round(blk.wx),
                wy: Math.round(blk.wy),
                width: rawWidth,
                fontSize: blk.fontSize,
                fontFamily: 'Plus Jakarta Sans',
                textColor: 'ink-auto',
                text: blk.lines.join('\n')
            });
        });
    } catch {
        // prosegui comunque con i tratti
    }

    return {
        strokes,
        cards,
        embeddedImageCount,
        worldW: displayWidth,
        worldH
    };
}

// ----------------------------------------------------------------------------
// MODALITÀ 2: RASTER PULITO CON SFONDO TRASPARENTE (PNG ALPHA LOSSLESS)
// ----------------------------------------------------------------------------
async function renderPageAsTransparentImage(page, pageWx, pageWy, {
    maxPixelWidth = 1160,
    maxPixelHeight = 1800,
    displayWidth = 720,
    whiteThreshold = 220,
    adaptDarkInk = false,
    batchTag = 'pdf',
    pageNum = 1,
    index = 0
}) {
    const vp1 = page.getViewport({ scale: 1 });
    const naturalW = Math.max(1, vp1.width);
    const naturalH = Math.max(1, vp1.height);
    const aspect = naturalW / naturalH;

    let renderScale = Math.min(1.9, maxPixelWidth / naturalW);
    if (naturalH * renderScale > maxPixelHeight) {
        renderScale = Math.min(renderScale, maxPixelHeight / naturalH);
    }
    renderScale = Math.max(0.75, renderScale);

    const viewport = page.getViewport({ scale: renderScale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d', { alpha: true, willReadFrequently: true });

    // Render su bianco pulito per poi rimuovere con precisione tutto lo sfondo chiaro
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;

    const rawImgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const cleanedImgData = applyWhiteRemovalToImageData(rawImgData, {
        whiteThreshold,
        adaptDarkInk,
        stripEdgeBorderPx: 3
    });

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.putImageData(cleanedImgData, 0, 0);

    const encoded = encodeCanvasTransparentPng(canvas);
    const bytes = estimateBase64Bytes(encoded.dataUrl);

    canvas.width = 0;
    canvas.height = 0;

    const worldW = displayWidth;
    const worldH = Math.max(120, Math.round(worldW / aspect));

    return {
        image: {
            id: `img_pdf_${batchTag}_${pageNum}_${index}`,
            wx: Math.round(pageWx),
            wy: Math.round(pageWy),
            width: worldW,
            height: worldH,
            aspect,
            transparentBg: true,
            dataUrl: encoded.dataUrl
        },
        bytes,
        mime: encoded.mime,
        worldH
    };
}

// ----------------------------------------------------------------------------
// ENTRYPOINT UNIFICATO: IMPORTA PAGINE PDF IN STROKES, CARDS E/O IMAGES
// ----------------------------------------------------------------------------
export async function importPdfPagesToBoard(pdfDoc, pageNumbers, options = {}) {
    const {
        mode = 'vector', // 'vector' | 'raster-transparent'
        maxPixelWidth = 1160,
        maxPixelHeight = 1800,
        displayWidth = 720,
        pageGap = 36,
        whiteThreshold = 220,
        adaptDarkInk = false,
        onProgress = null,
        signal = null
    } = options;

    const pages = Array.isArray(pageNumbers)
        ? pageNumbers.filter((n) => n >= 1 && n <= pdfDoc.numPages)
        : [];
    if (pages.length === 0) {
        throw new Error('Nessuna pagina selezionata per l\'importazione.');
    }

    const pdfjsLib = await loadPdfJs();
    const OPS = pdfjsLib.OPS;

    const strokes = [];
    const cards = [];
    const images = [];
    let cursorY = 0;
    let totalBytes = 0;
    let fallbackRasterPages = 0;
    let firstPageH = 520;
    const batchTag = Date.now().toString(36);
    const pageWx = Math.round(-displayWidth / 2);

    for (let i = 0; i < pages.length; i++) {
        if (signal && signal.aborted) {
            const abortErr = new Error('Importazione PDF annullata.');
            abortErr.name = 'AbortError';
            throw abortErr;
        }

        const pageNum = pages[i];
        if (onProgress) {
            onProgress({
                current: i + 1,
                total: pages.length,
                pageNum,
                totalBytes,
                strokeCount: strokes.length,
                cardCount: cards.length
            });
        }

        const page = await pdfDoc.getPage(pageNum);
        try {
            if (mode === 'vector') {
                const extracted = await extractPageVectorsAndText(
                    page,
                    OPS,
                    pageWx,
                    cursorY,
                    displayWidth,
                    batchTag,
                    pageNum
                );

                // Se il PDF contiene immagini raster incorporate senza reali tratti vettoriali
                // (es. vecchi export PDF rasterizzati o scansioni), applica rimozione sfondo bianco trasparente!
                const isImageBasedPage =
                    (extracted.strokes.length === 0 && extracted.cards.length === 0) ||
                    (extracted.embeddedImageCount > 0 && extracted.strokes.length < 6);

                if (!isImageBasedPage) {
                    strokes.push(...extracted.strokes);
                    cards.push(...extracted.cards);
                    totalBytes += extracted.strokes.reduce((acc, s) => acc + 90 + s.points.length * 18, 0);
                    totalBytes += extracted.cards.reduce((acc, c) => acc + 120 + (c.text || '').length * 2, 0);
                    if (i === 0) firstPageH = extracted.worldH;
                    cursorY += extracted.worldH + pageGap;
                } else {
                    const rasterRes = await renderPageAsTransparentImage(page, pageWx, cursorY, {
                        maxPixelWidth,
                        maxPixelHeight,
                        displayWidth,
                        whiteThreshold,
                        adaptDarkInk,
                        batchTag,
                        pageNum,
                        index: i
                    });
                    images.push(rasterRes.image);
                    totalBytes += rasterRes.bytes;
                    fallbackRasterPages += 1;
                    if (i === 0) firstPageH = rasterRes.worldH;
                    cursorY += rasterRes.worldH + pageGap;
                }
            } else {
                const rasterRes = await renderPageAsTransparentImage(page, pageWx, cursorY, {
                    maxPixelWidth,
                    maxPixelHeight,
                    displayWidth,
                    whiteThreshold,
                    adaptDarkInk,
                    batchTag,
                    pageNum,
                    index: i
                });
                images.push(rasterRes.image);
                totalBytes += rasterRes.bytes;
                if (i === 0) firstPageH = rasterRes.worldH;
                cursorY += rasterRes.worldH + pageGap;
            }
        } finally {
            try { page.cleanup(); } catch {}
        }

        await new Promise((resolve) => setTimeout(resolve, 16));
    }

    const initialViewport = {
        x: 0,
        y: Math.min(280, Math.round(firstPageH * 0.42)),
        zoom: 0.92
    };

    return {
        strokes,
        cards,
        images,
        totalBytes,
        fallbackRasterPages,
        initialViewport
    };
}
