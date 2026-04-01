import fs from 'fs';
import path from 'path';
import * as d3 from 'd3';
import * as d3Proj from 'd3-geo-projection';
import earcut from 'earcut';
import zlib from 'zlib';

const RESOLUTIONS = ['10m', '5m', '50m', '110m'];
const DATA_DIR = 'data/natural_earth';
const OUTPUT_BASE_DIR = 'public/data/binary';

if (!fs.existsSync(OUTPUT_BASE_DIR)) fs.mkdirSync(OUTPUT_BASE_DIR, { recursive: true });

const projMercator = d3.geoMercator().scale(120).translate([0, 0]);
const projNE2 = d3Proj.geoNaturalEarth2().scale(120).translate([0, 0]);
const projMollweide = d3Proj.geoMollweide().scale(120).translate([0, 0]);

class GlobalVertexManager {
    constructor(precision = 1e7) {
        this.precision = precision;
        this.vertexMap = new Map();
        this.capacity = 2 * 1024 * 1024; // 2 million floats
        this.vertices = new Float32Array(this.capacity);
        this.offset = 0;
    }

    ensureCapacity(needed) {
        if (this.offset + needed > this.capacity) {
            this.capacity *= 2;
            const next = new Float32Array(this.capacity);
            next.set(this.vertices);
            this.vertices = next;
        }
    }

    getOrCreate(ptMerc, ptNE2, ptMoll, ptLonLat) {
        const sx = Math.round(ptLonLat[0] * this.precision);
        const sy = Math.round(ptLonLat[1] * this.precision);
        const key = `${sx},${sy}`;
        if (this.vertexMap.has(key)) return this.vertexMap.get(key);

        const idx = this.offset / 8;
        this.ensureCapacity(8);
        this.vertices[this.offset++] = ptMerc[0];
        this.vertices[this.offset++] = ptMerc[1];
        this.vertices[this.offset++] = ptNE2[0];
        this.vertices[this.offset++] = ptNE2[1];
        this.vertices[this.offset++] = ptMoll[0];
        this.vertices[this.offset++] = ptMoll[1];
        this.vertices[this.offset++] = ptLonLat[0];
        this.vertices[this.offset++] = ptLonLat[1];

        this.vertexMap.set(key, idx);
        return idx;
    }
}

// GlobalLineManager removed as we now store raw paths for efficiency.


function flattenRingsGlobal(rings, vm, clampLat = 89.9) {
    let ptsLocalIdx = [];
    let holes = [];
    let currentOffset = 0;

    rings.forEach((ring, rIdx) => {
        if (currentOffset > 0 && rIdx > 0) holes.push(currentOffset);
        ring.forEach(pt => {
            const latMerc = Math.max(-85.0, Math.min(85.0, pt[1]));
            const latGen = Math.max(-clampLat, Math.min(clampLat, pt[1]));
            const pxM = projMercator([pt[0], latMerc]);
            const pxN = projNE2([pt[0], latGen]);
            const pxMol = projMollweide([pt[0], latGen]);
            if (pxM && pxN && pxMol) {
                const globalIdx = vm.getOrCreate(pxM, pxN, pxMol, [pt[0], latGen]);
                ptsLocalIdx.push(globalIdx);
                currentOffset++;
            }
        });
    });
    return { ptsLocalIdx, holes };
}

function getEdgesGlobal(rings, vm, clampLat = 89.9) {
    let allPaths = [];

    rings.forEach(ring => {
        if (ring.length < 2) return;

        let paths = [];
        let currentPath = [];

        for (let j = 0; j < ring.length - 1; j++) {
            const pt1_raw = ring[j];
            const pt2_raw = ring[j + 1];
            const dLon = Math.abs(pt1_raw[0] - pt2_raw[0]);
            const EPS = 0.05;
            const isLonEdge = (Math.abs(Math.abs(pt1_raw[0]) - 180) < EPS && Math.abs(Math.abs(pt2_raw[0]) - 180) < EPS);

            if (dLon > 180 || isLonEdge) {
                currentPath.push([pt1_raw[0], Math.max(-clampLat, Math.min(clampLat, pt1_raw[1]))]);
                if (currentPath.length > 1) paths.push(currentPath);
                currentPath = [];
                continue;
            }

            const dist = Math.max(dLon, Math.abs(pt1_raw[1] - pt2_raw[1]));
            const numSteps = Math.ceil(dist / 2.0);

            for (let s = 0; s < numSteps; s++) {
                const t1 = s / numSteps;
                const lon = pt1_raw[0] + (pt2_raw[0] - pt1_raw[0]) * t1;
                const lat = Math.max(-clampLat, Math.min(clampLat, pt1_raw[1] + (pt2_raw[1] - pt1_raw[1]) * t1));
                currentPath.push([lon, lat]);
            }
        }

        if (currentPath.length > 0) {
            const lastPt = ring[ring.length - 1];
            currentPath.push([lastPt[0], Math.max(-clampLat, Math.min(clampLat, lastPt[1]))]);
            if (currentPath.length > 1) paths.push(currentPath);
        }

        paths.forEach(path => {
            const N = path.length;
            if (N < 2) return;

            const pathGlobalIndices = path.map(pt => {
                const lon = pt[0];
                const lat = pt[1];
                const latMerc = Math.max(-85.0, Math.min(85.0, lat));
                const pM = projMercator([lon, latMerc]);
                const pN = projNE2([lon, lat]) || [0, 0];
                const pMo = projMollweide([lon, lat]) || [0, 0];
                return vm.getOrCreate(pM, pN, pMo, [lon, lat]);
            });
            allPaths.push(pathGlobalIndices);
        });
    });

    return allPaths;
}

function getLabelMetrics(feature, projFunc, clampLat = 89.9) {
    if (!feature || !feature.geometry) return null;
    let bestRing = null;
    let maxArea = -1;
    const coords = feature.geometry.type === 'Polygon' ? [feature.geometry.coordinates] : feature.geometry.coordinates;
    coords.forEach(poly => {
        const tempFeat = { type: 'Polygon', coordinates: poly };
        const area = d3.geoArea(tempFeat);
        const correctedArea = area > 2 * Math.PI ? 4 * Math.PI - area : area;
        if (correctedArea > maxArea) {
            maxArea = correctedArea;
            bestRing = poly[0];
        }
    });
    if (!bestRing) return null;
    let projRing = [], minY = Infinity, maxY = -Infinity;
    bestRing.forEach(pt => {
        const safePt = [pt[0], Math.max(-clampLat, Math.min(clampLat, pt[1]))];
        const px = projFunc(safePt);
        if (px) {
            projRing.push(px);
            minY = Math.min(minY, px[1]);
            maxY = Math.max(maxY, px[1]);
        }
    });
    const centerY = (minY + maxY) / 2;
    let intersections = [];
    for (let i = 0, j = projRing.length - 1; i < projRing.length; j = i++) {
        let p1 = projRing[i], p2 = projRing[j];
        if ((p1[1] > centerY) !== (p2[1] > centerY)) {
            intersections.push(p1[0] + (centerY - p1[1]) * (p2[0] - p1[0]) / (p2[1] - p1[1]));
        }
    }
    if (intersections.length >= 2) {
        intersections.sort((a, b) => a - b);
        const minX_int = intersections[0], maxX_int = intersections[intersections.length - 1];
        const centerPx = [(minX_int + maxX_int) / 2, centerY];
        return { width: maxX_int - minX_int, point: centerPx, geoPoint: projFunc.invert ? projFunc.invert(centerPx) : null };
    }
    return null;
}

function rewindRing(ring, dir) {
    let area = 0, err = 0;
    for (let i = 0, len = ring.length, j = len - 1; i < len; j = i++) {
        const k = (ring[i][0] - ring[j][0]) * (ring[j][1] + ring[i][1]);
        const m = area + k;
        err += Math.abs(area) >= Math.abs(k) ? area - m + k : k - m + area;
        area = m;
    }
    if (area + err >= 0 !== dir) ring.reverse();
}

function rewind(feature) {
    if (!feature.geometry) return;
    if (feature.geometry.type === 'Polygon') {
        const rings = feature.geometry.coordinates;
        for (let i = 0; i < rings.length; i++) rewindRing(rings[i], i === 0);
    } else if (feature.geometry.type === 'MultiPolygon') {
        const polys = feature.geometry.coordinates;
        for (let p = 0; p < polys.length; p++) {
            const rings = polys[p];
            for (let i = 0; i < rings.length; i++) rewindRing(rings[i], i === 0);
        }
    }
}

function getBBox(feature, projFunc) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const coords = feature.geometry.type === 'Polygon' ? [feature.geometry.coordinates] : feature.geometry.coordinates;
    coords.forEach(poly => poly.forEach(ring => ring.forEach(pt => {
        const px = projFunc([pt[0], Math.max(-89.9, Math.min(89.9, pt[1]))]);
        if (px) {
            minX = Math.min(minX, px[0]); minY = Math.min(minY, px[1]);
            maxX = Math.max(maxX, px[0]); maxY = Math.max(maxY, px[1]);
        }
    })));
    return [[minX, minY], [maxX, maxY]];
}

function processFeatures(features, namePrefix, isState = false) {
    const meta = [];
    const vm = new GlobalVertexManager();
    let allPolyIndices = [];
    let allLinePaths = [];

    features.forEach((f, idx) => {
        rewind(f);
        const name = f.properties.NAME_FR || f.properties.name_fr || f.properties.NAME || f.properties.name || f.properties.ADMIN || f.properties.admin || "Unknown";

        const getParentIso = (p) => {
            const val = [p.ISO_A2_EH, p.iso_a2_eh, p.ISO_A2, p.iso_a2, p.ADM0_A3, p.adm0_a3].find(v => v && v !== "-99" && v !== -99);
            return (val || "XX").toUpperCase();
        };

        const getFeatureIso = (p) => {
            if (isState) {
                const stateVal = [p.iso_3166_2, p.ISO_3166_2, p.code_hasc, p.CODE_HASC, p.adm1_code, p.ADM1_CODE].find(v => v && v !== "-99" && v !== -99);
                if (stateVal) return stateVal.toUpperCase();
                return (getParentIso(p) + "-" + name).toUpperCase();
            }
            return getParentIso(p);
        };

        const iso = getFeatureIso(f.properties);
        const parentIso = getParentIso(f.properties);

        let featurePolyIndices = [];
        let featureLinePaths = [];

        const processRingSet = (ringSet) => {
            const { ptsLocalIdx, holes } = flattenRingsGlobal(ringSet, vm);
            if (ptsLocalIdx.length >= 3) {
                const flatMerc = [];
                ptsLocalIdx.forEach(gIdx => {
                    flatMerc.push(vm.vertices[gIdx * 8], vm.vertices[gIdx * 8 + 1]);
                });
                const tris = earcut(flatMerc, holes);
                tris.forEach(tIdx => featurePolyIndices.push(ptsLocalIdx[tIdx]));
            }

            const paths = getEdgesGlobal(ringSet, vm);
            paths.forEach(p => featureLinePaths.push(p));
        };

        const polygonSets = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
        if (idx % 20 === 0) console.log(`Processing ${idx}/${features.length} ${namePrefix}: ${name} | Verts: ${vm.offset / 8}`);

        polygonSets.forEach(ringSet => processRingSet(ringSet));

        const polyOffset = allPolyIndices.length;
        featurePolyIndices.forEach(i => allPolyIndices.push(i));
        const polyCount = featurePolyIndices.length;

        const pathOffset = allLinePaths.length;
        featureLinePaths.forEach(p => allLinePaths.push(p));
        const pathCount = featureLinePaths.length;

        const labelMetrics = {
            merc: getLabelMetrics(f, projMercator),
            ne2: getLabelMetrics(f, projNE2),
            moll: getLabelMetrics(f, projMollweide)
        };
        const bboxes = {
            merc: getBBox(f, projMercator),
            ne2: getBBox(f, projNE2),
            moll: getBBox(f, projMollweide)
        };

        meta.push({
            name, iso, parentIso,
            tri: { offset: polyOffset, count: polyCount },
            path: { offset: pathOffset, count: pathCount },
            labelMetrics, bboxes,
            geoBox: d3.geoBounds(f),
            centroid: d3.geoCentroid(f),
            geometry: f.geometry,
            mapcolor9: f.properties.MAPCOLOR9 || f.properties.mapcolor9 || 1
        });
    });

    return {
        meta,
        vm,
        linePaths: allLinePaths,
        polyIndices: allPolyIndices
    };
}

async function run() {
    console.log("--- Starting Full Preprocessing with Bundle optimization ---");

    const packFile = (processed, outputFilename, projMode = 'all', startIndex = 0) => {
        const isLite = projMode !== 'all';
        const stride = isLite ? 2 : 8;
        const totalPoints = processed.vm.offset / 8;

        let pPosArr;
        if (isLite) {
            pPosArr = new Float32Array(totalPoints * 2);
            for (let i = 0; i < totalPoints; i++) {
                pPosArr[i * 2] = processed.vm.vertices[i * 8 + startIndex];
                pPosArr[i * 2 + 1] = processed.vm.vertices[i * 8 + startIndex + 1];
            }
        } else {
            pPosArr = new Float32Array(processed.vm.vertices.buffer).slice(0, processed.vm.offset);
        }

        const polyPosBuf = Buffer.from(pPosArr.buffer);
        const polyIndBuf = Buffer.from(new Uint32Array(processed.polyIndices).buffer);

        // Path indices buffer: flatten all paths into one big u32 array
        let totalPathVerts = 0;
        processed.linePaths.forEach(p => totalPathVerts += p.length);
        const linePathInds = new Uint32Array(totalPathVerts);
        const linePathStarts = new Uint32Array(processed.linePaths.length);
        let currP = 0;
        processed.linePaths.forEach((path, i) => {
            linePathStarts[i] = currP;
            linePathInds.set(path, currP);
            currP += path.length;
        });

        const lpIndBuf = Buffer.from(linePathInds.buffer);
        const lpStartBuf = Buffer.from(linePathStarts.buffer);

        const metaStr = JSON.stringify(processed.meta);
        const metaStrBuf = Buffer.from(metaStr, 'utf8');
        const metaPadding = (4 - (metaStrBuf.length % 4)) % 4;
        const metaBuf = Buffer.concat([metaStrBuf, Buffer.alloc(metaPadding, 32)]); // 32 = space

        const header = {
            projMode,
            stride,
            deltaScale: 1e6,
            metaLength: metaBuf.length,
            polyCount: processed.vm.offset / 8,      // total unique points
            polyIndexCount: processed.polyIndices.length,     // total polygon vertex indices
            pathCount: processed.linePaths.length,            // total line paths
            pathIndexCount: linePathInds.length,              // total line path indices
            offsets: {
                polyPos: 0,
                polyIndices: polyPosBuf.length,
                lpInd: polyPosBuf.length + polyIndBuf.length,
                lpStart: polyPosBuf.length + polyIndBuf.length + lpIndBuf.length
            }
        };

        const headerStr = JSON.stringify(header);
        const headerStrBuf = Buffer.from(headerStr, 'utf8');
        const padding = (4 - (headerStrBuf.length % 4)) % 4;
        const paddedHeaderBuf = Buffer.concat([headerStrBuf, Buffer.alloc(padding, 32)]); // 32 = space

        const magicBuf = Buffer.from('GEOB');
        const headerLenBuf = Buffer.alloc(4);
        headerLenBuf.writeUInt32LE(paddedHeaderBuf.length, 0);

        const finalBuf = Buffer.concat([
            magicBuf,
            headerLenBuf,
            paddedHeaderBuf,
            metaBuf,
            polyPosBuf,
            polyIndBuf,
            lpIndBuf,
            lpStartBuf
        ]);

        const compressed = zlib.gzipSync(finalBuf, { level: 9 });
        fs.writeFileSync(outputFilename, compressed);
        console.log(`Saved ${outputFilename} (${(compressed.length / 1024 / 1024).toFixed(2)} MB)`);
    };

    for (const res of RESOLUTIONS) {
        console.log(`\n=== Processing Resolution: ${res} ===`);

        const inputCountries = path.join(DATA_DIR, `ne_${res}_admin_0_countries.geojson`);
        const inputStates = path.join(DATA_DIR, `ne_${res}_admin_1_states_provinces.geojson`);
        const outputDir = path.join(OUTPUT_BASE_DIR, res);

        if (!fs.existsSync(outputDir)) {
            fs.mkdirSync(outputDir, { recursive: true });
        }

        const exportVariations = (processedData, baseName) => {
            packFile(processedData, path.join(outputDir, `${baseName}.bin`), 'all', 0);
            packFile(processedData, path.join(outputDir, `${baseName}_mercator.bin`), 'mercator', 0);
            packFile(processedData, path.join(outputDir, `${baseName}_ne2.bin`), 'ne2', 2);
            packFile(processedData, path.join(outputDir, `${baseName}_mollweide.bin`), 'mollweide', 4);
            packFile(processedData, path.join(outputDir, `${baseName}_orthographic.bin`), 'orthographic', 6);
        };

        if (fs.existsSync(inputCountries)) {
            const countries = JSON.parse(fs.readFileSync(inputCountries, 'utf8'));
            const pC = processFeatures(countries.features, `Countries (${res})`, false);
            exportVariations(pC, `countries_${res}`);
        } else {
            console.warn(`[WARN] Missing ${inputCountries}, skipping...`);
        }

        if ((res === '10m' || res === '5m') && fs.existsSync(inputStates)) {
            const states = JSON.parse(fs.readFileSync(inputStates, 'utf8'));
            const pS = processFeatures(states.features, `States (${res})`, true);
            exportVariations(pS, `states_${res}`);
        } else if (res !== '10m' && res !== '5m') {
            console.log(`[INFO] Skipping states rendering for ${res} as per user request.`);
        }
    }

    console.log("\n--- Finished ---");
}

run().catch(console.error);
