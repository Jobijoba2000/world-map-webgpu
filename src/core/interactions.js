import { gpuCanvas as webglCanvas } from './gpuContext.js';
import { isOrthographic, projection, zoomState, orthoRotate, morphState } from './camera.js';
import { projMercator, projNE2, projMollweide } from '../math/geoUtils.js';
import { width, height } from './gpuContext.js';
import { mapState } from '../state/mapState.js';

export function speakText(text) {
    if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.rate = 1.1;
        window.speechSynthesis.speak(utterance);
    }
}

export function setupInteractions({ getRenderList, getCurrentProvider, loadRegion, updateSize, redraw }) {
    const clickHandler = (event) => {
        event.preventDefault();
        if (event.defaultPrevented && event.type !== 'contextmenu' && event.button !== 2 && !event.ctrlKey && !event.shiftKey) return;

        const rect = webglCanvas.getBoundingClientRect();
        const mouseX = event.clientX - rect.left;
        const mouseY = event.clientY - rect.top;

        let unprojected;
        const center = [width / 2, height / 2];

        if (isOrthographic || morphState.uTo > 2.5) {
            // Sync D3 projection with current GPU rotation/scale for accurate inversion
            projection.rotate([-orthoRotate[0], -orthoRotate[1]]);
            projection.scale(160.0 * zoomState.k);
            unprojected = projection.invert([mouseX, mouseY]);
        } else {
            // Account for shader multipliers and offsets
            if (morphState.uTo < 0.5) { // Mercator
                const px = (mouseX - zoomState.x - center[0]) / zoomState.k;
                const py = (mouseY - zoomState.y - center[1]) / zoomState.k;
                const rawMerc = [px / (200.0 / 150.0), py / (200.0 / 150.0)];
                unprojected = projMercator.invert(rawMerc);
            } else if (morphState.uTo < 1.5) { // NE2
                const px = (mouseX - zoomState.x - center[0]) / zoomState.k;
                const py = (mouseY - zoomState.y - center[1]) / zoomState.k;
                const rawNE2 = [px / 1.57382, py / 1.57382];
                unprojected = projNE2.invert(rawNE2);
            } else if (morphState.uTo < 2.5) { // Mollweide
                const px = (mouseX - zoomState.x - center[0]) / zoomState.k;
                const py = (mouseY - zoomState.y - center[1]) / zoomState.k;
                const rawMoll = [px / 1.48096, py / 1.48096];
                unprojected = projMollweide.invert(rawMoll);
            }
        }

        // No wrapping needed as repetition is disabled

        let clickedFeature = null;

        if (unprojected) {
            const renderList = getRenderList();
            const loadedRegions = mapState.loadedRegions;
            const exclusiveFocusMode = mapState.exclusiveFocusMode;

            for (let i = renderList.length - 1; i >= 0; i--) {
                const item = renderList[i];
                if (item.isGraticule) continue;

                // Visibility mask check
                if (item.isRegion && !loadedRegions.has(item.parentIso)) continue;
                if (!item.isRegion && exclusiveFocusMode && !loadedRegions.has(item.feature.iso)) continue;

                const v = item.feature;

                if (item.isRegion) {
                    const [min, max] = v.geoBox || item.geoBox || item.box;
                    let inLon = false;
                    if (min && max) {
                        if (min[0] <= max[0]) {
                            inLon = unprojected[0] >= min[0] && unprojected[0] <= max[0];
                        } else {
                            inLon = unprojected[0] >= min[0] || unprojected[0] <= max[0];
                        }

                        if (inLon && unprojected[1] >= min[1] && unprojected[1] <= max[1]) {
                            // @ts-ignore
                            if (d3.geoContains(v, unprojected)) {
                                clickedFeature = v;
                                break;
                            }
                        }
                    }
                } else {
                    // Countries use unprojected coordinates for their box
                    const [min, max] = v.geoBox || v.box;
                    let inLon = false;
                    if (min[0] <= max[0]) {
                        inLon = unprojected[0] >= min[0] && unprojected[0] <= max[0];
                    } else {
                        inLon = unprojected[0] >= min[0] || unprojected[0] <= max[0];
                    }

                    if (inLon && unprojected[1] >= min[1] && unprojected[1] <= max[1]) {
                        // @ts-ignore
                        if (d3.geoContains(v, unprojected)) {
                            clickedFeature = v;
                            break;
                        }
                    }
                }
            }
        }

        if (clickedFeature) {
            if (event.shiftKey && event.button === 0 && !event.ctrlKey && event.type !== 'contextmenu') {
                speakText(clickedFeature.displayName || "Inconnu");
                return;
            }

            const isRightClick = event.type === 'contextmenu' || event.button === 2;
            const isCtrlClick = event.button === 0 && event.ctrlKey;
            const isCtrlShift = event.ctrlKey && event.shiftKey;

            const provider = getCurrentProvider();
            if (provider && (isRightClick || isCtrlClick)) {
                provider.handleRightClick(clickedFeature, {
                    loadRegion,
                    isCtrlShift,
                    isCtrl: event.ctrlKey
                });
            }
        }
    };

    webglCanvas.addEventListener('click', clickHandler);
    webglCanvas.addEventListener('contextmenu', clickHandler);

    window.addEventListener('resize', () => {
        updateSize();
        redraw();
    });
}
