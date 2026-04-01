export const projMercator = d3.geoMercator().scale(120).translate([0, 0]);
export const projNE2 = d3.geoNaturalEarth2().scale(120).translate([0, 0]);
export const projMollweide = d3.geoMollweide().scale(120).translate([0, 0]);

export function flattenRingsMorph(rings, clampLat = 89.9, activeProjections = null) {
    let ptsMerc = [], ptsNE2 = [], ptsMoll = [], ptsLonLat = [], holes = [];
    const doMerc = !activeProjections || activeProjections.merc;
    const doNE2 = !activeProjections || activeProjections.ne2;
    const doMoll = !activeProjections || activeProjections.moll;
    const doLonLat = !activeProjections || activeProjections.lonlat;

    for (let i = 0; i < rings.length; i++) {
        if (i > 0) holes.push(ptsMerc.length / 2);
        for (let j = 0; j < rings[i].length; j++) {
            let pt = rings[i][j];
            
            if (doMerc) {
                const latMerc = Math.max(-85.0, Math.min(85.0, pt[1]));
                const pxM = projMercator([pt[0], latMerc]);
                if (pxM) ptsMerc.push(pxM[0], pxM[1]);
            }
            
            const latGen = Math.max(-clampLat, Math.min(clampLat, pt[1]));
            
            if (doNE2) {
                const pxN = projNE2([pt[0], latGen]);
                if (pxN) ptsNE2.push(pxN[0], pxN[1]);
            }
            
            if (doMoll) {
                const pxMol = projMollweide([pt[0], latGen]);
                if (pxMol) ptsMoll.push(pxMol[0], pxMol[1]);
            }
            
            if (doLonLat) {
                ptsLonLat.push(pt[0], latGen);
            }
        }
    }
    return { ptsMerc, ptsNE2, ptsMoll, ptsLonLat, holes };
}

export function getThickLineGeometryMorph(rings, clampLat = 89.9, preserveLonEdges = false, activeProjections = null) {
    let p_Merc = [], p_NE2 = [], p_Moll = [], p_LonLat = [];
    let pr_Merc = [], pr_NE2 = [], pr_Moll = [], pr_LonLat = [];
    let n_Merc = [], n_NE2 = [], n_Moll = [], n_LonLat = [];
    let sides = [];
    let indices = [];

    const doMerc = !activeProjections || activeProjections.merc;
    const doNE2 = !activeProjections || activeProjections.ne2;
    const doMoll = !activeProjections || activeProjections.moll;
    const doLonLat = !activeProjections || activeProjections.lonlat;

    let vertexOffset = 0;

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

            if (dLon > 180 || (!preserveLonEdges && isLonEdge)) { // Anti-meridian cut or Artificial bounding edge
                currentPath.push([pt1_raw[0], Math.max(-clampLat, Math.min(clampLat, pt1_raw[1]))]);
                if (currentPath.length > 1) paths.push(currentPath);
                currentPath = [];
                continue;
            }

            const dLat = Math.abs(pt1_raw[1] - pt2_raw[1]);
            const dist = Math.max(dLon, dLat);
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

            const localMerc = [], localNE2 = [], localMoll = [], localLonLat = [];
            for (let i = 0; i < N; i++) {
                const lon = path[i][0];
                const lat = path[i][1];

                const latMerc = Math.max(-85.0, Math.min(85.0, lat));
                
                if (doMerc) {
                    const pM = projMercator([lon, latMerc]);
                    localMerc.push(pM || [0, 0]);
                }
                if (doNE2) localNE2.push(projNE2([lon, lat]) || [0, 0]);
                if (doMoll) localMoll.push(projMollweide([lon, lat]) || [0, 0]);
                if (doLonLat) localLonLat.push([lon, lat]);
            }

            // Hide vertical edges logic removed because paths are split directly on the antimeridian

            const isClosed = (path[0][0] === path[N - 1][0] && path[0][1] === path[N - 1][1]);
            const loopLen = isClosed ? N - 1 : N;

            for (let i = 0; i < loopLen; i++) {
                let pIdx = i === 0 ? (isClosed ? loopLen - 1 : 0) : i - 1;
                let cIdx = i;
                let nIdx = i === loopLen - 1 ? (isClosed ? 0 : loopLen - 1) : i + 1;

                const pushAll = (arr, val) => { if (val) arr.push(val[0], val[1]); };

                for (let side of [1, -1]) {
                    if (doMerc) { pushAll(p_Merc, localMerc[cIdx]); pushAll(pr_Merc, localMerc[pIdx]); pushAll(n_Merc, localMerc[nIdx]); }
                    if (doNE2) { pushAll(p_NE2, localNE2[cIdx]); pushAll(pr_NE2, localNE2[pIdx]); pushAll(n_NE2, localNE2[nIdx]); }
                    if (doMoll) { pushAll(p_Moll, localMoll[cIdx]); pushAll(pr_Moll, localMoll[pIdx]); pushAll(n_Moll, localMoll[nIdx]); }
                    if (doLonLat) { pushAll(p_LonLat, localLonLat[cIdx]); pushAll(pr_LonLat, localLonLat[pIdx]); pushAll(n_LonLat, localLonLat[nIdx]); }
                    sides.push(side);
                }

                if (i < loopLen - 1 || isClosed) {
                    let nextI = i === loopLen - 1 ? 0 : i + 1;
                    let v0 = vertexOffset + i * 2;
                    let v1 = vertexOffset + i * 2 + 1;
                    let v2 = vertexOffset + nextI * 2;
                    let v3 = vertexOffset + nextI * 2 + 1;
                    indices.push(v0, v1, v2, v1, v3, v2);
                }
            }
            vertexOffset += loopLen * 2;
        });
    });

    return {
        p_Merc, p_NE2, p_Moll, p_LonLat,
        pr_Merc, pr_NE2, pr_Moll, pr_LonLat,
        n_Merc, n_NE2, n_Moll, n_LonLat,
        sides, indices
    };
}

export function geometryBox(geometry) {
    const coords = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    coords.forEach(poly => {
        poly.forEach(ring => {
            ring.forEach(pt => {
                if (pt[0] < minX) minX = pt[0];
                if (pt[0] > maxX) maxX = pt[0];
                if (pt[1] < minY) minY = pt[1];
                if (pt[1] > maxY) maxY = pt[1];
            });
        });
    });
    return [[minX, minY], [maxX, maxY]];
}

export function geometryBoxProjected(input, projFunc) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

    function processGeometry(geometry) {
        if (!geometry || !geometry.coordinates) return;
        const coords = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
        coords.forEach(poly => {
            poly.forEach(ring => {
                ring.forEach(pt => {
                    let safePt = [pt[0], pt[1]];
                    // No hardcoded clamp here, let the projection handle it or clamp minimally
                    const latLimit = 89.9;
                    if (safePt[1] <= -latLimit) safePt[1] = -latLimit;
                    if (safePt[1] >= latLimit) safePt[1] = latLimit;

                    const projPt = projFunc(safePt);
                    if (projPt) {
                        if (projPt[0] < minX) minX = projPt[0];
                        if (projPt[0] > maxX) maxX = projPt[0];
                        if (projPt[1] < minY) minY = projPt[1];
                        if (projPt[1] > maxY) maxY = projPt[1];
                    }
                });
            });
        });
    }

    if (input.type === "FeatureCollection") {
        input.features.forEach(f => processGeometry(f.geometry));
    } else if (Array.isArray(input)) {
        input.forEach(f => processGeometry(f.geometry || f));
    } else if (input.type === "Feature") {
        processGeometry(input.geometry);
    } else {
        processGeometry(input);
    }

    return [[minX, minY], [maxX, maxY]];
}

export function rewindRing(ring, dir) {
    let area = 0, err = 0;
    for (let i = 0, len = ring.length, j = len - 1; i < len; j = i++) {
        const k = (ring[i][0] - ring[j][0]) * (ring[j][1] + ring[i][1]);
        const m = area + k;
        err += Math.abs(area) >= Math.abs(k) ? area - m + k : k - m + area;
        area = m;
    }
    if (area + err >= 0 !== dir) ring.reverse();
}

export function rewind(feature) {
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

export function getLabelMetrics(feature, projFunc, clampLat = 89.9) {
    if (!feature || !feature.geometry) return 0;

    // 1. Find the largest polygon ring to use
    let bestRing = null;
    let maxArea = -1;

    if (feature.geometry.type === 'Polygon') {
        bestRing = feature.geometry.coordinates[0]; // Outer ring
    } else if (feature.geometry.type === 'MultiPolygon') {
        feature.geometry.coordinates.forEach(poly => {
            const tempFeat = { type: 'Polygon', coordinates: poly };
            const area = d3.geoArea(tempFeat);
            const correctedArea = area > 2 * Math.PI ? 4 * Math.PI - area : area;
            if (correctedArea > maxArea) {
                maxArea = correctedArea;
                bestRing = poly[0]; // Outer ring of the largest polygon
            }
        });
    }

    if (!bestRing) return 0;

    // 2. Project the ring to screen space
    let projRing = [];
    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < bestRing.length; i++) {
        let pt = bestRing[i];
        let safePt = [pt[0], pt[1]];
        // Use clampLat to ensure label center matches visible geometry
        if (safePt[1] <= -clampLat) safePt[1] = -clampLat;
        if (safePt[1] >= clampLat) safePt[1] = clampLat;

        const px = projFunc(safePt);
        if (px) {
            projRing.push(px);
            if (px[1] < minY) minY = px[1];
            if (px[1] > maxY) maxY = px[1];
        }
    }

    if (projRing.length < 3 || minY === Infinity || maxY === -Infinity) return null;

    // 3. Find exactement le centre géométrique vertical de la bounding box
    const centerY = (minY + maxY) / 2;

    // 4. Find horizontal intersections at centerY
    let intersections = [];
    for (let i = 0, j = projRing.length - 1; i < projRing.length; j = i++) {
        let p1 = projRing[i];
        let p2 = projRing[j];

        if ((p1[1] > centerY) !== (p2[1] > centerY)) {
            let x = p1[0] + (centerY - p1[1]) * (p2[0] - p1[0]) / (p2[1] - p1[1]);
            intersections.push(x);
        }
    }

    if (intersections.length >= 2) {
        intersections.sort((a, b) => a - b);
        const minX_int = intersections[0];
        const maxX_int = intersections[intersections.length - 1];
        const centerPx = [(minX_int + maxX_int) / 2, centerY];
        const geoPoint = projFunc.invert ? projFunc.invert(centerPx) : null;

        return {
            width: maxX_int - minX_int,
            point: centerPx,
            geoPoint: geoPoint
        };
    }

    // Fallback : centre de la bounding box
    let minX = Infinity;
    let maxX = -Infinity;
    for (let i = 0; i < projRing.length; i++) {
        if (projRing[i][0] < minX) minX = projRing[i][0];
        if (projRing[i][0] > maxX) maxX = projRing[i][0];
    }
    const centerPx = [(minX + maxX) / 2, centerY];
    const geoPoint = projFunc.invert ? projFunc.invert(centerPx) : null;
    return {
        width: maxX - minX,
        point: centerPx,
        geoPoint: geoPoint
    };
}

/**
 * Calcul le ratio de compression/échelle locale d'une projection en un point donné.
 * Utilisé pour ajuster la taille des labels selon la projection.
 */
export function getLocalScale(projFunc, center) {
    const cPx = projFunc(center);
    const rightPx = projFunc([center[0] + 0.1, center[1]]);
    if (!cPx || !rightPx || isNaN(cPx[0]) || isNaN(rightPx[0])) return 1.0;
    return Math.abs(rightPx[0] - cPx[0]) / 0.1;
}

// Couleur aléatoire unifiée (palette pays) pour pays, régions et lacs
// Maintenant avec ajustement HSL dynamique
export function computeRandomColor(targetSat = 0.75, targetLit = 0.26) {
    const h = Math.random() * 360;
    const s = Math.min(1.0, targetSat);
    const l = Math.min(1.0, targetLit);
    const c = d3.hsl(h, s, l).rgb();
    return [c.r / 255, c.g / 255, c.b / 255];
}

// Helper pour parser les couleurs Hex (#RRGGBB) en [r, g, b] normalisés
export function parseHexColor(hex) {
    if (!hex) return [1, 1, 1];
    const c = d3.color(hex || '#ffffff').rgb();
    return [c.r / 255, c.g / 255, c.b / 255];
}

// Palette vibrante de 13 couleurs distinctes et denses (MAPCOLOR13)
// Utilise les valeurs préférées : Saturation=100%, Luminosité=22%
const CATEGORICAL_PALETTE_13 = [
    '#700000', // 1: Rouge sombre
    '#633d00', // 2: Terre / Brun
    '#715e00', // 3: Or / Ocre
    '#456300', // 4: Olive
    '#005500', // 5: Vert sombre
    '#006363', // 6: Teal (Sarcelle)
    '#004471', // 7: Cyan sombre
    '#000e6e', // 8: Bleu roi
    '#270071', // 9: Indigo
    '#4d0071', // 10: Violet
    '#710071', // 11: Magenta
    '#710041', // 12: Framboise
    '#71001d'  // 13: Rubis
];

/**
 * Retourne une couleur normalisée [r, g, b] à partir d'un index (MAPCOLOR13).
 * Supporte désormais jusqu'à 13 couleurs distinctes.
 */
export function getMapColor(index) {
    const idx = Math.max(1, Math.min(13, parseInt(index) || 1)) - 1;
    return parseHexColor(CATEGORICAL_PALETTE_13[idx]);
}

/**
 * Calcule la taille de la police pour que le nom tienne dans la largeur disponible.
 * @param {string} name 
 * @param {object} metrics Retourné par getLabelMetrics
 * @returns {number}
 */
export function computeLabelSize(name, metrics, atlas) {
    if (!name || !metrics || !atlas) return 10;

    let totalAdvance = 0;
    for (const char of name.normalize('NFC')) {
        const m = atlas.metrics[char] || atlas.metrics[' '];
        if (m) totalAdvance += m.advance;
    }

    if (totalAdvance === 0) return 10;

    // Calcul du nombre de caractères (normalisé)
    const charCount = [...name.normalize('NFC')].length;

    // Si moins de 10 caractères, on ajuste l'advance comme s'il y en avait 10
    // afin d'éviter que les noms courts ne deviennent trop gros.
    const effectiveAdvance = charCount < 10
        ? totalAdvance * (10 / charCount)
        : totalAdvance;

    // On ajuste le facteur de remplissage selon la longueur du texte
    const widthFactor = charCount > 15 ? 0.90 : 0.60;

    // Calcul de la taille de la police
    let scale = (metrics.width * widthFactor) / effectiveAdvance;

    // Marge de sécurité minime (2% pour éviter de coller aux bords)
    scale *= 0.98;

    return Math.max(0.001, Math.min(10.0, scale));
}

export function getTextGeometry(text, size, atlas) {
    const positions = [];
    const uvs = [];

    const scale = 1.0;
    const normalizedText = (text || "").normalize('NFC');

    // Calculate total width for horizontal centering
    let totalWidth = 0;
    for (const char of normalizedText) {
        const m = atlas.metrics[char] || atlas.metrics[' '];
        if (m) totalWidth += m.advance * scale;
    }

    let currentX = -totalWidth / 2;

    for (const char of normalizedText) {
        const m = atlas.metrics[char] || atlas.metrics[' '];
        if (!m) continue;

        const w = m.width * scale;
        const h = m.height * scale;

        // Quad positions (2 triangles) relative to (0,0)
        const x0 = currentX;
        const x1 = currentX + w;
        const y0 = -h / 2; // Simple vertical centering relative to baseline
        const y1 = h / 2;

        positions.push(
            [x0, y0], [x1, y0], [x0, y1],
            [x0, y1], [x1, y0], [x1, y1]
        );

        // UVs
        uvs.push(
            [m.u0, m.v0], [m.u1, m.v0], [m.u0, m.v1],
            [m.u0, m.v1], [m.u1, m.v0], [m.u1, m.v1]
        );

        currentX += m.advance * scale;
    }

    return { positions, uvs };
}
