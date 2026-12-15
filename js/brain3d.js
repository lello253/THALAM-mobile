// ============================================================================
// THALAM // MOTORE CONNETTOMA CEREBRALE 3D (60FPS, SPRITE SFERICI, RESPONSIVE)
// ============================================================================

import { LOBE_CONFIG, LOBE_ORDER, getLobeStyle } from './db.js';

function hashStringDeterministic(str) {
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

function isNeuronInAllowedRegion(neuron, effectiveLobe) {
    if (!neuron) return false;
    switch (effectiveLobe) {
        case 'CORTEX_FRONTAL':
            return neuron.region === 'CORTEX_FRONTAL' || neuron.region === 'MOTOR_CORTEX_M1';
        case 'CORTEX_PARIETAL':
            return neuron.region === 'CORTEX_PARIETAL';
        case 'CORTEX_TEMPORAL':
            return neuron.region === 'CORTEX_TEMPORAL';
        case 'CEREBELLUM_FOLIA':
            return neuron.region === 'CEREBELLUM_FOLIA';
        case 'CORTEX_OCCIPITAL':
            return neuron.region === 'CORTEX_OCCIPITAL';
        case 'SPINAL_LONGTERM':
            return neuron.spineStage > 0 || neuron.region === 'SPINAL_LONGTERM';
        default:
            return neuron.region === effectiveLobe;
    }
}

function createSphereSprite(r, g, b) {
    const size = 32;
    const half = size / 2;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');

    const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
    grad.addColorStop(0.0, 'rgba(255, 255, 255, 0.95)');
    grad.addColorStop(0.32, `rgba(${r}, ${g}, ${b}, 0.95)`);
    grad.addColorStop(0.55, `rgba(${r}, ${g}, ${b}, 0.35)`);
    grad.addColorStop(1.0, `rgba(${r}, ${g}, ${b}, 0.0)`);

    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(half, half, half, 0, Math.PI * 2);
    ctx.fill();
    return c;
}

function getNeuronSpriteKey(region) {
    if (region === 'CORTEX_FRONTAL' || region === 'MOTOR_CORTEX_M1') return 'CORTEX_FRONTAL';
    if (region === 'CORTEX_TEMPORAL') return 'CORTEX_TEMPORAL';
    if (region === 'CORTEX_PARIETAL') return 'CORTEX_PARIETAL';
    if (region === 'CORTEX_OCCIPITAL') return 'CORTEX_OCCIPITAL';
    if (region === 'CEREBELLUM_FOLIA') return 'CEREBELLUM_FOLIA';
    if (
        region === 'SPINAL_LONGTERM' ||
        (region && (
            region.startsWith('SPINAL_') ||
            region.includes('GANGLION') ||
            region.includes('CAUDA') ||
            region.includes('CONUS') ||
            region.includes('RECEPTOR')
        ))
    ) {
        return 'SPINAL_LONGTERM';
    }
    if (region === 'CORTICOSPINAL_TRACT' || region === 'PYRAMIDAL_DECUSSATION') return 'ACCENT_2';
    return 'ACCENT_1';
}

export function createBrain3DEngine({
    canvas,
    container,
    tooltipEl,
    getState,
    onSelectExistingNeuron,
    onCreateNeuronOnNode,
    onStatsChange,
    onPointerDownOutsideSearch,
    onAutoSpineExtension
}) {
    const ctx = canvas.getContext('2d', { alpha: true });
    let bWidth = 0;
    let bHeight = 0;
    let baseScale = 1.0;
    let paused = false;
    let rafId = null;
    let isolatedLobe = null;

    let neurons3D = [];
    let axonalTracts = [];
    let actionPotentials = [];
    const neuronSprites = {};

    const cam = {
        yaw: -0.58,
        pitch: 0.12,
        targetYaw: null,
        targetPitch: null,
        targetPanY: null,
        targetZoom: null,
        panY: -10,
        zoom: 1.0,
        isDragging: false,
        dragMoved: false,
        lastX: 0,
        lastY: 0,
        hoveredNeuron: null,
        activePointers: new Map(),
        lastPinchDist: null
    };

    function computeResponsiveBaseScale(w, h) {
        const minDim = Math.min(w, h);
        if (minDim <= 0) return 1.0;
        // Mantiene il connettoma ben inquadrato sia su tablet verticali sia orizzontali
        return Math.max(0.56, Math.min(1.36, minDim / 515));
    }

    function rebuildSprites() {
        const state = getState();
        LOBE_ORDER.forEach((k) => {
            const [r, g, b] = LOBE_CONFIG[k].rgb;
            neuronSprites[k] = createSphereSprite(r, g, b);
        });
        const [r1, g1, b1] = state.palette.rgb1;
        const [r2, g2, b2] = state.palette.rgb2;
        neuronSprites.ACCENT_1 = createSphereSprite(r1, g1, b1);
        neuronSprites.ACCENT_2 = createSphereSprite(r2, g2, b2);
    }

    function buildAnatomicalConnectome() {
        neurons3D = [];
        axonalTracts = [];
        actionPotentials = [];
        let hexId = 0x100;

        const cortexHubs = { frontal: [], parietal: [], occipital: [], temporal: [], motor: [] };
        const callosumNodes = { left: [], right: [] };

        const CORTEX_NEURONS = 680;
        for (let i = 0; i < CORTEX_NEURONS; i++) {
            const u = Math.random();
            const v = Math.random();
            const theta = u * 2.0 * Math.PI;
            const phi = Math.acos(2.0 * v - 1.0);
            const shell = 0.78 + Math.pow(Math.random(), 0.58) * 0.22;

            const sx = Math.sin(phi) * Math.cos(theta);
            const sy = Math.cos(phi);
            let sz = Math.sin(phi) * Math.sin(theta);

            const hemisphere = sz >= 0 ? 1 : -1;
            sz = Math.abs(sz);

            if (sz < 0.03) sz = 0.03 + Math.random() * 0.03;
            const interhemisphericFissure = Math.exp(-sz * 16.0) * 0.10;

            let rx = 188, ry = 134, rz = 124;
            if (sy > 0.15) {
                ry *= 0.72;
                if (sx > -0.35 && sx < 0.45 && sz > 0.35) {
                    ry *= 1.18;
                    rz *= 1.08;
                }
            }
            if (sx < -0.25 && sy > 0.1) ry *= 0.55;

            const rolandoSulcus = Math.exp(-Math.pow((sx - 0.14 + sy * 0.18) * 14.0, 2)) * 13.0;
            const sylvianFissure = (sy > -0.05 && sy < 0.28 && sx > -0.22 && sx < 0.38)
                ? Math.exp(-Math.pow((sy - 0.10 + sx * 0.15) * 16.0, 2)) * 14.0
                : 0;
            const gyriFold = Math.sin(sx * 12.0 + sy * 8.0) * Math.cos(sy * 11.0 - sz * 10.0) * 5.2;

            const radialRelief = (shell * (1.0 - interhemisphericFissure)) - ((rolandoSulcus + sylvianFissure) / 190.0);
            const x = sx * rx * radialRelief + gyriFold * 0.45;
            const y = sy * ry * radialRelief - 95 + gyriFold * 0.45;
            const z = hemisphere * (sz * rz * radialRelief + 3.2);

            let lobeName = 'CORTEX_PARIETAL';
            if (sx > 0.22) lobeName = 'CORTEX_FRONTAL';
            else if (sx < -0.45) lobeName = 'CORTEX_OCCIPITAL';
            else if (sy > 0.14 && sx > -0.35) lobeName = 'CORTEX_TEMPORAL';

            const isMotorStrip = Math.abs(sx - 0.14) < 0.14 && sy < -0.10 && sz > 0.20;
            const isCallosal = sz < 0.22 && Math.abs(sx) < 0.42 && sy > -0.25 && sy < 0.15;

            const node = {
                id: `NODE_0x${(hexId++).toString(16).toUpperCase()}`,
                x, y, z,
                region: isMotorStrip ? 'MOTOR_CORTEX_M1' : lobeName,
                spineStage: 0,
                size: shell > 0.92 ? 2.1 : 1.5,
                phase: Math.random() * Math.PI * 2,
                isHub: Math.random() < 0.13 || isMotorStrip,
                memory: null
            };
            neurons3D.push(node);

            if (node.isHub) {
                if (isMotorStrip) cortexHubs.motor.push(node);
                else if (lobeName === 'CORTEX_FRONTAL') cortexHubs.frontal.push(node);
                else if (lobeName === 'CORTEX_PARIETAL') cortexHubs.parietal.push(node);
                else if (lobeName === 'CORTEX_OCCIPITAL') cortexHubs.occipital.push(node);
                else if (lobeName === 'CORTEX_TEMPORAL') cortexHubs.temporal.push(node);
            }
            if (isCallosal) {
                if (hemisphere > 0) callosumNodes.right.push(node);
                else callosumNodes.left.push(node);
            }
        }

        const callosumPairs = Math.min(callosumNodes.left.length, callosumNodes.right.length, 32);
        for (let c = 0; c < callosumPairs; c++) {
            const a = callosumNodes.left[c];
            const b = callosumNodes.right[c];
            axonalTracts.push({
                a, b,
                ctrl: { x: (a.x + b.x) * 0.5, y: Math.min(a.y, b.y) - 18, z: 0 },
                stage: 0, isCommissural: true, isPyramidal: false, isSemantic: false
            });
        }

        for (let i = 0; i < 115; i++) {
            const u = Math.random() * Math.PI * 2;
            const v = Math.acos(2 * Math.random() - 1);
            const r = 0.72 + Math.random() * 0.28;
            const folia = Math.sin(Math.cos(v) * 28.0) * 2.5;

            neurons3D.push({
                id: `CRB_0x${(hexId++).toString(16).toUpperCase()}`,
                x: -105 + Math.sin(v) * Math.cos(u) * 58 * r + folia,
                y: -12 + Math.cos(v) * 38 * r,
                z: Math.sin(v) * Math.sin(u) * 78 * r,
                region: 'CEREBELLUM_FOLIA',
                spineStage: 0, size: 1.5, phase: Math.random() * Math.PI * 2, isHub: false, memory: null
            });
        }

        const brainstemDecussation = { leftToRight: null, rightToLeft: null, capsuleLeft: null, capsuleRight: null };
        for (let i = 0; i < 72; i++) {
            const t = i / 72;
            const angle = Math.random() * Math.PI * 2;
            const ponsBulge = Math.exp(-Math.pow((t - 0.35) * 4.5, 2)) * 12;
            const radius = (18 - t * 6) * (0.42 + Math.random() * 0.58);
            const bx = -28 - t * 14 + Math.cos(angle) * radius + (Math.cos(angle) > 0 ? ponsBulge : 0);
            const by = -45 + t * 115;
            const bz = Math.sin(angle) * radius;

            const stmNode = {
                id: `STM_0x${(hexId++).toString(16).toUpperCase()}`,
                x: bx, y: by, z: bz,
                region: t < 0.28 ? 'MESENCEPHALON' : (t < 0.62 ? 'PONS_VAROLII' : 'PYRAMIDAL_DECUSSATION'),
                spineStage: 0, size: 1.65, phase: t * 5, isHub: i % 9 === 0, memory: null
            };
            neurons3D.push(stmNode);

            if (Math.abs(t - 0.15) < 0.05 && bz > 4) brainstemDecussation.capsuleRight = stmNode;
            if (Math.abs(t - 0.15) < 0.05 && bz < -4) brainstemDecussation.capsuleLeft = stmNode;
            if (Math.abs(t - 0.85) < 0.06 && bz > 2) brainstemDecussation.leftToRight = stmNode;
            if (Math.abs(t - 0.85) < 0.06 && bz < -2) brainstemDecussation.rightToLeft = stmNode;
        }

        const SPINE_LEVELS = 84;
        const SPINE_TOP_Y = 68;
        const SPINE_TOTAL_H = 730;
        const pyramidalChainLeft = [];
        const pyramidalChainRight = [];
        const prevCordRing = [];
        const prevGanglia = { left: null, right: null };

        const getSpineCurveX = (p) => {
            const cervical = Math.sin(p * Math.PI * 2.1) * 14;
            const thoracicShift = -Math.sin(p * Math.PI) * 18;
            return -42 + cervical + thoracicShift;
        };

        for (let lvl = 0; lvl < SPINE_LEVELS; lvl++) {
            const prog = lvl / SPINE_LEVELS;
            const sy = SPINE_TOP_Y + prog * SPINE_TOTAL_H;
            const curveX = getSpineCurveX(prog);

            let spineRegion = 'SPINAL_CERVICAL';
            if (prog > 0.22 && prog <= 0.60) spineRegion = 'SPINAL_THORACIC';
            else if (prog > 0.60 && prog <= 0.76) spineRegion = 'SPINAL_LUMBAR';
            else if (prog > 0.76 && prog <= 0.84) spineRegion = 'CONUS_MEDULLARIS';
            else if (prog > 0.84) spineRegion = 'CAUDA_EQUINA';

            const cervicalSwelling = Math.exp(-Math.pow((prog - 0.14) * 12, 2)) * 2.4;
            const lumbarSwelling = Math.exp(-Math.pow((prog - 0.66) * 14, 2)) * 2.2;
            let cordRadius = 5.4 + cervicalSwelling + lumbarSwelling;
            if (prog > 0.75) cordRadius = Math.max(1.8, 5.4 * (1.0 - (prog - 0.75) * 3.2));

            const currentRing = [];
            const ringAngles = [0.65, 2.49, 3.79, 5.63];
            for (let c = 0; c < 4; c++) {
                const ang = ringAngles[c];
                const cordNode = {
                    id: `SPN_0x${(hexId++).toString(16).toUpperCase()}`,
                    x: curveX + Math.cos(ang) * cordRadius * 0.85,
                    y: sy,
                    z: Math.sin(ang) * cordRadius,
                    region: spineRegion, spineStage: prog,
                    size: c % 2 === 0 ? 1.5 : 1.3, phase: prog * 10 + c,
                    isHub: c === 0 && lvl % 4 === 0, memory: null
                };
                neurons3D.push(cordNode);
                currentRing.push(cordNode);

                if (prevCordRing[c]) {
                    axonalTracts.push({ a: prevCordRing[c], b: cordNode, stage: prog, isCommissural: false, isPyramidal: false, isPlexus: false, isSemantic: false });
                }
            }
            if (lvl % 2 === 0) {
                axonalTracts.push({ a: currentRing[0], b: currentRing[1], stage: prog, isCommissural: false, isPyramidal: false, isPlexus: false, isSemantic: false });
                axonalTracts.push({ a: currentRing[2], b: currentRing[3], stage: prog, isCommissural: false, isPyramidal: false, isPlexus: false, isSemantic: false });
            }
            for (let c = 0; c < 4; c++) prevCordRing[c] = currentRing[c];

            if (prog <= 0.82) {
                const pyrR = { id: `PYR_R_${lvl}`, x: curveX - 1.2, y: sy, z: cordRadius * 0.65, region: 'CORTICOSPINAL_TRACT', spineStage: prog, size: 1.3, phase: prog * 13, isHub: true, memory: null };
                const pyrL = { id: `PYR_L_${lvl}`, x: curveX - 1.2, y: sy, z: -cordRadius * 0.65, region: 'CORTICOSPINAL_TRACT', spineStage: prog, size: 1.3, phase: prog * 13 + 0.5, isHub: true, memory: null };
                neurons3D.push(pyrR, pyrL);
                pyramidalChainRight.push(pyrR);
                pyramidalChainLeft.push(pyrL);
            }

            if (prog < 0.97) {
                [-1, 1].forEach((side) => {
                    const sideKey = side > 0 ? 'right' : 'left';
                    const brachialBoost = Math.exp(-Math.pow((prog - 0.14) * 11, 2)) * 5.5;
                    const lumbarBoost = Math.exp(-Math.pow((prog - 0.68) * 11, 2)) * 5.0;
                    const reach = prog > 0.82 ? 12.0 : (14.5 + brachialBoost + lumbarBoost);

                    const drop1 = 4 + prog * 14;
                    const drop2 = 9 + prog * 28;
                    const drop3 = 14 + prog * 42;

                    const ganglion = { id: `DRG_${sideKey.toUpperCase()}_${hexId++}`, x: curveX - 3.5, y: sy + drop1, z: side * (cordRadius + 4.5), region: prog > 0.82 ? 'CAUDA_EQUINA_ROOT' : 'DORSAL_ROOT_GANGLION', spineStage: prog, size: 1.5, phase: prog * 9 + side, isHub: lvl % 3 === 0, memory: null };
                    const receptorMid = { id: `REC_A_${hexId++}`, x: curveX - 6.5 + Math.sin(lvl * 0.9) * 1.8, y: sy + drop2, z: side * (cordRadius + reach * 0.68), region: 'SPINAL_RECEPTOR_FIELD', spineStage: prog, size: 1.2, phase: prog * 11 + 0.7, isHub: false, memory: null };
                    const receptorTip = { id: `REC_B_${hexId++}`, x: curveX - 9.0 - Math.cos(lvl * 0.7) * 2.0, y: sy + drop3, z: side * (cordRadius + reach), region: 'PERIPHERAL_RECEPTOR', spineStage: prog, size: 1.05, phase: prog * 11 + 1.4, isHub: false, memory: null };

                    neurons3D.push(ganglion, receptorMid, receptorTip);

                    const dorsalAnchor = side > 0 ? currentRing[0] : currentRing[3];
                    const ventralAnchor = side > 0 ? currentRing[1] : currentRing[2];
                    axonalTracts.push({ a: dorsalAnchor, b: ganglion, stage: prog, isCommissural: false, isPyramidal: false, isPlexus: true, isSemantic: false });
                    axonalTracts.push({ a: ventralAnchor, b: ganglion, stage: prog, isCommissural: false, isPyramidal: false, isPlexus: true, isSemantic: false });
                    axonalTracts.push({ a: ganglion, b: receptorMid, stage: prog, isCommissural: false, isPyramidal: false, isPlexus: true, isSemantic: false });
                    axonalTracts.push({ a: receptorMid, b: receptorTip, stage: prog, isCommissural: false, isPyramidal: false, isPlexus: true, isSemantic: false });

                    if (prevGanglia[sideKey] && prog <= 0.84) {
                        axonalTracts.push({ a: prevGanglia[sideKey], b: ganglion, stage: prog, isCommissural: false, isPyramidal: false, isPlexus: false, isSemantic: false });
                    }
                    prevGanglia[sideKey] = ganglion;
                });
            }
        }

        const allCrownSources = [
            ...cortexHubs.motor.slice(0, 12),
            ...cortexHubs.frontal.slice(0, 8),
            ...cortexHubs.parietal.slice(0, 8)
        ];
        allCrownSources.forEach((cNode) => {
            const targetCapsule = cNode.z >= 0 ? brainstemDecussation.capsuleRight : brainstemDecussation.capsuleLeft;
            if (targetCapsule) {
                const ctrl = {
                    x: (cNode.x + targetCapsule.x) * 0.5 + (cNode.x > 0 ? 34 : -26),
                    y: (cNode.y + targetCapsule.y) * 0.5 - 22,
                    z: cNode.z * 0.88
                };
                axonalTracts.push({ a: cNode, b: targetCapsule, ctrl, stage: 0, isPyramidal: true, isCommissural: false, isSemantic: false });
            }
        });

        const assocPairs = Math.min(cortexHubs.frontal.length, cortexHubs.occipital.length, 10);
        for (let k = 0; k < assocPairs; k++) {
            const fNode = cortexHubs.frontal[k];
            const oNode = cortexHubs.occipital.find((o) => o.z * fNode.z > 0) || cortexHubs.occipital[k];
            if (fNode && oNode && fNode.z * oNode.z > 0) {
                axonalTracts.push({
                    a: fNode, b: oNode,
                    ctrl: { x: (fNode.x + oNode.x) * 0.5, y: Math.min(fNode.y, oNode.y) - 38, z: (fNode.z + oNode.z) * 0.55 },
                    stage: 0, isPyramidal: true, isCommissural: false, isSemantic: false
                });
            }
        }

        if (brainstemDecussation.capsuleRight && brainstemDecussation.rightToLeft && pyramidalChainLeft[0]) {
            axonalTracts.push({ a: brainstemDecussation.capsuleRight, b: brainstemDecussation.rightToLeft, stage: 0, isPyramidal: true, isCommissural: true, isSemantic: false });
            axonalTracts.push({ a: brainstemDecussation.rightToLeft, b: pyramidalChainLeft[0], stage: 0, isPyramidal: true, isCommissural: false, isSemantic: false });
        }
        if (brainstemDecussation.capsuleLeft && brainstemDecussation.leftToRight && pyramidalChainRight[0]) {
            axonalTracts.push({ a: brainstemDecussation.capsuleLeft, b: brainstemDecussation.leftToRight, stage: 0, isPyramidal: true, isCommissural: true, isSemantic: false });
            axonalTracts.push({ a: brainstemDecussation.leftToRight, b: pyramidalChainRight[0], stage: 0, isPyramidal: true, isCommissural: false, isSemantic: false });
        }
        for (let k = 0; k < pyramidalChainRight.length - 1; k++) {
            axonalTracts.push({ a: pyramidalChainRight[k], b: pyramidalChainRight[k + 1], stage: pyramidalChainRight[k + 1].spineStage, isPyramidal: true, isCommissural: false, isSemantic: false });
        }
        for (let k = 0; k < pyramidalChainLeft.length - 1; k++) {
            axonalTracts.push({ a: pyramidalChainLeft[k], b: pyramidalChainLeft[k + 1], stage: pyramidalChainLeft[k + 1].spineStage, isPyramidal: true, isCommissural: false, isSemantic: false });
        }

        const spineRegions = new Set([
            'CORTICOSPINAL_TRACT', 'SPINAL_RECEPTOR_FIELD', 'PERIPHERAL_RECEPTOR',
            'DORSAL_ROOT_GANGLION', 'CAUDA_EQUINA_ROOT', 'SPINAL_CERVICAL',
            'SPINAL_THORACIC', 'SPINAL_LUMBAR', 'CONUS_MEDULLARIS', 'CAUDA_EQUINA'
        ]);

        for (let i = 0; i < neurons3D.length; i++) {
            const n1 = neurons3D[i];
            if (spineRegions.has(n1.region)) continue;
            let connections = 0;
            const maxConns = n1.isHub ? 6 : 3;

            for (let j = i + 1; j < neurons3D.length; j++) {
                if (connections >= maxConns) break;
                const n2 = neurons3D[j];
                if (spineRegions.has(n2.region)) continue;

                if (n1.spineStage === 0 && n2.spineStage === 0 && (n1.z * n2.z < 0)) {
                    if (Math.abs(n1.x) > 40 || Math.abs(n1.y + 85) > 22) continue;
                }

                const dx = n1.x - n2.x;
                const dy = n1.y - n2.y;
                const dz = n1.z - n2.z;
                const distSq = dx * dx + dy * dy + dz * dz;
                const thresholdDist = 45;

                if (distSq < thresholdDist * thresholdDist) {
                    axonalTracts.push({
                        a: n1, b: n2, stage: 0,
                        isCommissural: (n1.z * n2.z < 0), isPyramidal: false, isSemantic: false
                    });
                    connections++;
                }
            }
        }

        for (let k = 0; k < 220; k++) {
            const tract = axonalTracts[Math.floor(Math.random() * axonalTracts.length)];
            if (tract) {
                actionPotentials.push({
                    tract,
                    t: Math.random(),
                    speed: (tract.isPyramidal ? 0.015 : 0.009) + Math.random() * 0.014,
                    isTelemetryBurst: false
                });
            }
        }
    }

    function pickSmartNeuronForMemory(targetRegion, titleAndText, seedKey = '') {
        const freeCandidates = neurons3D.filter((n) => !n.memory && isNeuronInAllowedRegion(n, targetRegion));

        if (freeCandidates.length === 0) {
            const lobeTemplates = neurons3D.filter((n) => isNeuronInAllowedRegion(n, targetRegion));
            if (lobeTemplates.length === 0) return null;
            const h = hashStringDeterministic(seedKey || titleAndText || 'node');
            const base = lobeTemplates[h % lobeTemplates.length];
            const jitter = (shift) => (((h >> shift) & 15) - 7.5) * 0.9;
            const extraNeuron = {
                ...base,
                id: `${base.id}_EXT_${neurons3D.length}`,
                x: base.x + jitter(0),
                y: base.y + jitter(4),
                z: base.z + jitter(8),
                memory: null
            };
            neurons3D.push(extraNeuron);
            return extraNeuron;
        }

        const h = hashStringDeterministic(seedKey || titleAndText || 'default');
        const hubs = freeCandidates.filter((n) => n.isHub);
        const finalPool = hubs.length > 0 ? hubs : freeCandidates;
        return finalPool[h % finalPool.length];
    }

    function pickFreeSpinalNode() {
        const spinalPool = neurons3D.filter((n) => !n.memory && n.spineStage > 0);
        if (spinalPool.length === 0) return null;
        return spinalPool[Math.floor(Math.random() * spinalPool.length)];
    }

    function bindData(backendNeurons, backendSynapses) {
        const state = getState();
        neurons3D.forEach((n) => { n.memory = null; });
        axonalTracts = axonalTracts.filter((t) => !t.isSemantic);
        axonalTracts.forEach((t) => { t.hasSpinalRelay = false; });

        const codeToNeuron = {};

        backendNeurons.forEach((mem, idx) => {
            const effectiveLobe = LOBE_ORDER.includes(mem.lobe) ? mem.lobe : 'CORTEX_FRONTAL';

            let target = neurons3D.find((n) =>
                n.id === mem.node_code &&
                !n.memory &&
                isNeuronInAllowedRegion(n, effectiveLobe)
            );

            if (!target) {
                if (effectiveLobe === 'SPINAL_LONGTERM') {
                    const spinalPool = neurons3D.filter((n) => !n.memory && isNeuronInAllowedRegion(n, 'SPINAL_LONGTERM'));
                    target = spinalPool.length > 0 ? spinalPool[idx % spinalPool.length] : null;
                } else {
                    target = pickSmartNeuronForMemory(
                        effectiveLobe,
                        mem.title || '',
                        `${mem.id || ''}_${mem.title || ''}_${idx}`
                    );
                }
            }

            if (target) {
                target.memory = mem;
                mem._mappedNodeCode = target.id;
                codeToNeuron[mem.id] = target;
                if (target.spineStage > state.spineExtension && onAutoSpineExtension) {
                    const ext = Math.min(100, Math.ceil(target.spineStage * 100) + 12);
                    onAutoSpineExtension(ext);
                }
            }
        });

        let hasCrossBrainSpineSynapse = false;
        let maxSpinalStageNeeded = 0;

        backendSynapses.forEach((syn) => {
            const nA = codeToNeuron[syn.source];
            const nB = codeToNeuron[syn.target];
            if (!nA || !nB) return;

            const aIsSpinal = nA.spineStage > 0;
            const bIsSpinal = nB.spineStage > 0;

            if (aIsSpinal !== bIsSpinal) {
                hasCrossBrainSpineSynapse = true;
                maxSpinalStageNeeded = Math.max(maxSpinalStageNeeded, nA.spineStage, nB.spineStage);
                return;
            }

            if (aIsSpinal && bIsSpinal) {
                const my = (nA.y + nB.y) * 0.5;
                const p = Math.max(0, Math.min(1, (my - 68) / 730));
                const spineCenterX = -42 + Math.sin(p * Math.PI * 2.1) * 14 - Math.sin(p * Math.PI) * 18;

                axonalTracts.push({
                    a: nA, b: nB,
                    ctrl: { x: spineCenterX, y: my, z: 0 },
                    stage: Math.max(nA.spineStage, nB.spineStage),
                    isCommissural: false, isPyramidal: false, isSemantic: true
                });
            } else {
                const mx = (nA.x + nB.x) * 0.5;
                const my = (nA.y + nB.y) * 0.5;
                const mz = (nA.z + nB.z) * 0.5;

                axonalTracts.push({
                    a: nA, b: nB,
                    ctrl: { x: mx * 0.92, y: my * 0.94, z: mz * 0.92 },
                    stage: 0, isCommissural: true, isPyramidal: false, isSemantic: true
                });
            }
        });

        if (hasCrossBrainSpineSynapse) {
            axonalTracts.forEach((t) => {
                if (t.isPyramidal && t.stage <= maxSpinalStageNeeded) {
                    t.hasSpinalRelay = true;
                }
            });
        }

        emitStats();
    }

    function emitStats() {
        if (!onStatsChange) return;
        const state = getState();
        const visibleNeurons = neurons3D.filter((n) => n.spineStage <= state.spineExtension);
        const activeCount = neurons3D.filter((n) => n.memory !== null).length;
        const activeTracts = axonalTracts.filter((t) => t.stage <= state.spineExtension).length;
        onStatsChange({
            activeCount,
            latentCount: Math.max(0, visibleNeurons.length - activeCount),
            tractCount: activeTracts
        });
    }

    function triggerPulse() {
        const state = getState();
        const activeNode = neurons3D.find((n) => n.memory && n.memory.id === state.activeNeuronId);
        const candidateTracts = axonalTracts.filter((t) => {
            if (t.stage > state.spineExtension) return false;
            if (activeNode && (t.a === activeNode || t.b === activeNode)) return true;
            return t.isPyramidal || t.isSemantic;
        });
        const pool = candidateTracts.length > 0 ? candidateTracts : axonalTracts;
        if (pool.length === 0) return;

        for (let i = 0; i < 4; i++) {
            const tr = pool[Math.floor(Math.random() * pool.length)];
            if (tr) {
                actionPotentials.push({
                    tract: tr, t: 0,
                    speed: 0.032 + Math.random() * 0.02,
                    isTelemetryBurst: true
                });
            }
        }
        if (actionPotentials.length > 260) {
            actionPotentials.splice(0, actionPotentials.length - 220);
        }
    }

    function focusNeuronByMemId(memId) {
        const neuronObj = neurons3D.find((n) => n.memory && n.memory.id === memId);
        if (!neuronObj) return null;
        cam.targetYaw = Math.atan2(-neuronObj.z, neuronObj.x) - Math.PI / 2;
        cam.targetPanY = Math.max(-240, Math.min(40, -neuronObj.y * 0.45));
        cam.targetZoom = 1.05;
        return neuronObj;
    }

    function resetView() {
        cam.targetYaw = -0.58;
        cam.targetPitch = 0.12;
        cam.targetPanY = -10;
        cam.targetZoom = 1.0;
    }

    function animateSpineFocus(expanded) {
        if (expanded) {
            cam.targetPanY = -170;
            cam.targetZoom = 0.62;
        } else {
            resetView();
        }
    }

    function hideTooltip() {
        if (tooltipEl) tooltipEl.classList.add('hidden');
    }

    function updateHoveredNeuronAt(mx, my) {
        const state = getState();
        const activeIsolated = isolatedLobe !== null ? isolatedLobe : (state.isolatedLobe || null);
        let closest = null;
        let minDistSq = 260;
        for (let i = 0; i < neurons3D.length; i++) {
            const n = neurons3D[i];
            if (n.spineStage > state.spineExtension || n._sx === undefined) continue;
            const d2 = (mx - n._sx) ** 2 + (my - n._sy) ** 2;
            let weight = 1.0;
            if (n.memory) {
                const memLobe = LOBE_ORDER.includes(n.memory.lobe) ? n.memory.lobe : 'CORTEX_FRONTAL';
                weight = (activeIsolated && memLobe !== activeIsolated) ? 1.15 : 0.36;
            }
            const weightedD2 = d2 * weight;
            if (weightedD2 < minDistSq) {
                minDistSq = weightedD2;
                closest = n;
            }
        }

        cam.hoveredNeuron = closest;
        container.style.cursor = closest ? 'pointer' : 'grab';

        if (!tooltipEl) return;
        if (closest) {
            const lobeCfg = getLobeStyle(closest.region);
            tooltipEl.classList.remove('hidden');
            tooltipEl.style.left = `${Math.max(12, Math.min(bWidth - 270, mx + 16))}px`;
            tooltipEl.style.top = `${Math.max(70, Math.min(bHeight - 115, my + 16))}px`;
            const idEl = document.getElementById('tt-node-id');
            const regEl = document.getElementById('tt-region');
            const stEl = document.getElementById('tt-state');
            const coEl = document.getElementById('tt-coords');
            if (idEl) idEl.textContent = closest.id;
            if (regEl) {
                regEl.textContent = closest.region;
                regEl.style.color = lobeCfg ? lobeCfg.hex : '#e2e8f0';
            }
            if (stEl) {
                if (closest.memory) {
                    stEl.textContent = `LAVAGNA: ${closest.memory.title.replace(/_/g, ' ')}`;
                    stEl.className = 'text-white text-11 font-semibold';
                } else {
                    stEl.textContent = 'STATO: LATENTE // Tocca per creare lavagna';
                    stEl.className = 'text-slate-300 text-11';
                }
            }
            if (coEl) coEl.textContent = `XYZ: [${closest.x.toFixed(1)}, ${closest.y.toFixed(1)}, ${closest.z.toFixed(1)}]`;
        } else {
            tooltipEl.classList.add('hidden');
        }
    }

    function renderFrame(timestamp) {
        if (bWidth === 0 || bHeight === 0) return;

        const state = getState();
        const t = timestamp * 0.001;
        ctx.clearRect(0, 0, bWidth, bHeight);

        if (cam.targetYaw !== null) {
            cam.yaw += (cam.targetYaw - cam.yaw) * 0.08;
            if (Math.abs(cam.targetYaw - cam.yaw) < 0.01) cam.targetYaw = null;
        } else if (!cam.isDragging && state.searchHighlightNodeIds.size === 0) {
            cam.yaw += 0.0014;
        }

        if (cam.targetPitch !== null) {
            cam.pitch += (cam.targetPitch - cam.pitch) * 0.08;
            if (Math.abs(cam.targetPitch - cam.pitch) < 0.01) cam.targetPitch = null;
        }
        if (cam.targetPanY !== null) {
            cam.panY += (cam.targetPanY - cam.panY) * 0.08;
            if (Math.abs(cam.targetPanY - cam.panY) < 0.5) cam.targetPanY = null;
        }
        if (cam.targetZoom !== null) {
            cam.zoom += (cam.targetZoom - cam.zoom) * 0.08;
            if (Math.abs(cam.targetZoom - cam.zoom) < 0.01) cam.targetZoom = null;
        }

        const effectiveZoom = cam.zoom * baseScale;
        const cx = bWidth * 0.5;
        const cy = bHeight * 0.53 + cam.panY * effectiveZoom;
        const [r1, g1, b1] = state.palette.rgb1;
        const [r2, g2, b2] = state.palette.rgb2;

        const cosY = Math.cos(cam.yaw), sinY = Math.sin(cam.yaw);
        const cosP = Math.cos(cam.pitch), sinP = Math.sin(cam.pitch);
        const fov = 780;

        for (let i = 0; i < neurons3D.length; i++) {
            const n = neurons3D[i];
            if (n.spineStage > state.spineExtension) {
                n._sx = undefined;
                continue;
            }
            const x1 = n.x * cosY - n.z * sinY;
            const z1 = n.z * cosY + n.x * sinY;
            const y2 = n.y * cosP - z1 * sinP;
            const z2 = z1 * cosP + n.y * sinP;
            const scale = (fov / (fov + z2)) * effectiveZoom;
            n._sx = cx + x1 * scale;
            n._sy = cy + y2 * scale;
            n._sz = z2;
            n._scale = scale;
        }

        const projectPoint = (pt) => {
            const x1 = pt.x * cosY - pt.z * sinY;
            const z1 = pt.z * cosY + pt.x * sinY;
            const y2 = pt.y * cosP - z1 * sinP;
            const z2 = z1 * cosP + pt.y * sinP;
            const scale = (fov / (fov + z2)) * effectiveZoom;
            return { sx: cx + x1 * scale, sy: cy + y2 * scale };
        };

        // 1. Tratti locali corticali
        ctx.lineWidth = 0.65;
        ctx.strokeStyle = `rgba(${r1},${g1},${b1},0.13)`;
        ctx.beginPath();
        for (let i = 0; i < axonalTracts.length; i++) {
            const tract = axonalTracts[i];
            if (tract.stage > state.spineExtension || tract.isSemantic || tract.isCommissural || tract.isPyramidal || tract.isPlexus) continue;
            if (tract.a._sx === undefined || tract.b._sx === undefined) continue;
            ctx.moveTo(tract.a._sx, tract.a._sy);
            ctx.lineTo(tract.b._sx, tract.b._sy);
        }
        ctx.stroke();

        // 2. Plessi spinali
        ctx.lineWidth = 0.88;
        ctx.strokeStyle = `rgba(${r1},${g1},${b1},0.28)`;
        ctx.beginPath();
        for (let i = 0; i < axonalTracts.length; i++) {
            const tract = axonalTracts[i];
            if (tract.stage > state.spineExtension || !tract.isPlexus) continue;
            if (tract.a._sx === undefined || tract.b._sx === undefined) continue;
            ctx.moveTo(tract.a._sx, tract.a._sy);
            ctx.lineTo(tract.b._sx, tract.b._sy);
        }
        ctx.stroke();

        // 3. Tratti piramidali / associativi
        ctx.lineWidth = 1.15;
        ctx.strokeStyle = `rgba(${r2},${g2},${b2},0.38)`;
        ctx.beginPath();
        for (let i = 0; i < axonalTracts.length; i++) {
            const tract = axonalTracts[i];
            if (tract.stage > state.spineExtension || !tract.isPyramidal) continue;
            if (tract.a._sx === undefined || tract.b._sx === undefined) continue;
            ctx.moveTo(tract.a._sx, tract.a._sy);
            if (tract.ctrl) {
                const cp = projectPoint(tract.ctrl);
                tract._cpx = cp.sx;
                tract._cpy = cp.sy;
                ctx.quadraticCurveTo(cp.sx, cp.sy, tract.b._sx, tract.b._sy);
            } else {
                ctx.lineTo(tract.b._sx, tract.b._sy);
            }
        }
        ctx.stroke();

        // 4. Fibre commissurali (corpo calloso)
        ctx.lineWidth = 0.95;
        ctx.strokeStyle = `rgba(${r2},${g2},${b2},0.26)`;
        ctx.beginPath();
        for (let i = 0; i < axonalTracts.length; i++) {
            const tract = axonalTracts[i];
            if (tract.stage > state.spineExtension || !tract.isCommissural || tract.isSemantic || tract.isPyramidal) continue;
            if (tract.a._sx === undefined || tract.b._sx === undefined) continue;
            ctx.moveTo(tract.a._sx, tract.a._sy);
            if (tract.ctrl) {
                const cp = projectPoint(tract.ctrl);
                tract._cpx = cp.sx;
                tract._cpy = cp.sy;
                ctx.quadraticCurveTo(cp.sx, cp.sy, tract.b._sx, tract.b._sy);
            } else {
                ctx.lineTo(tract.b._sx, tract.b._sy);
            }
        }
        ctx.stroke();

        // 5. Sinapsi semantiche
        ctx.lineWidth = 1.55;
        ctx.strokeStyle = 'rgba(255,255,255,0.62)';
        ctx.beginPath();
        for (let i = 0; i < axonalTracts.length; i++) {
            const tract = axonalTracts[i];
            if (!tract.isSemantic || tract.stage > state.spineExtension) continue;
            if (tract.a._sx === undefined || tract.b._sx === undefined) continue;
            ctx.moveTo(tract.a._sx, tract.a._sy);
            if (tract.ctrl) {
                const cp = projectPoint(tract.ctrl);
                tract._cpx = cp.sx;
                tract._cpy = cp.sy;
                ctx.quadraticCurveTo(cp.sx, cp.sy, tract.b._sx, tract.b._sy);
            } else {
                ctx.lineTo(tract.b._sx, tract.b._sy);
            }
        }
        ctx.stroke();

        // 6. Relay spinali
        ctx.lineWidth = 1.65;
        ctx.strokeStyle = 'rgba(255,255,255,0.36)';
        ctx.beginPath();
        for (let i = 0; i < axonalTracts.length; i++) {
            const tract = axonalTracts[i];
            if (!tract.hasSpinalRelay || tract.stage > state.spineExtension) continue;
            if (tract.a._sx === undefined || tract.b._sx === undefined) continue;
            ctx.moveTo(tract.a._sx, tract.a._sy);
            if (tract.ctrl) {
                const cp = projectPoint(tract.ctrl);
                tract._cpx = cp.sx;
                tract._cpy = cp.sy;
                ctx.quadraticCurveTo(cp.sx, cp.sy, tract.b._sx, tract.b._sy);
            } else {
                ctx.lineTo(tract.b._sx, tract.b._sy);
            }
        }
        ctx.stroke();

        // 7. Potenziali d'azione
        ctx.fillStyle = 'rgba(255,255,255,0.92)';
        ctx.beginPath();
        for (let k = actionPotentials.length - 1; k >= 0; k--) {
            const ap = actionPotentials[k];
            ap.t += ap.speed;
            if (ap.t > 1) {
                if (ap.isTelemetryBurst) {
                    actionPotentials.splice(k, 1);
                    continue;
                }
                ap.t = 0;
            }
            if (ap.tract.stage > state.spineExtension) continue;
            const a = ap.tract.a, b = ap.tract.b;
            if (a._sx === undefined || b._sx === undefined) continue;
            let px, py;
            if (ap.tract.ctrl && ap.tract._cpx !== undefined) {
                const u = 1 - ap.t;
                px = u * u * a._sx + 2 * u * ap.t * ap.tract._cpx + ap.t * ap.t * b._sx;
                py = u * u * a._sy + 2 * u * ap.t * ap.tract._cpy + ap.t * ap.t * b._sy;
            } else {
                px = a._sx + (b._sx - a._sx) * ap.t;
                py = a._sy + (b._sy - a._sy) * ap.t;
            }
            const rad = (ap.isTelemetryBurst ? 2.4 : 1.35) * effectiveZoom;
            ctx.moveTo(px + rad, py);
            ctx.arc(px, py, rad, 0, Math.PI * 2);
        }
        ctx.fill();

        // 8. Neuroni latenti (sprite sferici pre-renderizzati)
        const specialNodes = [];
        for (let i = 0; i < neurons3D.length; i++) {
            const n = neurons3D[i];
            if (n._sx === undefined) continue;

            const isHovered = cam.hoveredNeuron === n;
            const isMemoryNode = Boolean(n.memory);
            const isSearchMatch = state.searchHighlightNodeIds.has(n.id);

            if (isMemoryNode || isHovered || isSearchMatch) {
                specialNodes.push(n);
                continue;
            }

            const depthFactor = Math.max(0.28, Math.min(1.0, (240 - n._sz) / 380));
            ctx.globalAlpha = depthFactor;

            const sprite = neuronSprites[getNeuronSpriteKey(n.region)] || neuronSprites.ACCENT_1;
            const drawR = Math.max(2.0, n.size * n._scale * 2.25);
            ctx.drawImage(sprite, n._sx - drawR, n._sy - drawR, drawR * 2, drawR * 2);
        }
        ctx.globalAlpha = 1.0;

        // 9. Neuroni attivi / evidenziati / hover (con supporto isolamento ambiente)
        const activeIsolated = isolatedLobe !== null ? isolatedLobe : (state.isolatedLobe || null);
        for (let i = 0; i < specialNodes.length; i++) {
            const n = specialNodes[i];
            const isHovered = cam.hoveredNeuron === n;
            const isMemoryNode = Boolean(n.memory);
            const isSelected = isMemoryNode && n.memory.id === state.activeNeuronId;
            const isSearchMatch = state.searchHighlightNodeIds.has(n.id);
            const effectiveMemLobe = isMemoryNode
                ? (LOBE_ORDER.includes(n.memory.lobe) ? n.memory.lobe : 'CORTEX_FRONTAL')
                : n.region;
            const isDimmedByIsolation = Boolean(
                activeIsolated && isMemoryNode && effectiveMemLobe !== activeIsolated && !isHovered && !isSearchMatch
            );
            const lobeCfg = getLobeStyle(effectiveMemLobe);

            const activePulse = isDimmedByIsolation
                ? 1.7
                : (isSelected ? (3.2 + Math.sin(t * 6) * 0.4) : (isHovered || isSearchMatch ? 3.0 : 2.1));
            const radius = n.size * n._scale * activePulse;
            const rgbStr = lobeCfg ? lobeCfg.rgbStr : `${r1},${g1},${b1}`;

            ctx.globalAlpha = isDimmedByIsolation ? 0.18 : 1.0;

            ctx.fillStyle = `rgba(${rgbStr},${isSelected && !isDimmedByIsolation ? 0.45 : 0.32})`;
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, radius * 2.8, 0, Math.PI * 2);
            ctx.fill();

            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, radius, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.globalAlpha = 1.0;
    }

    function loop(timestamp) {
        const state = getState();
        if (!paused && !document.hidden && !state.cortexOpen) {
            renderFrame(timestamp);
        }
        rafId = requestAnimationFrame(loop);
    }

    function resize() {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const rect = container.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            bWidth = rect.width;
            bHeight = rect.height;
            baseScale = computeResponsiveBaseScale(bWidth, bHeight);
            canvas.width = Math.floor(bWidth * dpr);
            canvas.height = Math.floor(bHeight * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
    }

    function setPaused(nextPaused) {
        paused = Boolean(nextPaused);
        if (paused) hideTooltip();
    }

    function setIsolatedLobe(lobeKey) {
        isolatedLobe = LOBE_ORDER.includes(lobeKey) ? lobeKey : null;
    }

    // Eventi Pointer & Wheel sul contenitore 3D
    container.addEventListener('pointerdown', (e) => {
        if (getState().cortexOpen) return;
        if (onPointerDownOutsideSearch) onPointerDownOutsideSearch();
        container.setPointerCapture(e.pointerId);
        cam.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (cam.activePointers.size >= 2) {
            const pts = Array.from(cam.activePointers.values());
            cam.lastPinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
            cam.isDragging = false;
            return;
        }

        cam.isDragging = true;
        cam.dragMoved = false;
        cam.targetYaw = null;
        cam.targetPanY = null;
        cam.targetZoom = null;
        cam.lastX = e.clientX;
        cam.lastY = e.clientY;
    });

    container.addEventListener('pointermove', (e) => {
        if (getState().cortexOpen) return;
        if (cam.activePointers.has(e.pointerId)) {
            cam.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        }

        if (cam.activePointers.size >= 2) {
            const pts = Array.from(cam.activePointers.values());
            const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
            if (cam.lastPinchDist) {
                cam.zoom = Math.max(0.45, Math.min(2.6, cam.zoom * (dist / cam.lastPinchDist)));
            }
            cam.lastPinchDist = dist;
            return;
        }

        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;

        if (cam.isDragging) {
            const dx = e.clientX - cam.lastX;
            const dy = e.clientY - cam.lastY;
            if (Math.abs(dx) > 4 || Math.abs(dy) > 4) cam.dragMoved = true;
            cam.yaw += dx * 0.0065;
            cam.pitch = Math.max(-1.1, Math.min(1.1, cam.pitch + dy * 0.0065));
            cam.lastX = e.clientX;
            cam.lastY = e.clientY;
            hideTooltip();
            return;
        }

        updateHoveredNeuronAt(mx, my);
    });

    function handlePointerEnd(e) {
        cam.activePointers.delete(e.pointerId);
        if (cam.activePointers.size < 2) cam.lastPinchDist = null;

        if (cam.isDragging && !cam.dragMoved && !getState().cortexOpen) {
            const rect = canvas.getBoundingClientRect();
            updateHoveredNeuronAt(e.clientX - rect.left, e.clientY - rect.top);
            if (cam.hoveredNeuron) {
                const clicked = cam.hoveredNeuron;
                hideTooltip();
                if (clicked.memory) {
                    if (onSelectExistingNeuron) onSelectExistingNeuron(clicked.memory, clicked.id);
                } else {
                    if (onCreateNeuronOnNode) onCreateNeuronOnNode(clicked);
                }
            }
        }
        cam.isDragging = false;
    }

    container.addEventListener('pointerup', handlePointerEnd);
    container.addEventListener('pointercancel', handlePointerEnd);

    container.addEventListener('wheel', (e) => {
        if (getState().cortexOpen) return;
        e.preventDefault();
        cam.targetZoom = null;
        const factor = e.deltaY < 0 ? 1.08 : 0.92;
        cam.zoom = Math.max(0.45, Math.min(2.6, cam.zoom * factor));
    }, { passive: false });

    return {
        init() {
            rebuildSprites();
            buildAnatomicalConnectome();
            resize();
            if (!rafId) rafId = requestAnimationFrame(loop);
        },
        rebuildSprites,
        bindData,
        emitStats,
        resize,
        resetView,
        animateSpineFocus,
        focusNeuronByMemId,
        triggerPulse,
        setPaused,
        setIsolatedLobe,
        hideTooltip,
        pickSmartNeuronForMemory,
        pickFreeSpinalNode
    };
}
