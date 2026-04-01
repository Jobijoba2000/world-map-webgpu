import { initGPU, width, height, gpuCanvas as webglCanvas, textContext, loadingDiv, updateSize } from './core/gpuContext.js';
import { projection, zoomState, zoom, drag, initCamera, setRedrawCallback, setRebuildCallback, isOrthographic, orthoRotate, setProjection, toggleAutoRotation } from './core/camera.js';
import { parseHexColor } from './math/geoUtils.js';
import { createFontAtlas } from './render/fontAtlas.js';

import { appState } from './state/appState.js';
import { mapState } from './state/mapState.js';
import { Sidebar } from './ui/Sidebar.js';
import { setupInteractions } from './core/interactions.js';
import { createRenderer, setSatelliteVariant, setSatelliteMonth, ensureSatelliteLoaded } from './render/mapRenderer.js';
import { setupDataLoaders } from './data/dataLoaders.js';
import { getProvider } from './providers.js';

async function startApp() {
  try {
    await initGPU();
  } catch (err) {
    console.error(err);
    if (loadingDiv) loadingDiv.innerHTML = `<div style="color:red;padding:20px;">${err.message}</div>`;
    return;
  }


// Satellite Variants Selector Logic
const satelliteSelector = document.getElementById('satellite-selector');
const variantButtons = document.querySelectorAll('.variant-btn');
const monthButtons = document.querySelectorAll('.month-btn');

function updateSatelliteSelectorVisibility(show) {
  if (show) {
    satelliteSelector.classList.remove('hidden');
  } else {
    satelliteSelector.classList.add('hidden');
  }
}

variantButtons.forEach(btn => {
  btn.addEventListener('click', () => {
    const variant = btn.getAttribute('data-variant');
    setSatelliteVariant(variant);

    // Update active state in UI
    variantButtons.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

monthButtons.forEach(btn => {
  btn.addEventListener('click', () => {
    if (btn.hasAttribute('disabled')) return;
    const month = btn.getAttribute('data-month');
    setSatelliteMonth(month);

    // Update active state in UI
    monthButtons.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

  const fontAtlas = createFontAtlas(null, {
    fontSize: 48,
    fontFamily: 'Inter, system-ui, sans-serif',
    fontWeight: '700'
  });
appState.initFromUrl();
const sidebar = new Sidebar();

// Initial visibility
updateSatelliteSelectorVisibility(appState.get('showSatellite'));

const currentProvider = getProvider();

let projectionParam = appState.get('projection');
setProjection(projectionParam, false);
let currentClampLat = (projectionParam === 'mercator' || projectionParam === 'miller') ? 85.0511 : 89.9;
let pageBackgroundColor = appState.get('pageBackgroundColor');
document.body.style.backgroundColor = pageBackgroundColor;

const theme = {
  mapBackgroundColor: parseHexColor(appState.get('mapBackgroundColor')),
  countrySat: appState.get('countrySaturation'),
  countryLit: appState.get('countryLightness')
};

const redraw = createRenderer({
  getRenderList: () => mapState.renderList,
  getLoadedRegions: () => mapState.loadedRegions,
  getExclusiveFocusMode: () => mapState.exclusiveFocusMode,
  getGraticuleRenderData: () => mapState.graticuleRenderData,
  getBgRenderData: () => mapState.bgRenderData,
  getOutlineHorizontalData: () => mapState.outlineHorizontalData,
  getOutlineVerticalData: () => mapState.outlineVerticalData,
  getTextRenderList: () => mapState.textRenderList,
  fontAtlas
});

const loaders = setupDataLoaders({
  fontAtlas,
  getCurrentProvider: () => currentProvider,
  getGraticulesEnabled: () => appState.get('graticulesEnabled'),
  getTheme: () => theme,
  getCurrentClampLat: () => currentClampLat,
  getMorphingEnabled: () => new URL(window.location.href).searchParams.get('morphing') !== 'false',
  mapState,
  redraw
});

appState.subscribe((state, key, value) => {
  switch (key) {
    case 'pageBackgroundColor':
      pageBackgroundColor = value;
      document.body.style.backgroundColor = pageBackgroundColor;
      break;
    case 'mapBackgroundColor':
      theme.mapBackgroundColor = parseHexColor(value);
      loaders.updateTheme(); // Much faster than loadMapBase
      break;
    case 'projection':
      const urlParams = new URL(window.location.href).searchParams;
      const morphingEnabled = urlParams.get('morphing') !== 'false';

      if (!morphingEnabled) {
        urlParams.set('proj', value);
        window.history.pushState({}, '', '?' + urlParams.toString());
        // Réinitialiser la caméra pour s'adapter à la nouvelle projection immédiatement
        setProjection(value, false);
        // Recharger complètement le fichier binaire spécifique
        if (loaders) loaders.loadGlobalData();
      } else {
        setProjection(value);
      }
      currentClampLat = (value === 'mercator' || value === 'miller') ? 85.0511 : 89.9;
      break;
    case 'graticulesEnabled':
      if (value && !mapState.graticuleRenderData) {
        loaders.loadGraticules();
      }
      break;
    case 'countrySaturation':
      theme.countrySat = value;
      loaders.updateTheme(); // Fast buffer update
      break;
    case 'countryLightness':
      theme.countryLit = value;
      loaders.updateTheme();
      break;
    case 'default_quality':
      if (loaders) loaders.loadGlobalData();
      break;
    case 'showSatellite':
      updateSatelliteSelectorVisibility(value);
      if (value) ensureSatelliteLoaded();
      break;
    case 'showFPS':
      const fpsElem = document.getElementById('fps-counter');
      if (value) fpsElem.classList.remove('hidden');
      else fpsElem.classList.add('hidden');
      break;
  }
  redraw();
});

setupInteractions({
  getRenderList: () => mapState.renderList,
  getCurrentProvider: () => currentProvider,
  loadRegion: loaders.loadRegion,
  updateSize,
  redraw
});

setRedrawCallback(redraw);
setRebuildCallback(loaders.rebuildGeometry);
initCamera();
loaders.loadGlobalData();
if (appState.get('showSatellite')) ensureSatelliteLoaded();

// Space bar to toggle auto-rotation in orthographic mode
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space') {
    // Only toggle if we are in orthographic or transitioning to it
    if (isOrthographic || appState.get('projection') === 'orthographic') {
      // Prevent scrolling the page
      e.preventDefault();
      toggleAutoRotation();
    }
  }
});
// FPS Counter Logic
let lastTime = performance.now();
let frameCount = 0;
const fpsElement = document.getElementById('fps-counter');

function updateFPSCounter() {
  frameCount++;
  const now = performance.now();
  if (now - lastTime >= 1000) {
    if (fpsElement) fpsElement.innerText = `FPS: ${frameCount}`;
    frameCount = 0;
    lastTime = now;
  }
  requestAnimationFrame(updateFPSCounter);
}
updateFPSCounter();
}

startApp();
