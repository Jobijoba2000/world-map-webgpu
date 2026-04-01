import { width, height, textContext, gpuContext, device } from '../core/gpuContext.js';
import { zoomState, isOrthographic, orthoRotate, morphState } from '../core/camera.js';
import { drawPolygons, drawThickLines, drawTextFull, drawGlobeBackground, drawThickCircle, resetUniformRing } from './shaders.js';
import { buffer as gpuBuffer } from './gpu.js';
import { appState } from '../state/appState.js';
import { parseHexColor } from '../math/geoUtils.js';

let currentMonth   = '07_july';
let currentVariant = 'extreme';

// ─── Satellite texture ────────────────────────────────────────────────────────
// Importé dynamiquement depuis gpu.js — mais device doit être prêt d'abord.
// On utilise un wrapper qui sera initialisé au premier appel.
let satelliteTextureFn = null;
let isSatelliteLoading = false;
const satelliteImage = new Image();
satelliteImage.crossOrigin = 'anonymous';

function getSatelliteTexture() {
    if (!satelliteTextureFn) {
        // Texture 1×1 noire par défaut
        const { texture } = await_import_gpu();
        satelliteTextureFn = texture();
    }
    return satelliteTextureFn;
}

// Import dynamique pour éviter la circularité au chargement
let _gpuMod = null;
async function importGpu() {
    if (!_gpuMod) _gpuMod = await import('./gpu.js');
    return _gpuMod;
}

// Initialisation synchrone de la texture satellite (appelée après initGPU)
export function initSatelliteTexture() {
    import('./gpu.js').then(mod => {
        satelliteTextureFn = mod.texture();
    });
}

satelliteImage.onload = () => {
    isSatelliteLoading = false;
    if (satelliteTextureFn) {
        satelliteTextureFn({ data: satelliteImage });
    }
};

function updateSatelliteSource() {
    if (!appState.get('showSatellite')) return;
    isSatelliteLoading = true;
    satelliteImage.src = `/textures/satellite/${currentMonth}/${currentVariant}.jpg`;
}

export function ensureSatelliteLoaded() {
    if (appState.get('showSatellite') && !satelliteImage.src) updateSatelliteSource();
}
export function setSatelliteVariant(v) { currentVariant = v; updateSatelliteSource(); }
export function setSatelliteMonth(m)   { currentMonth   = m; updateSatelliteSource(); }

// ─── Dense outline ────────────────────────────────────────────────────────────
export function getDenseOutline() {
    const ring = [];
    const step = 2;
    for (let lon = -180; lon <= 180; lon += step) ring.push([lon, -90]);
    for (let lat = -90;  lat <= 90;  lat += step) ring.push([180, lat]);
    for (let lon = 180;  lon >= -180; lon -= step) ring.push([lon, 90]);
    for (let lat = 90;   lat >= -90;  lat -= step) ring.push([-180, lat]);
    return [ring];
}

// ─── Circle geometry (globe outline) ─────────────────────────────────────────
function buildCircleData(n = 128) {
    // Interleaved: [pA.xy, pB.xy, dir] × 6 verts per segment (2 triangles)
    const verts = [];
    for (let i = 0; i < n; i++) {
        const a1 = (i       / n) * Math.PI * 2;
        const a2 = ((i + 1) / n) * Math.PI * 2;
        const p1 = [Math.cos(a1), Math.sin(a1)];
        const p2 = [Math.cos(a2), Math.sin(a2)];
        // Triangle 1
        verts.push(...p1, ...p2,  1.0, 0,  // pA, pB, dir, pad
                   ...p1, ...p2, -1.0, 0,
                   ...p2, ...p1,  1.0, 0);
        // Triangle 2
        verts.push(...p2, ...p1,  1.0, 0,
                   ...p2, ...p1, -1.0, 0,
                   ...p1, ...p2, -1.0, 0);
    }
    return new Float32Array(verts);
}

// ─── createRenderer ───────────────────────────────────────────────────────────
export function createRenderer(deps) {
    const {
        getRenderList, getLoadedRegions, getExclusiveFocusMode,
        getGraticuleRenderData, getBgRenderData,
        getOutlineHorizontalData, getOutlineVerticalData,
        getTextRenderList, fontAtlas
    } = deps;

    // Globe circle geometry — buffer unique partagé
    const circleData = buildCircleData(128);
    const circleVertexBuffer = gpuBuffer(circleData);
    const circleCount        = circleData.length / 5; // 5 floats per vertex

    // Couleurs (cache depuis appState)
    let strokeColor        = parseHexColor(appState.get('borderColor'));
    let gratColor          = parseHexColor(appState.get('gratColor'));
    let gratOpacityParam   = appState.get('gratOpacity');
    let outlineThickBase   = appState.get('borderWidth');
    let graticulesEnabled  = appState.get('graticulesEnabled');
    let mapBackgroundColor = parseHexColor(appState.get('mapBackgroundColor'));
    let labelColor         = parseHexColor(appState.get('fontColor')        || '#ffffff');
    let labelHaloColor     = parseHexColor(appState.get('fontOutlineColor') || '#000000');
    let labelHaloThick     = appState.get('fontOutlineWidth') || 2.0;

    appState.subscribe((_, key, value) => {
        switch (key) {
            case 'mapBackgroundColor': mapBackgroundColor = parseHexColor(value); break;
            case 'gratColor':         gratColor          = parseHexColor(value); break;
            case 'gratOpacity':       gratOpacityParam   = value; break;
            case 'borderColor':       strokeColor        = parseHexColor(value); break;
            case 'borderWidth':       outlineThickBase   = value; break;
            case 'fontColor':         labelColor         = parseHexColor(value); break;
            case 'fontOutlineColor':  labelHaloColor     = parseHexColor(value); break;
            case 'fontOutlineWidth':  labelHaloThick     = value; break;
            case 'graticulesEnabled': graticulesEnabled  = value; break;
        }
    });

    // Après init GPU, on crée la texture satellite
    initSatelliteTexture();

    return function redraw() {
        // ── Début frame ──────────────────────────────────────────────────────
        resetUniformRing();

        const uTranslate  = [zoomState.x, zoomState.y];
        const uScale      = zoomState.k;
        const outlineColor = parseHexColor(appState.get('outlineColor'));

        const dynamicThickness = 1.0 * Math.pow(Math.min(zoomState.k, 2000), 0.256);
        const gratThickness    = 1.2 * Math.pow(Math.min(zoomState.k, 150),  0.23);

        const loadedRegions    = getLoadedRegions();
        const isAnyLoaded      = loadedRegions.size > 0;
        const exclusiveMode    = getExclusiveFocusMode();
        const currentQuality   = appState.get('default_quality') || '10m';
        const showSatellite    = appState.get('showSatellite');
        const showStrokes      = appState.get('showStrokes');
        const showLabels       = appState.get('showLabels');
        const showColors       = appState.get('showColors');

        const satTex = satelliteTextureFn || { _gpuView: null, _gpuSampler: null };

        // ── Base props (partagés) ─────────────────────────────────────────────
        const baseProps = {
            uFrom: morphState.uFrom, uTo: morphState.uTo, uMorph: morphState.uMorph,
            uTranslate, uScale,
            uResolution: [width, height],
            uRotate:     orthoRotate,
            uOpacity:    1.0,
            uOffset:     0.0,
            uShowSatellite: showSatellite ? 1.0 : 0.0,
            uSatelliteTexture: satTex,
        };

        // ── Collecte render lists ─────────────────────────────────────────────
        const bgTri = [], fgTri = [], bgLines = [], fgLines = [];

        getRenderList().forEach(item => {
            if (item.isRegion) {
                if (currentQuality === '50m' || currentQuality === '110m') return;
                if (!loadedRegions.has(item.parentIso)) return;
            }

            let itemOpacity = 1.0;
            if (!item.isRegion && isAnyLoaded) {
                const focused = loadedRegions.has(item.feature.iso);
                itemOpacity = exclusiveMode ? (focused ? 1.0 : 0.0) : (focused ? 1.0 : 0.4);
            }

            const tData = {
                posMercator: item.posMercator, posNE2: item.posNE2,
                posMollweide: item.posMollweide, posLonLat: item.posLonLat,
                colors: item.colors, uv: item.uv,
                count: item.count, uOpacity: itemOpacity,
            };
            if (item.isRegion) fgTri.push(tData); else bgTri.push(tData);

            if (item.lineVertexBuffer && item.elements) {
                const lData = {
                    lineVertexBuffer: item.lineVertexBuffer,
                    elements: item.elements,
                    uThickness: dynamicThickness,
                    uColor: strokeColor,
                    uOpacity: (item.isRegion && exclusiveMode) ? 1.0 : itemOpacity,
                };
                if (item.isRegion) fgLines.push(lData); else bgLines.push(lData);
            }
        });

        const graticuleData       = getGraticuleRenderData();
        const bgRenderData        = getBgRenderData();
        const outlineHorizontal   = getOutlineHorizontalData();
        const outlineVertical     = getOutlineVerticalData();

        // ── Globe opacity ────────────────────────────────────────────────────
        let globeOpacity = 0.0;
        if (morphState.uFrom === 3.0 && morphState.uTo === 3.0) globeOpacity = 1.0;
        else if (morphState.uFrom === 3.0) globeOpacity = 1.0 - morphState.uMorph;
        else if (morphState.uTo   === 3.0) globeOpacity = morphState.uMorph;

        // ── Encoder WebGPU ────────────────────────────────────────────────────
        const encoder = device.createCommandEncoder({ label: 'frame' });
        const view    = gpuContext.getCurrentTexture().createView();

        const pass = encoder.beginRenderPass({
            colorAttachments: [{
                view,
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
                loadOp:  'clear',
                storeOp: 'store',
            }],
        });

        const mkProps = (extra = {}) => ({ ...baseProps, ...extra });

        // ── Globe background ──────────────────────────────────────────────────
        if (globeOpacity > 0.0) {
            drawGlobeBackground(pass, {
                uRadius: 160.0 * zoomState.k, uStrokeWidth: 0,
                uCenter: [width / 2, height / 2],
                uResolution: [width, height],
                uColor: mapBackgroundColor, uStrokeColor: [0, 0, 0],
                uOpacity: globeOpacity,
            });
            if (morphState.uTo !== 0.0) {
                drawThickCircle(pass, {
                    circleVertexBuffer, count: circleCount,
                    uRadius: 160.0 * zoomState.k, uThickness: dynamicThickness * 2.0,
                    uCenter: [width / 2, height / 2],
                    uResolution: [width, height],
                    uColor: outlineColor, uOpacity: globeOpacity,
                });
            }
        }

        // ─ drawElements helper ────────────────────────────────────────────────
        const drawElements = (triList, lineList, overrideColor) => {
            if (triList.length > 0 && (showColors || showSatellite)) {
                drawPolygons(pass, triList.map(t => mkProps(t)));
            }
            if (lineList.length > 0 && showStrokes) {
                drawThickLines(pass, lineList.map(l => mkProps({
                    ...l, uColor: overrideColor || l.uColor || strokeColor,
                })));
            }
        };

        // ── Background (océan plat) ───────────────────────────────────────────
        if (bgRenderData && (morphState.uTo !== 3.0 || showSatellite) && (showColors || showSatellite)) {
            drawPolygons(pass, [mkProps(bgRenderData)]);
        }

        // ── Graticules ────────────────────────────────────────────────────────
        if (graticulesEnabled && graticuleData && morphState.uTo !== 3.0) {
            drawThickLines(pass, [mkProps({
                ...graticuleData,
                uThickness: gratThickness,
                uColor: gratColor,
                uOpacity: gratOpacityParam,
            })]);
        }

        // ── Contour carte ──────────────────────────────────────────────────────
        if (morphState.uTo !== 3.0) {
            if (outlineHorizontal) {
                drawThickLines(pass, [mkProps({ ...outlineHorizontal, uThickness: dynamicThickness * 2.0, uColor: outlineColor, uOpacity: 1.0 })]);
            }
            if (outlineVertical) {
                drawThickLines(pass, [mkProps({ ...outlineVertical, uThickness: dynamicThickness * 2.0, uColor: outlineColor, uOpacity: 1.0 })]);
            }
        }

        // ── Pays + bordures ────────────────────────────────────────────────────
        drawElements(bgTri, bgLines, null);
        drawElements(fgTri, fgLines, null);

        pass.end();
        device.queue.submit([encoder.finish()]);

        // ── Labels (canvas 2D — inchangé) ───────────────────────────────────
        // Note: drawText WebGPU est disponible mais on conserve la passe séparée
        // via un nouvel encoder pour les labels GPU
        if (showLabels) {
            const textEncoder = device.createCommandEncoder({ label: 'text-frame' });
            const textPass = textEncoder.beginRenderPass({
                colorAttachments: [{
                    view,
                    loadOp: 'load',   // NE PAS clear — on ajoute par-dessus
                    storeOp: 'store',
                }],
            });

            textContext.clearRect(0, 0, width, height);
            const textRenderList = getTextRenderList();
            const activeText = [];

            textRenderList.forEach(item => {
                if (item.isRegion) {
                    if (currentQuality === '50m' || currentQuality === '110m' || !loadedRegions.has(item.parentIso)) return;
                }
                let labelOpacity = 1.0;
                if (!item.isRegion && loadedRegions.size > 0) {
                    const focused = loadedRegions.has(item.iso);
                    labelOpacity = exclusiveMode ? (focused ? 1.0 : 0.0) :
                        (focused ? (currentQuality === '10m' ? 0.2 : 1.0) : 0.4);
                }
                if (item.positions && item.count > 0) {
                    activeText.push({
                        ...baseProps,
                        uPositions:  item.positions,
                        uUvs:        item.uvs,
                        aMercator:   item.aMercator,
                        aNE2:        item.aNE2,
                        aMollweide:  item.aMollweide,
                        aLonLat:     item.aLonLat,
                        uFontAtlas:  fontAtlas.texture,
                        uColor:      labelColor,
                        uHaloColor:  labelHaloColor,
                        uHaloThick:  labelHaloThick,
                        uAtlasSize:  [fontAtlas.texSize, fontAtlas.texSize],
                        uSizeMerc:   (item.sizes?.[0] !== undefined) ? item.sizes[0] : (item.size || 1.0),
                        uSizeNE2:    (item.sizes?.[1] !== undefined) ? item.sizes[1] : (item.size || 1.0),
                        uSizeMoll:   (item.sizes?.[2] !== undefined) ? item.sizes[2] : (item.size || 1.0),
                        uSizeOrtho:  (item.sizes?.[3] !== undefined) ? item.sizes[3] : (item.size || 1.0),
                        uOpacity:    labelOpacity,
                        count:       item.count,
                    });
                }
            });

            if (activeText.length > 0) {
                drawTextFull(textPass, activeText);
            }

            textPass.end();
            device.queue.submit([textEncoder.finish()]);
        }
    };
}
