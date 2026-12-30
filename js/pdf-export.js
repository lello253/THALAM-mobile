// ============================================================================
// THALAM // EXPORT PDF MULTI-PAGINA A4 (OFFLINE PURO, POLIGONI INK-ENGINE)
// ============================================================================

import { getCanvasFontSpec } from './db.js';
import { finalizeStrokeBounds, renderStrokeToContext, resolveInkColor } from './ink-engine.js';
import { isNativeCapacitor, saveUserFileNative, blobToBase64 } from './native-storage.js';

function wrapCanvasTextLines(ctx, text, maxWidth) {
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

function dataURLToUint8Array(dataUrl) {
    const base64 = dataUrl.split(',')[1];
    const bin = atob(base64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
    if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(x, y, w, h, r);
        return;
    }
    const radius = Math.min(r, w / 2, h / 2);
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
}

function buildMultiPagePdfBlob(jpegPages, pageW = 595.28, pageH = 841.89) {
    const encoder = new TextEncoder();
    const chunks = [];
    let byteOffset = 0;
    const offsets = [0];

    const pushStr = (str) => {
        const bytes = encoder.encode(str);
        chunks.push(bytes);
        byteOffset += bytes.length;
    };
    const pushBytes = (bytes) => {
        chunks.push(bytes);
        byteOffset += bytes.length;
    };

    pushStr('%PDF-1.4\n');

    const pageCount = jpegPages.length;
    offsets[1] = byteOffset;
    pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

    const kidsRefs = jpegPages.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
    offsets[2] = byteOffset;
    pushStr(`2 0 obj\n<< /Type /Pages /Kids [${kidsRefs}] /Count ${pageCount} >>\nendobj\n`);

    jpegPages.forEach((pg, i) => {
        const pageObjId = 3 + i * 3;
        const imgObjId = 4 + i * 3;
        const contentObjId = 5 + i * 3;

        offsets[pageObjId] = byteOffset;
        pushStr(
            `${pageObjId} 0 obj\n` +
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] ` +
            `/Resources << /XObject << /Im0 ${imgObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>\n` +
            `endobj\n`
        );

        offsets[imgObjId] = byteOffset;
        pushStr(
            `${imgObjId} 0 obj\n` +
            `<< /Type /XObject /Subtype /Image /Width ${pg.width} /Height ${pg.height} ` +
            `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pg.bytes.length} >>\n` +
            `stream\n`
        );
        pushBytes(pg.bytes);
        pushStr('\nendstream\nendobj\n');

        const streamCmd = `q\n${pg.drawW.toFixed(2)} 0 0 ${pg.drawH.toFixed(2)} ${pg.drawX.toFixed(2)} ${pg.drawY.toFixed(2)} cm\n/Im0 Do\nQ\n`;
        offsets[contentObjId] = byteOffset;
        pushStr(
            `${contentObjId} 0 obj\n` +
            `<< /Length ${streamCmd.length} >>\n` +
            `stream\n${streamCmd}endstream\nendobj\n`
        );
    });

    const xrefOffset = byteOffset;
    const totalObjs = 3 + pageCount * 3;
    pushStr(`xref\n0 ${totalObjs}\n`);
    pushStr('0000000000 65535 f \n');
    for (let id = 1; id < totalObjs; id++) {
        const offStr = String(offsets[id]).padStart(10, '0');
        pushStr(`${offStr} 00000 n \n`);
    }

    pushStr(
        `trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\n` +
        `startxref\n${xrefOffset}\n%%EOF`
    );

    return new Blob(chunks, { type: 'application/pdf' });
}

function loadHTMLImage(src) {
    return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = src;
    });
}

export async function exportBoardToPDF({ strokes = [], cards = [], images = [], title = 'Lavagna_THALAM', onToast }) {
    const hasStrokes = strokes.length > 0;
    const hasCards = cards.length > 0;
    const hasImages = images.length > 0;

    if (!hasStrokes && !hasCards && !hasImages) {
        if (onToast) onToast('Lavagna vuota');
        return;
    }

    if (onToast) onToast('Generazione PDF...');

    // Cede un frame al browser per mostrare il toast prima della rasterizzazione
    await new Promise((r) => setTimeout(r, 30));

    try {
        const measureCanvas = document.createElement('canvas');
        const mCtx = measureCanvas.getContext('2d');
        mCtx.font = '13px Inter, sans-serif';

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

        for (const s of strokes) {
            if (!s.points || s.points.length === 0) continue;
            if (s.minX === undefined) finalizeStrokeBounds(s);
            const padS = (s.isHighlighter ? (s.size || 2) * 3.4 : (s.size || 2)) * 0.65;
            if (s.minX - padS < minX) minX = s.minX - padS;
            if (s.minY - padS < minY) minY = s.minY - padS;
            if (s.maxX + padS > maxX) maxX = s.maxX + padS;
            if (s.maxY + padS > maxY) maxY = s.maxY + padS;
        }

        for (const imgObj of images) {
            if (imgObj.wx < minX) minX = imgObj.wx;
            if (imgObj.wy < minY) minY = imgObj.wy;
            if (imgObj.wx + imgObj.width > maxX) maxX = imgObj.wx + imgObj.width;
            if (imgObj.wy + imgObj.height > maxY) maxY = imgObj.wy + imgObj.height;
        }

        const cardLayouts = [];
        for (const c of cards) {
            if (!c.text || !c.text.trim()) continue;
            const fontSize = Math.max(8, Math.min(200, Math.round(Number(c.fontSize) || 16)));
            const cw = Math.max(160, Math.min(1400, Number(c.width) || 260));
            const fontFamily = c.fontFamily || 'Plus Jakarta Sans';
            const lineHeight = Math.round(fontSize * 1.32);
            mCtx.font = getCanvasFontSpec(fontFamily, fontSize, 1);
            const lines = wrapCanvasTextLines(mCtx, c.text || '', cw);
            let actualMaxLineW = cw;
            for (const line of lines) {
                const lw = mCtx.measureText(line).width;
                if (lw > actualMaxLineW) actualMaxLineW = lw;
            }
            const ch = Math.max(lineHeight, lines.length * lineHeight);
            const textColor = resolveInkColor(c.textColor || 'ink-auto', 'paper', true);
            cardLayouts.push({ card: c, cw: actualMaxLineW, ch, lines, fontSize, fontFamily, lineHeight, textColor });
            if (c.wx < minX) minX = c.wx;
            if (c.wy < minY) minY = c.wy;
            if (c.wx + actualMaxLineW > maxX) maxX = c.wx + actualMaxLineW;
            if (c.wy + ch > maxY) maxY = c.wy + ch;
        }

        const marginWorld = 48;
        minX -= marginWorld;
        minY -= marginWorld;
        maxX += marginWorld;
        maxY += marginWorld;

        const worldW = Math.max(200, maxX - minX);
        const worldH = Math.max(200, maxY - minY);

        let scale = 2.2;
        if (worldW * scale > 2400) scale = 2400 / worldW;
        if (worldH * scale > 14000) scale = Math.min(scale, 14000 / worldH);
        scale = Math.max(0.65, scale);

        const fullW = Math.ceil(worldW * scale);
        const fullH = Math.ceil(worldH * scale);

        const fullCanvas = document.createElement('canvas');
        fullCanvas.width = fullW;
        fullCanvas.height = fullH;
        const ctx = fullCanvas.getContext('2d');

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, fullW, fullH);

        // 1. Immagini sotto i tratti
        for (const imgObj of images) {
            const loaded = await loadHTMLImage(imgObj.dataUrl);
            if (loaded) {
                ctx.drawImage(
                    loaded,
                    (imgObj.wx - minX) * scale,
                    (imgObj.wy - minY) * scale,
                    imgObj.width * scale,
                    imgObj.height * scale
                );
            }
        }

        // 2. Tratti con motore poligonale unificato + risoluzione ink-auto / #f8fafc -> #0f172a
        const pdfTransform = (wx, wy) => ({
            x: (wx - minX) * scale,
            y: (wy - minY) * scale
        });

        for (const stroke of strokes) {
            renderStrokeToContext(ctx, stroke, pdfTransform, scale, 'paper', {
                forPdf: true,
                useCache: false
            });
        }

        // 3. Testo libero senza riquadro (rispetta width, fontFamily, fontSize e textColor)
        for (const item of cardLayouts) {
            const { card, lines, fontSize, fontFamily, lineHeight, textColor } = item;
            const cx = (card.wx - minX) * scale;
            const cy = (card.wy - minY) * scale;

            ctx.save();
            ctx.fillStyle = textColor;
            ctx.font = getCanvasFontSpec(fontFamily, fontSize, scale);
            ctx.textBaseline = 'top';
            let ty = cy;
            const lineH = lineHeight * scale;

            for (const line of lines) {
                ctx.fillText(line, cx, ty);
                ty += lineH;
            }
            ctx.restore();
        }

        // 4. Taglio in pagine A4
        const pageW = 595.28;
        const pageH = 841.89;
        const pdfMargin = 24;
        const innerW = pageW - pdfMargin * 2;
        const innerH = pageH - pdfMargin * 2;

        const sliceMaxH = Math.floor(fullW * (innerH / innerW));
        const jpegPages = [];

        for (let offsetY = 0; offsetY < fullH; offsetY += sliceMaxH) {
            const sliceH = Math.min(sliceMaxH, fullH - offsetY);
            const pageCanvas = document.createElement('canvas');
            pageCanvas.width = fullW;
            pageCanvas.height = sliceH;
            const pCtx = pageCanvas.getContext('2d');
            pCtx.fillStyle = '#ffffff';
            pCtx.fillRect(0, 0, fullW, sliceH);
            pCtx.drawImage(fullCanvas, 0, offsetY, fullW, sliceH, 0, 0, fullW, sliceH);

            const jpegBytes = dataURLToUint8Array(pageCanvas.toDataURL('image/jpeg', 0.92));
            const drawW = innerW;
            const drawH = innerW * (sliceH / fullW);
            const drawX = pdfMargin;
            const drawY = pageH - pdfMargin - drawH;

            jpegPages.push({
                width: fullW,
                height: sliceH,
                bytes: jpegBytes,
                drawW,
                drawH,
                drawX,
                drawY
            });
        }

        const pdfBlob = buildMultiPagePdfBlob(jpegPages, pageW, pageH);
        const safeName = (String(title || 'Lavagna_THALAM').trim())
            .replace(/[\\/:*?"<>|]+/g, '_')
            .replace(/\s+/g, '_');
        const pdfFilename = `${safeName}.pdf`;

        if (isNativeCapacitor()) {
            const base64Pdf = await blobToBase64(pdfBlob);
            const res = await saveUserFileNative({
                filename: pdfFilename,
                data: base64Pdf,
                isBase64: true,
                shareTitle: safeName,
                shareText: `PDF THALAM (${jpegPages.length} pag.)`,
                dialogTitle: 'Salva o condividi PDF'
            });
            if (res.ok) {
                if (onToast) {
                    if (res.mode === 'documents') {
                        onToast(`✓ PDF salvato in Documents/THALAM (${jpegPages.length} pag.)`);
                    } else if (res.mode === 'external') {
                        onToast(`✓ PDF salvato in cartella app THALAM (${jpegPages.length} pag.)`);
                    } else {
                        onToast(`✓ PDF condiviso (${jpegPages.length} pag.)`);
                    }
                }
                return;
            }
            if (res.aborted) {
                return;
            }
        }

        const url = URL.createObjectURL(pdfBlob);
        const a = document.createElement('a');
        a.href = url;
        a.download = pdfFilename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);

        if (onToast) onToast(`PDF pronto (${jpegPages.length} pag.)`);
    } catch (err) {
        console.error(err);
        if (onToast) onToast('Errore creazione PDF');
    }
}
