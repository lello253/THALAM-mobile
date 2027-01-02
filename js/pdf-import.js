// ============================================================================
// THALAM // IMPORTAZIONE LAVAGNE DA FILE PDF (CLIENT-SIDE OFFLINE CON PDF.JS)
// Zero-bundler ES Module — compatibile con Capacitor Android WebView & Web PWA
// ============================================================================

let _pdfjsPromise = null;
let _webpSupported = null;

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

function isWebpEncodingSupported() {
    if (_webpSupported !== null) return _webpSupported;
    try {
        const c = document.createElement('canvas');
        c.width = 2;
        c.height = 2;
        const url = c.toDataURL('image/webp', 0.8);
        _webpSupported = typeof url === 'string' && url.startsWith('data:image/webp');
    } catch {
        _webpSupported = false;
    }
    return _webpSupported;
}

function encodeCanvasCompressed(canvas, quality = 0.80) {
    if (isWebpEncodingSupported()) {
        const webp = canvas.toDataURL('image/webp', quality);
        if (webp && webp.startsWith('data:image/webp')) {
            return { dataUrl: webp, mime: 'image/webp' };
        }
    }
    const jpegQuality = Math.min(0.92, Math.max(0.55, quality + 0.02));
    return { dataUrl: canvas.toDataURL('image/jpeg', jpegQuality), mime: 'image/jpeg' };
}

function estimateBase64Bytes(dataUrl) {
    const idx = dataUrl.indexOf(',');
    if (idx === -1) return 0;
    return Math.ceil((dataUrl.length - idx - 1) * 0.75);
}

/**
 * Converte una stringa di intervalli tipo "1-5, 8, 10-12" in un array ordinato
 * e deduplicato di numeri pagina (1-based) validi rispetto a totalPages.
 */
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

/**
 * Apre un File PDF in memoria usando pdf.js e restituisce il handle + metadati.
 */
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
        numPages: pdfDoc.numPages || 0,
        fileName,
        defaultTitle,
        async cleanup() {
            try {
                await pdfDoc.destroy();
            } catch {
                // ignore cleanup errors
            }
        }
    };
}

/**
 * Renderizza una miniatura leggera di una pagina PDF per la modale di selezione.
 */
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
 * Rasterizza le pagine PDF selezionate in immagini impilate verticalmente
 * nel formato nativo THALAM `images[]` ({ id, wx, wy, width, height, aspect, dataUrl }).
 */
export async function renderPdfPagesToBoardImages(pdfDoc, pageNumbers, options = {}) {
    const {
        maxPixelWidth = 1240,
        maxPixelHeight = 1900,
        displayWidth = 720,
        pageGap = 32,
        quality = 0.80,
        onProgress = null,
        signal = null
    } = options;

    const pages = Array.isArray(pageNumbers) ? pageNumbers.filter((n) => n >= 1 && n <= pdfDoc.numPages) : [];
    if (pages.length === 0) {
        throw new Error('Nessuna pagina selezionata per l\'importazione.');
    }

    const images = [];
    let cursorY = 0;
    let totalBytes = 0;
    let mimeUsed = 'image/webp';
    const batchTag = Date.now().toString(36);

    for (let i = 0; i < pages.length; i++) {
        if (signal && signal.aborted) {
            const abortErr = new Error('Importazione PDF annullata.');
            abortErr.name = 'AbortError';
            throw abortErr;
        }

        const pageNum = pages[i];
        if (onProgress) {
            onProgress({ current: i + 1, total: pages.length, pageNum, totalBytes });
        }

        const page = await pdfDoc.getPage(pageNum);
        try {
            const vp1 = page.getViewport({ scale: 1 });
            const naturalW = Math.max(1, vp1.width);
            const naturalH = Math.max(1, vp1.height);
            const aspect = naturalW / naturalH;

            let renderScale = Math.min(2.0, maxPixelWidth / naturalW);
            if (naturalH * renderScale > maxPixelHeight) {
                renderScale = Math.min(renderScale, maxPixelHeight / naturalH);
            }
            renderScale = Math.max(0.75, renderScale);

            const viewport = page.getViewport({ scale: renderScale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(viewport.width));
            canvas.height = Math.max(1, Math.round(viewport.height));
            const ctx = canvas.getContext('2d', { alpha: false });

            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            await page.render({ canvasContext: ctx, viewport }).promise;

            const encoded = encodeCanvasCompressed(canvas, quality);
            mimeUsed = encoded.mime;
            totalBytes += estimateBase64Bytes(encoded.dataUrl);

            // Libera subito la memoria GPU/bitmap del canvas
            canvas.width = 0;
            canvas.height = 0;

            const worldW = displayWidth;
            const worldH = Math.max(120, Math.round(worldW / aspect));
            const wx = Math.round(-worldW / 2);
            const wy = Math.round(cursorY);

            images.push({
                id: `img_pdf_${batchTag}_${pageNum}_${i}`,
                wx,
                wy,
                width: worldW,
                height: worldH,
                aspect,
                dataUrl: encoded.dataUrl
            });

            cursorY += worldH + pageGap;
        } finally {
            try { page.cleanup(); } catch {}
        }

        // Cede il main thread tra una pagina e l'altra per mantenere fluida la UI mobile
        await new Promise((resolve) => setTimeout(resolve, 16));
    }

    const firstH = images[0] ? images[0].height : 500;
    const initialViewport = {
        x: 0,
        y: Math.min(280, Math.round(firstH * 0.42)),
        zoom: 0.92
    };

    return {
        images,
        totalBytes,
        mime: mimeUsed,
        initialViewport
    };
}
