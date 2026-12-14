// ============================================================================
// THALAM // MOTORE INCHIOSTRO POLIGONALE ZERO-LATENCY
//           (PERFECT-FREEHAND PURO + ONE EURO FILTER AD ALTA REATTIVITÀ)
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

export const DEFAULT_PEN_THINNING = 0.34;
export const DEFAULT_VELOCITY_INFLUENCE = 0.16;

function clamp(v, min, max) {
    return v < min ? min : (v > max ? max : v);
}

function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
}

// ----------------------------------------------------------------------------
// 1. FILTRO ADATTIVO ANTI-TREMOLIO (ONE EURO FILTER — ZERO COLD-START LAG)
// ----------------------------------------------------------------------------
export class OneEuroFilter {
    constructor(minCutoff = 3.2, beta = 0.03, dCutoff = 1.0) {
        this.minCutoff = minCutoff;
        this.beta = beta;
        this.dCutoff = dCutoff;
        this.reset();
    }

    reset() {
        this.xPrev = null;
        this.dxPrev = 0;
        this.tPrev = null;
        this.hasVelocity = false;
    }

    _alpha(cutoff, dt) {
        const tau = 1.0 / (2.0 * Math.PI * cutoff);
        return 1.0 / (1.0 + tau / dt);
    }

    sync(x, tMs, dx = this.dxPrev) {
        this.xPrev = x;
        this.tPrev = tMs;
        this.dxPrev = dx;
        this.hasVelocity = true;
    }

    filter(x, tMs) {
        if (this.xPrev === null || this.tPrev === null) {
            this.xPrev = x;
            this.dxPrev = 0;
            this.tPrev = tMs;
            this.hasVelocity = false;
            return x;
        }
        const dt = Math.max(0.001, (tMs - this.tPrev) / 1000.0);
        this.tPrev = tMs;

        const dx = (x - this.xPrev) / dt;
        let dxHat;
        if (!this.hasVelocity) {
            // Primo movimento dopo reset: inizializza la derivata direttamente dal vettore reale
            dxHat = dx;
            this.dxPrev = dx;
            this.hasVelocity = true;
        } else {
            const aD = this._alpha(this.dCutoff, dt);
            dxHat = aD * dx + (1.0 - aD) * this.dxPrev;
            this.dxPrev = dxHat;
        }

        const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
        const aX = this._alpha(cutoff, dt);
        const xHat = aX * x + (1.0 - aX) * this.xPrev;
        this.xPrev = xHat;
        return xHat;
    }
}

export class OneEuroFilter2D {
    constructor(minCutoff = 3.2, beta = 0.03, dCutoff = 1.0) {
        this.fx = new OneEuroFilter(minCutoff, beta, dCutoff);
        this.fy = new OneEuroFilter(minCutoff, beta, dCutoff);
        this.prevRawX = null;
        this.prevRawY = null;
        this.prevRawT = null;
    }

    configure(minCutoff, beta) {
        this.fx.minCutoff = minCutoff;
        this.fx.beta = beta;
        this.fy.minCutoff = minCutoff;
        this.fy.beta = beta;
    }

    reset() {
        this.fx.reset();
        this.fy.reset();
        this.prevRawX = null;
        this.prevRawY = null;
        this.prevRawT = null;
    }

    filter(x, y, tMs) {
        if (this.prevRawX === null || this.prevRawT === null) {
            this.prevRawX = x;
            this.prevRawY = y;
            this.prevRawT = tMs;
            return {
                x: this.fx.filter(x, tMs),
                y: this.fy.filter(y, tMs)
            };
        }

        const dtMs = Math.max(1.0, tMs - this.prevRawT);
        const distPx = Math.hypot(x - this.prevRawX, y - this.prevRawY);
        const speedPxPerMs = distPx / dtMs;
        const rawDx = ((x - this.prevRawX) / dtMs) * 1000.0;
        const rawDy = ((y - this.prevRawY) / dtMs) * 1000.0;

        this.prevRawX = x;
        this.prevRawY = y;
        this.prevRawT = tMs;

        // Bypass progressivo su scrittura rapida (> 1.2 px/ms = 1:1 raw senza ritardo)
        if (speedPxPerMs >= 1.2) {
            this.fx.sync(x, tMs, rawDx);
            this.fy.sync(y, tMs, rawDy);
            return { x, y };
        }

        const filtX = this.fx.filter(x, tMs);
        const filtY = this.fy.filter(y, tMs);

        if (speedPxPerMs > 0.45) {
            const rawBlend = smoothstep(0.45, 1.2, speedPxPerMs);
            const outX = filtX + (x - filtX) * rawBlend;
            const outY = filtY + (y - filtY) * rawBlend;
            this.fx.sync(outX, tMs, this.fx.dxPrev);
            this.fy.sync(outY, tMs, this.fy.dxPrev);
            return { x: outX, y: outY };
        }

        return { x: filtX, y: filtY };
    }
}

// ----------------------------------------------------------------------------
// 2. RISOLUZIONE COLORE ADATTIVO (ink-auto & retrocompatibilità #f8fafc)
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
// 3. GENERATORE POLIGONI CALLIGRAFICI (STILE PERFECT-FREEHAND IN JS PURO)
// ----------------------------------------------------------------------------
function buildCirclePolygon(cx, cy, r, steps = 12) {
    const pts = [];
    for (let i = 0; i < steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
    }
    return pts;
}

function hasRealPenPressure(points) {
    let firstP = null;
    for (let i = 0; i < points.length; i++) {
        const p = points[i].p;
        if (typeof p === 'number' && p > 0) {
            if (Math.abs(p - 0.5) > 0.008) return true;
            if (firstP === null) firstP = p;
            else if (Math.abs(p - firstP) > 0.005) return true;
        }
    }
    return false;
}

export function buildStrokePolygon(points, options = {}) {
    if (!points || points.length === 0) return null;

    const size = Math.max(0.5, options.size || 2.0);
    const scale = options.scale || 1.0;
    const isHighlighter = Boolean(options.isHighlighter);
    const thinning = options.thinning !== undefined ? options.thinning : DEFAULT_PEN_THINNING;
    const velocityInfluence = options.velocityInfluence !== undefined ? options.velocityInfluence : DEFAULT_VELOCITY_INFLUENCE;
    const baseRadius = isHighlighter ? size * 1.7 : size * 0.5;

    // Preserva sempre esattamente points[0] e points[points.length - 1]
    const clean = [points[0]];
    const minEps = Math.max(0.02, baseRadius * 0.02);
    for (let i = 1; i < points.length; i++) {
        const prev = clean[clean.length - 1];
        const curr = points[i];
        const dist = Math.hypot(curr.x - prev.x, curr.y - prev.y);
        const isLast = i === points.length - 1;
        if (isLast) {
            if (dist > 1e-5) clean.push(curr);
        } else if (dist >= minEps) {
            clean.push(curr);
        }
    }

    if (clean.length === 1) {
        return buildCirclePolygon(clean[0].x, clean[0].y, Math.max(0.65, baseRadius * 0.96));
    }

    const n = clean.length;
    const cumLen = new Float64Array(n);
    const segLen = new Float64Array(n);
    cumLen[0] = 0;
    for (let i = 1; i < n; i++) {
        const d = Math.hypot(clean[i].x - clean[i - 1].x, clean[i].y - clean[i - 1].y);
        segLen[i] = d;
        cumLen[i] = cumLen[i - 1] + d;
    }
    const totalLen = cumLen[n - 1];

    if (totalLen < 0.2) {
        return buildCirclePolygon(clean[0].x, clean[0].y, Math.max(0.65, baseRadius * 0.96));
    }

    // Disattiva il taper su tratti corti (< 7 punti o < 40px su schermo) per trattini nitidi e pieni
    const totalScreenLen = totalLen * scale;
    const isShortStroke = n < 7 || totalScreenLen < 40;

    // Calcolo raggi controllati e naturali
    const radii = new Float64Array(n);
    if (isHighlighter) {
        radii.fill(baseRadius);
    } else {
        const useRealP = !options.simulatePressure && hasRealPenPressure(clean);
        const kVel = velocityInfluence;
        const vMax = Math.max(2.4, size * 0.72);
        let emaVel = 0;
        let prevR = baseRadius * 0.94;

        const taperStartLen = (options.taperStart === false || isShortStroke)
            ? 0
            : Math.min(totalLen * 0.24, Math.max(size * 1.6, 4.5));
        const taperEndLen = (options.taperEnd === false || isShortStroke)
            ? 0
            : Math.min(totalLen * 0.26, Math.max(size * 1.9, 5.5));

        for (let i = 0; i < n; i++) {
            const pt = clean[i];
            let vInst = 0;
            if (i > 0) {
                const prev = clean[i - 1];
                if (typeof pt.t === 'number' && typeof prev.t === 'number' && pt.t > prev.t) {
                    const dt = Math.max(3, pt.t - prev.t);
                    vInst = segLen[i] / dt;
                } else {
                    vInst = segLen[i] / 12.0;
                }
            }
            emaVel = i === 0 ? 0 : (emaVel * 0.74 + vInst * 0.26);
            const vNorm = clamp(emaVel / vMax, 0, 1);
            const vFactor = 1.0 - kVel * vNorm;

            let pEff;
            if (useRealP && typeof pt.p === 'number' && pt.p > 0) {
                const pPen = Math.pow(clamp(pt.p, 0.05, 1.0), 0.85);
                pEff = clamp(0.80 * pPen + 0.20 * vFactor, 0.16, 1.0);
            } else {
                pEff = clamp(0.32 + 0.68 * vFactor, 0.45, 1.0);
            }

            let r = baseRadius * ((1.0 - thinning) + thinning * (0.50 + 0.82 * pEff));
            r = i === 0 ? r : (prevR * 0.34 + r * 0.66);
            prevR = r;

            let taper = 1.0;
            if (taperStartLen > 0 && cumLen[i] < taperStartLen) {
                taper *= 0.50 + 0.50 * smoothstep(0, taperStartLen, cumLen[i]);
            }
            const distFromEnd = totalLen - cumLen[i];
            if (taperEndLen > 0 && distFromEnd < taperEndLen) {
                taper *= 0.42 + 0.58 * smoothstep(0, taperEndLen, distFromEnd);
            }

            radii[i] = Math.max(baseRadius * 0.36, r * taper);
        }
    }

    // Tangenti smussate e contorni sinistro/destro
    const leftPts = [];
    const rightPts = [];
    let prevTx = 1;
    let prevTy = 0;

    for (let i = 0; i < n; i++) {
        let dx, dy;
        if (i === 0) {
            dx = clean[1].x - clean[0].x;
            dy = clean[1].y - clean[0].y;
        } else if (i === n - 1) {
            dx = clean[n - 1].x - clean[n - 2].x;
            dy = clean[n - 1].y - clean[n - 2].y;
        } else {
            const dx1 = clean[i].x - clean[i - 1].x;
            const dy1 = clean[i].y - clean[i - 1].y;
            const l1 = Math.hypot(dx1, dy1) || 1;
            const dx2 = clean[i + 1].x - clean[i].x;
            const dy2 = clean[i + 1].y - clean[i].y;
            const l2 = Math.hypot(dx2, dy2) || 1;
            dx = dx1 / l1 + dx2 / l2;
            dy = dy1 / l1 + dy2 / l2;
        }

        const len = Math.hypot(dx, dy);
        let tx, ty;
        if (len < 1e-5) {
            tx = prevTx;
            ty = prevTy;
        } else {
            tx = dx / len;
            ty = dy / len;
        }

        if (i > 0 && (tx * prevTx + ty * prevTy) < -0.5) {
            const rCorner = radii[i];
            const midAngle = Math.atan2(prevTy, prevTx);
            const steps = 4;
            for (let s = 1; s < steps; s++) {
                const a = midAngle + (s / steps) * Math.PI;
                leftPts.push({ x: clean[i].x + Math.cos(a) * rCorner, y: clean[i].y + Math.sin(a) * rCorner });
            }
        }

        prevTx = tx;
        prevTy = ty;

        const nx = -ty;
        const ny = tx;
        const r = radii[i];

        leftPts.push({ x: clean[i].x + nx * r, y: clean[i].y + ny * r });
        rightPts.push({ x: clean[i].x - nx * r, y: clean[i].y - ny * r });
    }

    // Semicerchi finale e iniziale
    const endCap = [];
    const lastPt = clean[n - 1];
    const lastR = radii[n - 1];
    const endLeftAngle = Math.atan2(leftPts[n - 1].y - lastPt.y, leftPts[n - 1].x - lastPt.x);
    const capSteps = isHighlighter ? 4 : 6;
    for (let s = 1; s < capSteps; s++) {
        const a = endLeftAngle - (s / capSteps) * Math.PI;
        endCap.push({
            x: lastPt.x + Math.cos(a) * lastR,
            y: lastPt.y + Math.sin(a) * lastR
        });
    }

    const startCap = [];
    const firstPt = clean[0];
    const firstR = radii[0];
    const startRightAngle = Math.atan2(rightPts[0].y - firstPt.y, rightPts[0].x - firstPt.x);
    for (let s = 1; s < capSteps; s++) {
        const a = startRightAngle - (s / capSteps) * Math.PI;
        startCap.push({
            x: firstPt.x + Math.cos(a) * firstR,
            y: firstPt.y + Math.sin(a) * firstR
        });
    }

    const outline = new Array(leftPts.length + endCap.length + rightPts.length + startCap.length);
    let k = 0;
    for (let i = 0; i < leftPts.length; i++) outline[k++] = leftPts[i];
    for (let i = 0; i < endCap.length; i++) outline[k++] = endCap[i];
    for (let i = rightPts.length - 1; i >= 0; i--) outline[k++] = rightPts[i];
    for (let i = 0; i < startCap.length; i++) outline[k++] = startCap[i];

    return outline;
}

// ----------------------------------------------------------------------------
// 3B. RENDERER POLIGONO HELPER (PRESERVA ESATTAMENTE LE ESTREMITÀ DEL TRATTO)
// ----------------------------------------------------------------------------
export function fillPolygonOnContext(ctx, poly, transformFn, color, alpha = 1.0, isSelected = false) {
    if (!poly || poly.length < 3) return;
    ctx.save();
    ctx.fillStyle = color;
    ctx.globalAlpha = alpha;

    ctx.beginPath();
    const len = poly.length;
    if (len <= 24) {
        // Su tratti corti usa i vertici diretti (inclusi apici start/end cap) senza accorciamenti da midpoint
        const p0 = transformFn(poly[0].x, poly[0].y);
        ctx.moveTo(p0.x, p0.y);
        for (let i = 1; i < len; i++) {
            const p = transformFn(poly[i].x, poly[i].y);
            ctx.lineTo(p.x, p.y);
        }
    } else {
        const first = transformFn(poly[0].x, poly[0].y);
        const second = transformFn(poly[1].x, poly[1].y);
        ctx.moveTo((first.x + second.x) * 0.5, (first.y + second.y) * 0.5);

        let prev = second;
        for (let i = 2; i <= len; i++) {
            const curr = transformFn(poly[i % len].x, poly[i % len].y);
            ctx.quadraticCurveTo(prev.x, prev.y, (prev.x + curr.x) * 0.5, (prev.y + curr.y) * 0.5);
            prev = curr;
        }
        const afterFirst = transformFn(poly[1].x, poly[1].y);
        ctx.quadraticCurveTo(first.x, first.y, (first.x + afterFirst.x) * 0.5, (first.y + afterFirst.y) * 0.5);
    }
    ctx.closePath();
    ctx.fill();

    if (isSelected) {
        ctx.globalAlpha = 0.85;
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.6;
        ctx.stroke();
    }
    ctx.restore();
}

export function invalidateStrokeCache(stroke) {
    if (stroke && stroke._polyCache) {
        delete stroke._polyCache;
    }
}

// ----------------------------------------------------------------------------
// 4. RENDERER UNIFICATO (CANVAS LIVE, CANVAS STATICO & EXPORT PDF)
// ----------------------------------------------------------------------------
export function renderStrokeToContext(ctx, stroke, transformFn, scale = 1, paperTheme = 'obsidian', options = {}) {
    const basePts = stroke && stroke.points;
    if (!basePts || basePts.length === 0) return;

    const forPdf = Boolean(options.forPdf);
    const isSelected = Boolean(options.isSelected);
    const predictedPoints = options.predictedPoints;
    const color = resolveInkColor(stroke.color, paperTheme, forPdf);

    // Forme raddrizzate con Hold-to-Snap -> vettoriale uniforme nitido
    if (stroke.isSnapped) {
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = color;
        ctx.globalAlpha = stroke.isHighlighter ? 0.34 : 1.0;
        ctx.lineWidth = (stroke.isHighlighter ? stroke.size * 3.4 : stroke.size) * scale;

        ctx.beginPath();
        const p0 = transformFn(basePts[0].x, basePts[0].y);
        ctx.moveTo(p0.x, p0.y);
        if (basePts.length === 1) {
            ctx.lineTo(p0.x + 0.1, p0.y + 0.1);
        } else {
            for (let i = 1; i < basePts.length; i++) {
                const sp = transformFn(basePts[i].x, basePts[i].y);
                ctx.lineTo(sp.x, sp.y);
            }
        }
        ctx.stroke();

        if (isSelected) {
            ctx.globalAlpha = 0.55;
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = Math.max(2, ctx.lineWidth + 3);
            ctx.stroke();
        }
        ctx.restore();
        return;
    }

    let poly = null;
    const hasPredicted = Array.isArray(predictedPoints) && predictedPoints.length > 0;
    const useCache = options.useCache !== false && !hasPredicted;

    if (useCache && stroke._polyCache) {
        poly = stroke._polyCache;
    } else {
        const ptsForPoly = hasPredicted ? basePts.concat(predictedPoints) : basePts;
        poly = buildStrokePolygon(ptsForPoly, {
            size: stroke.size || 2.0,
            scale,
            isHighlighter: Boolean(stroke.isHighlighter),
            thinning: stroke.isHighlighter ? 0 : DEFAULT_PEN_THINNING,
            velocityInfluence: DEFAULT_VELOCITY_INFLUENCE,
            taperStart: options.taperStart !== undefined ? options.taperStart : !stroke.isHighlighter,
            taperEnd: options.taperEnd !== undefined ? options.taperEnd : !stroke.isHighlighter
        });
        if (useCache && poly) {
            Object.defineProperty(stroke, '_polyCache', {
                value: poly,
                configurable: true,
                writable: true,
                enumerable: false
            });
        }
    }

    fillPolygonOnContext(ctx, poly, transformFn, color, stroke.isHighlighter ? 0.34 : 1.0, isSelected);
}

// ----------------------------------------------------------------------------
// 5. BOUNDS, RICONOSCIMENTO FORME (HOLD-TO-SNAP) & GEOMETRIA HIT-TEST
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
    const pad = (stroke.isHighlighter ? (stroke.size || 2) * 1.8 : (stroke.size || 2) * 0.8);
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
