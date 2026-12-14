// ============================================================================
// THALAM // MOTORE INCHIOSTRO DIRETTO O(1) (ctx.stroke() PURO & DETERMINISTICO)
// ============================================================================

const LEGACY_PDF_COLOR_MAP = {
    '#f8fafc': '#0f172a',
    '#ffffff': '#0f172a',
    '#7dd3fc': '#0284c7',
    '#c084fc': '#7e22ce',
    '#2dd4bf': '#0f766e',
    '#fbbf24': '#b45309',
    '#fb7185': '#be123c'
};

function clamp(v, min, max) {
    return v < min ? min : (v > max ? max : v);
}

// ----------------------------------------------------------------------------
// 1. RISOLUZIONE COLORE ADATTIVO (ink-auto & retrocompatibilità #f8fafc)
// ----------------------------------------------------------------------------
export function resolveInkColor(storedColor, paperTheme = 'obsidian', forPdf = false) {
    const norm = (storedColor || '').trim().toLowerCase();
    const isLightSurface = forPdf || paperTheme === 'paper' || paperTheme === 'ivory';

    if (!norm || norm === 'ink-auto' || norm === '#f8fafc') {
        return isLightSurface ? '#0f172a' : '#f8fafc';
    }
    if (forPdf) {
        return LEGACY_PDF_COLOR_MAP[norm] || storedColor;
    }
    return storedColor;
}

// ----------------------------------------------------------------------------
// 2. RENDERER DIRETTO ctx.stroke() (CANVAS STATICO, LIVE, PDF & OCR)
// ----------------------------------------------------------------------------
export function invalidateStrokeCache(stroke) {
    if (stroke && stroke._polyCache) {
        delete stroke._polyCache;
    }
}

export function renderStrokeToContext(ctx, stroke, transformFn, scale = 1, paperTheme = 'obsidian', options = {}) {
    const pts = stroke && stroke.points;
    if (!pts || pts.length === 0) return;

    const forPdf = Boolean(options.forPdf);
    const isSelected = Boolean(options.isSelected);
    const color = resolveInkColor(stroke.color, paperTheme, forPdf);
    const baseSize = stroke.size || 2.0;
    const lineWidth = (stroke.isHighlighter ? baseSize * 3.2 : baseSize) * scale;
    const alpha = stroke.isHighlighter ? 0.34 : 1.0;

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = color;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = lineWidth;

    ctx.beginPath();
    const p0 = transformFn(pts[0].x, pts[0].y);
    ctx.moveTo(p0.x, p0.y);

    if (pts.length === 1) {
        ctx.lineTo(p0.x + 0.05, p0.y + 0.05);
    } else if (stroke.isSnapped || pts.length === 2) {
        for (let i = 1; i < pts.length; i++) {
            const sp = transformFn(pts[i].x, pts[i].y);
            ctx.lineTo(sp.x, sp.y);
        }
    } else {
        // Percorso C1 continuo da points[0] fino esattamente a points[length - 1]
        // (identico al pixel ai segmenti incrementali live O(1))
        let prev = p0;
        let curr = transformFn(pts[1].x, pts[1].y);
        ctx.lineTo((prev.x + curr.x) * 0.5, (prev.y + curr.y) * 0.5);

        for (let i = 1; i < pts.length - 1; i++) {
            const next = transformFn(pts[i + 1].x, pts[i + 1].y);
            ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5);
            prev = curr;
            curr = next;
        }
        // Chiusura esatta sull'ultimo punto reale
        ctx.lineTo(curr.x, curr.y);
    }

    ctx.stroke();

    if (isSelected) {
        ctx.globalAlpha = 0.45;
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = lineWidth + 4;
        ctx.stroke();
    }

    ctx.restore();
}

// ----------------------------------------------------------------------------
// 3. BOUNDS, RICONOSCIMENTO FORME (HOLD-TO-SNAP) & GEOMETRIA HIT-TEST
// ----------------------------------------------------------------------------
export function finalizeStrokeBounds(stroke) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const pts = stroke.points || [];
    for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
    }
    const pad = (stroke.isHighlighter ? (stroke.size || 2) * 1.7 : (stroke.size || 2) * 0.65);
    stroke.minX = minX - pad;
    stroke.minY = minY - pad;
    stroke.maxX = maxX + pad;
    stroke.maxY = maxY + pad;
}

export function recognizeAndSnapShape(points, zoom = 1.0) {
    if (!points || points.length < 6) return null;
    const first = points[0];
    const last = points[points.length - 1];
    const endDist = Math.hypot(last.x - first.x, last.y - first.y);

    let totalLen = 0;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
        if (i > 0) totalLen += Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y);
    }

    if (totalLen < 18 / zoom) return null;

    if (endDist > totalLen * 0.88) {
        return {
            label: 'Linea raddrizzata',
            points: [{ x: first.x, y: first.y }, { x: last.x, y: last.y }]
        };
    }

    if (endDist < totalLen * 0.24) {
        const w = maxX - minX;
        const h = maxY - minY;
        if (w < 12 / zoom || h < 12 / zoom) return null;

        const cx = (minX + maxX) / 2;
        const cy = (minY + maxY) / 2;
        const rx = w / 2;
        const ry = h / 2;

        const normR = points.map((p) => Math.hypot((p.x - cx) / rx, (p.y - cy) / ry));
        const meanR = normR.reduce((a, b) => a + b, 0) / normR.length;
        const variance = normR.reduce((acc, r) => acc + (r - meanR) ** 2, 0) / normR.length;
        const stdDev = Math.sqrt(variance);
        const isEqualRatio = Math.abs(w - h) / Math.max(w, h) < 0.16;

        if (stdDev < 0.095) {
            const side = (w + h) / 2;
            const finalRx = isEqualRatio ? side / 2 : rx;
            const finalRy = isEqualRatio ? side / 2 : ry;
            const circlePts = [];
            for (let i = 0; i <= 64; i++) {
                const theta = (i / 64) * Math.PI * 2;
                circlePts.push({ x: cx + Math.cos(theta) * finalRx, y: cy + Math.sin(theta) * finalRy });
            }
            return { label: isEqualRatio ? 'Cerchio perfetto' : 'Ellisse perfetta', points: circlePts };
        }

        const side = (w + h) / 2;
        const halfW = isEqualRatio ? side / 2 : rx;
        const halfH = isEqualRatio ? side / 2 : ry;
        return {
            label: isEqualRatio ? 'Quadrato perfetto' : 'Rettangolo perfetto',
            points: [
                { x: cx - halfW, y: cy - halfH },
                { x: cx + halfW, y: cy - halfH },
                { x: cx + halfW, y: cy + halfH },
                { x: cx - halfW, y: cy + halfH },
                { x: cx - halfW, y: cy - halfH }
            ]
        };
    }

    return null;
}

export function pointInPolygon(px, py, polygon) {
    if (!polygon || polygon.length < 3) return false;
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const xi = polygon[i].x, yi = polygon[i].y;
        const xj = polygon[j].x, yj = polygon[j].y;
        const intersect = ((yi > py) !== (yj > py)) &&
            (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-9) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

function distToSegmentSq(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-9) {
        const ex = px - ax, ey = py - ay;
        return ex * ex + ey * ey;
    }
    let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
    t = clamp(t, 0, 1);
    const projX = ax + t * dx;
    const projY = ay + t * dy;
    const rx = px - projX;
    const ry = py - projY;
    return rx * rx + ry * ry;
}

export function strokeIntersectsCircle(stroke, cx, cy, radius) {
    if (!stroke || !stroke.points || stroke.points.length === 0) return false;
    if (stroke.minX === undefined) finalizeStrokeBounds(stroke);
    if (cx < stroke.minX - radius || cx > stroke.maxX + radius || cy < stroke.minY - radius || cy > stroke.maxY + radius) {
        return false;
    }
    const rEff = radius + (stroke.isHighlighter ? (stroke.size || 2) * 1.5 : (stroke.size || 2) * 0.45);
    const rSq = rEff * rEff;
    const pts = stroke.points;
    if (pts.length === 1) {
        const dx = pts[0].x - cx, dy = pts[0].y - cy;
        return dx * dx + dy * dy <= rSq;
    }
    for (let i = 1; i < pts.length; i++) {
        if (distToSegmentSq(cx, cy, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= rSq) {
            return true;
        }
    }
    return false;
}
