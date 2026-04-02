import { width, height, gpuCanvas as webglCanvas } from './gpuContext.js';

let isAutoRotating = false;
let autoRotationRequestId = null;

export function toggleAutoRotation() {
    isAutoRotating = !isAutoRotating;
    if (isAutoRotating) {
        animateAutoRotation();
    } else {
        stopAutoRotation();
    }
}

export function stopAutoRotation() {
    isAutoRotating = false;
    if (autoRotationRequestId) {
        cancelAnimationFrame(autoRotationRequestId);
        autoRotationRequestId = null;
    }
}

function animateAutoRotation() {
    if (!isAutoRotating) return;

    orthoRotate[0] -= 0.5; // Fixed rotation speed (West to East)
    requestRedraw();
    autoRotationRequestId = requestAnimationFrame(animateAutoRotation);
}

const _projParam = new URLSearchParams(window.location.search).get('projection') || 'mercator';

const pMap = { 'mercator': 0.0, 'naturalearth2': 1.0, 'mollweide': 2.0, 'orthographic': 3.0 };
const initialU = pMap[_projParam] !== undefined ? pMap[_projParam] : 0.0;

// Projections mapping to shader indices: 0 = Mercator, 1 = Natural Earth 2, 2 = Mollweide, 3 = Orthographic
export const morphState = { uFrom: initialU, uTo: initialU, uMorph: 1.0 };

export let isOrthographic = _projParam === 'orthographic';
export const orthoRotate = [0.0, 0.0];
// To be used by other modules to know if we are rotating
export const getAutoRotationState = () => isAutoRotating;

// Used internally by click detection and other utility functions.
// We dynamically update its type (Mercator vs Orthographic) to match the current mode.
export let projection = isOrthographic
    ? d3.geoOrthographic().scale(160).translate([width / 2, height / 2]).rotate([0, 0])
    : d3.geoMercator().scale(100).translate([width / 2, height / 2]).rotate([0, 0]);

let startZoomState = { x: 0, y: 0, k: 1 };

export function setProjection(projId, animate = true) {
    const pMap = { 'mercator': 0.0, 'naturalearth2': 1.0, 'mollweide': 2.0, 'orthographic': 3.0 };
    const targetU = pMap[projId] !== undefined ? pMap[projId] : 0.0;

    if (!animate) {
        morphState.uFrom = targetU;
        morphState.uTo = targetU;
        morphState.uMorph = 1.0;
    } else {
        morphState.uFrom = morphState.uMorph < 1.0 ? morphState.uFrom : morphState.uTo;
        morphState.uTo = targetU;
        morphState.uMorph = 0.0;
    }

    // Stop auto-rotation when projection changes
    stopAutoRotation();

    isOrthographic = projId === 'orthographic';

    // Synchronize the D3 projection type with the current mode
    if (isOrthographic) {
        projection = d3.geoOrthographic().scale(160).translate([width / 2, height / 2]);
    } else {
        projection = d3.geoMercator().scale(100).translate([width / 2, height / 2]);
    }

    startZoomState = { x: zoomState.x, y: zoomState.y, k: zoomState.k };

    if (animate) {
        animateMorph();
    }
}

function animateMorph() {
    if (morphState.uMorph < 1.0) {
        morphState.uMorph += (1.0 - morphState.uMorph) * 0.05; // Smoothing factor
        if (Math.abs(1.0 - morphState.uMorph) < 0.005) {
            morphState.uMorph = 1.0;
            morphState.uFrom = morphState.uTo; // Finalize transition
        }

        const t = morphState.uMorph;
        zoomState.x = startZoomState.x + (0 - startZoomState.x) * t;
        zoomState.y = startZoomState.y + (0 - startZoomState.y) * t;
        zoomState.k = startZoomState.k + (1 - startZoomState.k) * t;

        d3.select(webglCanvas).property("__zoom", d3.zoomIdentity.translate(zoomState.x, zoomState.y).scale(zoomState.k));

        requestRedraw();
        requestAnimationFrame(animateMorph);
    }
}

export let zoomState = { x: 0, y: 0, k: 1 };

let onRedraw = null;
export function setRedrawCallback(cb) {
    onRedraw = cb;
}

function requestRedraw() {
    if (onRedraw) onRedraw();
}

let onRebuildNeeded = null;
export function setRebuildCallback(cb) {
    onRebuildNeeded = cb;
}

function requestRebuild() {
    if (onRebuildNeeded) onRebuildNeeded();
}

export const zoom = d3.zoom()
    .scaleExtent([0.5, 200000])
    .on('zoom', zoomed);

export const drag = d3.drag().on('drag', dragged);

export function initCamera() {
    d3.select(webglCanvas).call(zoom)
        .on("mousedown.zoom", null)
        .on("mouseup.zoom", null)
        .on("mousemove.zoom", null)
        .on("dblclick.zoom", null);

    d3.select(webglCanvas).call(drag);
}

export function setZoomState(newState) {
    zoomState.x = newState.x;
    zoomState.y = newState.y;
    zoomState.k = newState.k;
}

let _rebuildPending = false;

function dragged(event) {
    stopAutoRotation();
    if (isOrthographic || morphState.uTo === 3.0) {
        // Rotate the globe (GPU handles re-projection, no CPU rebuild)
        // Adjust longitudinal sensitivity based on the current latitude (vertical tilt)
        const latRad = orthoRotate[1] * Math.PI / 180;
        const cosLat = Math.cos(latRad);
        // Avoid division by zero at poles, clamp sensitivity
        const effectiveCosLat = Math.max(0.1, cosLat);
        const sens = 0.3 / (zoomState.k * effectiveCosLat);

        orthoRotate[0] -= event.dx * sens;
        orthoRotate[1] = Math.max(-90, Math.min(90, orthoRotate[1] + event.dy * (0.3 / zoomState.k)));
        requestRedraw();
    } else {
        requestAnimationFrame(() => {
            zoomState.x += event.dx;
            zoomState.y += event.dy;
            d3.select(webglCanvas).property("__zoom", d3.zoomIdentity.translate(zoomState.x, zoomState.y).scale(zoomState.k));
            requestRedraw();
        });
    }
}

function zoomed(event) {
    const newK = event.transform.k;
    if (event.sourceEvent && newK !== zoomState.k) {
        const mousePoint = [
            event.sourceEvent.clientX - webglCanvas.getBoundingClientRect().left,
            event.sourceEvent.clientY - webglCanvas.getBoundingClientRect().top
        ];
        interpolateZoomScale(zoomState.k, newK, mousePoint);
    } else {
        zoomState.x = event.transform.x;
        zoomState.y = event.transform.y;
        zoomState.k = event.transform.k;
        requestRedraw();
    }
}

let zoomAnimationId = null;

function interpolateZoomScale(fromK, toK, mousePoint, duration = 350) {
    if (zoomAnimationId) cancelAnimationFrame(zoomAnimationId);

    const startTime = performance.now();

    function animateZoom(currentTime) {
        const elapsed = currentTime - startTime;
        const t = Math.min(1, elapsed / duration);

        // Ease-out cubic: slow down towards the end
        const easedT = 1 - Math.pow(1 - t, 3);
        const currentK = fromK + (toK - fromK) * easedT;

        const kRatio = currentK / zoomState.k;
        if (!isOrthographic && morphState.uTo !== 3.0) {
            const cx = width / 2;
            const offsetY = height / 2;
            const px = mousePoint[0] - cx;
            const py = mousePoint[1] - offsetY;

            zoomState.x = px - (px - zoomState.x) * kRatio;
            zoomState.y = py - (py - zoomState.y) * kRatio;
        } else {
            zoomState.x = 0;
            zoomState.y = 0;
        }
        zoomState.k = currentK;

        requestRedraw();

        if (t < 1) {
            zoomAnimationId = requestAnimationFrame(animateZoom);
        } else {
            zoomAnimationId = null;
            d3.select(webglCanvas).property("__zoom", d3.zoomIdentity.translate(zoomState.x, zoomState.y).scale(zoomState.k));
        }
    }

    zoomAnimationId = requestAnimationFrame(animateZoom);
}
