import * as d3 from 'd3';
import earcut from 'earcut';
import { width, height, loadingDiv } from '../core/gpuContext.js';
import { isOrthographic, projection, zoomState } from '../core/camera.js';
import { getDenseOutline } from '../render/mapRenderer.js';
import { appState } from '../state/appState.js';
import { buffer as gpuBuffer, elements as gpuElements } from '../render/gpu.js';
import { flattenRingsMorph, getThickLineGeometryMorph, geometryBox, geometryBoxProjected, rewind, getLabelMetrics, getLocalScale, getMapColor, computeLabelSize, getTextGeometry, projMercator, projNE2, projMollweide } from '../math/geoUtils.js';

export function setupDataLoaders(deps) {
    const {
        fontAtlas,
        getCurrentProvider,
        getGraticulesEnabled,
        getTheme,
        getCurrentClampLat,
        getMorphingEnabled,
        mapState,
        redraw
    } = deps;

    const dummyBuffer = gpuBuffer(new Float32Array([0, 0, 0, 0])); // Safe fallback for any attribute

    function interleaveLineData(geom) {
        const vCount = geom.sides.length;
        if (vCount === 0) return null;
        const lineVerts = new Float32Array(vCount * 26);
        for (let vi = 0; vi < vCount; vi++) {
            let k = vi * 26;
            // Merc
            lineVerts[k + 0] = geom.p_Merc[vi * 2]; lineVerts[k + 1] = geom.p_Merc[vi * 2 + 1];
            lineVerts[k + 2] = geom.pr_Merc[vi * 2]; lineVerts[k + 3] = geom.pr_Merc[vi * 2 + 1];
            lineVerts[k + 4] = geom.n_Merc[vi * 2]; lineVerts[k + 5] = geom.n_Merc[vi * 2 + 1];
            // NE2
            lineVerts[k + 6] = (geom.p_NE2 && geom.p_NE2.length > 0) ? geom.p_NE2[vi * 2] : geom.p_Merc[vi * 2];
            lineVerts[k + 7] = (geom.p_NE2 && geom.p_NE2.length > 0) ? geom.p_NE2[vi * 2 + 1] : geom.p_Merc[vi * 2 + 1];
            lineVerts[k + 8] = (geom.pr_NE2 && geom.pr_NE2.length > 0) ? geom.pr_NE2[vi * 2] : geom.pr_Merc[vi * 2];
            lineVerts[k + 9] = (geom.pr_NE2 && geom.pr_NE2.length > 0) ? geom.pr_NE2[vi * 2 + 1] : geom.pr_Merc[vi * 2 + 1];
            lineVerts[k + 10] = (geom.n_NE2 && geom.n_NE2.length > 0) ? geom.n_NE2[vi * 2] : geom.n_Merc[vi * 2];
            lineVerts[k + 11] = (geom.n_NE2 && geom.n_NE2.length > 0) ? geom.n_NE2[vi * 2 + 1] : geom.n_Merc[vi * 2 + 1];
            // Moll
            lineVerts[k + 12] = (geom.p_Moll && geom.p_Moll.length > 0) ? geom.p_Moll[vi * 2] : geom.p_Merc[vi * 2];
            lineVerts[k + 13] = (geom.p_Moll && geom.p_Moll.length > 0) ? geom.p_Moll[vi * 2 + 1] : geom.p_Merc[vi * 2 + 1];
            lineVerts[k + 14] = (geom.pr_Moll && geom.pr_Moll.length > 0) ? geom.pr_Moll[vi * 2] : geom.pr_Merc[vi * 2];
            lineVerts[k + 15] = (geom.pr_Moll && geom.pr_Moll.length > 0) ? geom.pr_Moll[vi * 2 + 1] : geom.pr_Merc[vi * 2 + 1];
            lineVerts[k + 16] = (geom.n_Moll && geom.n_Moll.length > 0) ? geom.n_Moll[vi * 2] : geom.n_Merc[vi * 2];
            lineVerts[k + 17] = (geom.n_Moll && geom.n_Moll.length > 0) ? geom.n_Moll[vi * 2 + 1] : geom.n_Merc[vi * 2 + 1];
            // LL
            lineVerts[k + 18] = (geom.p_LonLat && geom.p_LonLat.length > 0) ? geom.p_LonLat[vi * 2] : geom.p_Merc[vi * 2];
            lineVerts[k + 19] = (geom.p_LonLat && geom.p_LonLat.length > 0) ? geom.p_LonLat[vi * 2 + 1] : geom.p_Merc[vi * 2 + 1];
            lineVerts[k + 20] = (geom.pr_LonLat && geom.pr_LonLat.length > 0) ? geom.pr_LonLat[vi * 2] : geom.pr_Merc[vi * 2];
            lineVerts[k + 21] = (geom.pr_LonLat && geom.pr_LonLat.length > 0) ? geom.pr_LonLat[vi * 2 + 1] : geom.pr_Merc[vi * 2 + 1];
            lineVerts[k + 22] = (geom.n_LonLat && geom.n_LonLat.length > 0) ? geom.n_LonLat[vi * 2] : geom.n_Merc[vi * 2];
            lineVerts[k + 23] = (geom.n_LonLat && geom.n_LonLat.length > 0) ? geom.n_LonLat[vi * 2 + 1] : geom.n_Merc[vi * 2 + 1];
            // Side + Pad
            lineVerts[k + 24] = geom.sides[vi];
            lineVerts[k + 25] = 0;
        }
        return gpuBuffer(lineVerts);
    }

    function processBinaryAtlas(binaryData, opts = {}) {
        if (!binaryData || !binaryData.meta) return;
        const { meta, header, buffer, dataOffset } = binaryData;

        const offsets = header.offsets;
        const polyPos = new Float32Array(buffer, dataOffset + offsets.polyPos, (offsets.polyIndices - offsets.polyPos) / 4);
        const polyIndices = new Uint32Array(buffer, dataOffset + offsets.polyIndices, (offsets.lpInd - offsets.polyIndices) / 4);
        const lpInd = new Uint32Array(buffer, dataOffset + offsets.lpInd, (offsets.lpStart - offsets.lpInd) / 4);
        const lpStart = new Uint32Array(buffer, dataOffset + offsets.lpStart, (buffer.byteLength - (dataOffset + offsets.lpStart)) / 4);

        const { countrySat, countryLit } = getTheme();

        meta.forEach(m => {
            const baseColor = getMapColor(m.mapcolor9);
            const hsl = d3.hsl(d3.rgb(baseColor[0] * 255, baseColor[1] * 255, baseColor[2] * 255));
            hsl.s = countrySat;
            hsl.l = countryLit;
            const rgb = hsl.rgb();
            const vColor = [rgb.r / 255, rgb.g / 255, rgb.b / 255];

            const feature = {
                type: 'Feature',
                iso: m.iso,
                displayName: m.name,
                baseColor: vColor,
                bboxes: m.bboxes,
                labelMetrics: m.labelMetrics,
                centroid: m.centroid,
                properties: { NAME: m.name, ISO_A2: m.iso, parentIso: m.parentIso, MAPCOLOR9: m.mapcolor9 },
                geometry: m.geometry,
                geoBox: m.geoBox,
                isBinary: true
            };

            const tCount = m.tri.count;
            const tOff = m.tri.offset;

            const stride = header.stride || 8;

            const pM = new Float32Array(tCount * 2);
            const pN = stride === 8 ? new Float32Array(tCount * 2) : pM;
            const pMo = stride === 8 ? new Float32Array(tCount * 2) : pM;
            const pL = stride === 8 ? new Float32Array(tCount * 2) : pM;

            const cols = new Float32Array(tCount * 3);
            const uvs = new Float32Array(tCount * 2);

            for (let i = 0; i < tCount; i++) {
                const gIdx = polyIndices[tOff + i];
                const base = gIdx * stride;

                pM[i * 2] = polyPos[base];
                pM[i * 2 + 1] = polyPos[base + 1];

                if (stride === 8) {
                    pN[i * 2] = polyPos[base + 2]; pN[i * 2 + 1] = polyPos[base + 3];
                    pMo[i * 2] = polyPos[base + 4]; pMo[i * 2 + 1] = polyPos[base + 5];
                    pL[i * 2] = polyPos[base + 6]; pL[i * 2 + 1] = polyPos[base + 7];
                }

                cols[i * 3] = feature.baseColor[0]; cols[i * 3 + 1] = feature.baseColor[1]; cols[i * 3 + 2] = feature.baseColor[2];
                // En mode lite, pL pointe sur pM, donc on a les coords voulues, mais l'uv n'est pas forcément correct si ce n'est pas orthographic. 
                // Cependant le rendu morphing desactivé n'a pas forcement besoin d'UV précis sauf shader avancé.
                uvs[i * 2] = (pL[i * 2] + 180) / 360; uvs[i * 2 + 1] = 1.0 - (pL[i * 2 + 1] + 90) / 180;
            }

            const featurePaths = [];
            const pathMeta = m.path;
            if (pathMeta) {
                for (let i = 0; i < pathMeta.count; i++) {
                    const pIdx = pathMeta.offset + i;
                    const startRaw = lpStart[pIdx];
                    const endRaw = (pIdx === header.pathCount - 1) ? lpInd.length : lpStart[pIdx + 1];
                    featurePaths.push(lpInd.slice(startRaw, endRaw));
                }
            }

            let totalLineVerts = 0;
            featurePaths.forEach(p => totalLineVerts += p.length * 2);

            const lineVerts = new Float32Array(totalLineVerts * 26);
            const lineElementsArray = new Uint32Array(Math.max(0, (totalLineVerts - featurePaths.length * 2) * 3));
            let vOffset = 0;
            let eOffset = 0;

            featurePaths.forEach(path => {
                const N = path.length;
                if (N < 2) return;
                const isClosed = (path[0] === path[N - 1]);
                const loopLen = isClosed ? N - 1 : N;
                const vPathStart = vOffset;

                for (let i = 0; i < loopLen; i++) {
                    const pIdx = i === 0 ? (isClosed ? loopLen - 1 : 0) : i - 1;
                    const cIdx = i;
                    const nIdx = i === loopLen - 1 ? (isClosed ? 0 : loopLen - 1) : i + 1;

                    const cur = path[cIdx], prev = path[pIdx], next = path[nIdx];

                    for (let side of [1, -1]) {
                        const k = vOffset * 26;
                        const numProjsAvailable = (stride === 8) ? 4 : 1;

                        for (let p = 0; p < 4; p++) {
                            const po = (stride === 8) ? p * 2 : 0;
                            const destOff = p * 6;

                            const baseIdx = cur * stride + po;
                            const prevIdx = prev * stride + po;
                            const nextIdx = next * stride + po;

                            lineVerts[k + destOff + 0] = polyPos[baseIdx];
                            lineVerts[k + destOff + 1] = polyPos[baseIdx + 1];
                            lineVerts[k + destOff + 2] = polyPos[prevIdx];
                            lineVerts[k + destOff + 3] = polyPos[prevIdx + 1];
                            lineVerts[k + destOff + 4] = polyPos[nextIdx];
                            lineVerts[k + destOff + 5] = polyPos[nextIdx + 1];
                        }
                        lineVerts[k + 24] = side;
                        lineVerts[k + 25] = 0;
                        vOffset++;
                    }

                    if (i < loopLen - 1 || isClosed) {
                        const nextIRel = (i === loopLen - 1) ? 0 : i + 1;
                        const currV = vOffset - 2;
                        const nextV = vPathStart + nextIRel * 2;
                        lineElementsArray[eOffset++] = currV; lineElementsArray[eOffset++] = currV + 1; lineElementsArray[eOffset++] = nextV;
                        lineElementsArray[eOffset++] = currV + 1; lineElementsArray[eOffset++] = nextV + 1; lineElementsArray[eOffset++] = nextV;
                    }
                }
            });

            const buf_pM = gpuBuffer(pM);

            const renderItem = {
                feature,
                box: m.bboxes.merc,
                posMercator: buf_pM,
                posNE2: stride === 8 ? gpuBuffer(pN) : buf_pM,
                posMollweide: stride === 8 ? gpuBuffer(pMo) : buf_pM,
                posLonLat: stride === 8 ? gpuBuffer(pL) : buf_pM,
                colors: gpuBuffer(cols),
                count: tCount,
                lineVertexBuffer: totalLineVerts > 0 ? gpuBuffer(lineVerts) : null,
                elements: lineElementsArray.length > 0 ? gpuElements({ data: lineElementsArray }) : null,
                isRegion: opts.isRegion,
                parentIso: m.parentIso
            };

            mapState.renderList.push(renderItem);
            if (!opts.isRegion) mapState.globalFeatures.push(feature);

            if (m.labelMetrics && deps.fontAtlas) {
                const countryName = feature.displayName || 'Unknown';
                const mMerc = m.labelMetrics.merc;
                const mNE2 = m.labelMetrics.ne2;
                const mMoll = m.labelMetrics.moll;

                const sM_orig = computeLabelSize(countryName, mMerc, deps.fontAtlas);
                const isAntarctica = feature.iso === 'ATA' || countryName.toLowerCase() === 'antarctica' || countryName === 'Antarctique';

                let anchorPoint = (mMerc && mMerc.geoPoint) ? mMerc.geoPoint : m.centroid;
                if (isAntarctica) {
                    anchorPoint = [anchorPoint[0], -80.0];
                }

                const sM = isAntarctica ? sM_orig * 0.4 : sM_orig;
                const sN = mNE2 ? computeLabelSize(countryName, mNE2, deps.fontAtlas) * (isAntarctica ? 0.4 : 1.0) : sM;
                const sMo = mMoll ? computeLabelSize(countryName, mMoll, deps.fontAtlas) * (isAntarctica ? 0.4 : 1.0) : sM;

                const lsMerc = getLocalScale(projMercator, anchorPoint);
                const orthoProj = d3.geoOrthographic().scale(160).rotate([-anchorPoint[0], -anchorPoint[1]]);
                const lsOrtho = getLocalScale(orthoProj, anchorPoint);
                const sO = sM * (lsOrtho / lsMerc);

                mapState.textLabels.push({
                    name: countryName,
                    centroid: anchorPoint,
                    size: sM,
                    iso: feature.iso,
                    isRegion: opts.isRegion,
                    parentIso: opts.parentIso || m.parentIso
                });

                const geom = getTextGeometry(countryName, 1.0, deps.fontAtlas);
                if (geom && geom.positions.length > 0) {
                    mapState.textRenderList.push({
                        name: countryName,
                        centroid: anchorPoint,
                        sizes: [sM, sN, sMo, sO],
                        iso: feature.iso,
                        aMercator: projMercator(anchorPoint),
                        aNE2: projNE2(anchorPoint),
                        aMollweide: projMollweide(anchorPoint),
                        aLonLat: anchorPoint,
                        positions: gpuBuffer(geom.positions),
                        uvs: gpuBuffer(geom.uvs),
                        count: geom.positions.length,
                        isRegion: opts.isRegion,
                        parentIso: opts.parentIso || m.parentIso
                    });
                }
            }
        });
    }

    /**
     * Updates ONLY the color buffers of existing render items.
     * Prevents expensive geometry re-triangulation when only theme colors change.
     */
    function updateTheme() {
        const { countrySat, countryLit, mapBackgroundColor } = getTheme();

        // Update background color buffer if it exists
        if (mapState.bgRenderData && mapState.bgRenderData.colors) {
            const count = mapState.bgRenderData.count;
            const newCols = new Float32Array(count * 3);
            for (let i = 0; i < count; i++) {
                newCols[i * 3] = mapBackgroundColor[0];
                newCols[i * 3 + 1] = mapBackgroundColor[1];
                newCols[i * 3 + 2] = mapBackgroundColor[2];
            }
            mapState.bgRenderData.colors({ data: newCols });
        }

        // Update each country/region color buffer
        mapState.renderList.forEach(item => {
            const propColorIdx = item.feature.properties.MAPCOLOR9 || 1;
            const baseColor = getMapColor(propColorIdx);
            const hsl = d3.hsl(d3.rgb(baseColor[0] * 255, baseColor[1] * 255, baseColor[2] * 255));
            hsl.s = countrySat;
            hsl.l = countryLit;
            const rgb = hsl.rgb();
            const vColor = [rgb.r / 255, rgb.g / 255, rgb.b / 255];
            item.feature.baseColor = vColor;

            const tCount = item.count;
            const newCols = new Float32Array(tCount * 3);
            for (let i = 0; i < tCount; i++) {
                newCols[i * 3] = vColor[0];
                newCols[i * 3 + 1] = vColor[1];
                newCols[i * 3 + 2] = vColor[2];
            }
            item.colors({ data: newCols });
        });
        redraw();
    }

    function loadMapBase() {
        const currentClampLat = getCurrentClampLat();
        const morphing = getMorphingEnabled();
        const projKey = appState.get('projection');
        const activeProjections = morphing ? null : {
            merc: projKey === 'mercator' || projKey === 'miller',
            ne2: projKey === 'naturalearth2',
            moll: projKey === 'mollweide',
            lonlat: projKey === 'lonlat'
        };

        let pM = [], pN = [], pMo = [], pL = [], cols = [], barys = [], uvs = [];
        const { mapBackgroundColor } = getTheme();
        const lonStep = 5;
        const latStep = 5;

        for (let lon = -180; lon < 180; lon += lonStep) {
            for (let lat = -90; lat < 90; lat += latStep) {
                const pts = [
                    [lon, lat], [lon + lonStep, lat],
                    [lon + lonStep, lat + latStep], [lon, lat + latStep]
                ];

                const projPts = pts.map(p => {
                    const safeLat = Math.max(-currentClampLat, Math.min(currentClampLat, p[1]));
                    const safe = [p[0], safeLat];
                    return {
                        m: (!activeProjections || activeProjections.merc) ? projMercator(safe) : null,
                        n: (!activeProjections || activeProjections.ne2) ? projNE2(safe) : null,
                        mo: (!activeProjections || activeProjections.moll) ? projMollweide(safe) : null,
                        ll: safe,
                        uv: [(p[0] + 180) / 360, 1.0 - (p[1] + 90) / 180]
                    };
                });

                const indices = [0, 1, 2, 0, 2, 3];
                for (let j = 0; j < indices.length; j++) {
                    const i = indices[j];
                    const p = projPts[i];
                    if (p.m) pM.push(p.m);
                    if (p.n) pN.push(p.n);
                    if (p.mo) pMo.push(p.mo);
                    if (p.ll && (!activeProjections || activeProjections.lonlat)) pL.push(p.ll);

                    uvs.push(p.uv);
                    cols.push(mapBackgroundColor);

                    const bIdx = j % 3;
                    if (bIdx === 0) barys.push([1, 0, 0]);
                    else if (bIdx === 1) barys.push([0, 1, 0]);
                    else barys.push([0, 0, 1]);
                }
            }
        }

        // We must ensure that ALL Vertex Buffers have the same vertex count to avoid WebGPU draw errors,
        // even if the shader doesn't use the inactive projections.
        const buf_pM = pM.length > 0 ? gpuBuffer(pM) : null;
        const buf_pN = pN.length > 0 ? gpuBuffer(pN) : null;
        const buf_pMo = pMo.length > 0 ? gpuBuffer(pMo) : null;
        const buf_pL = pL.length > 0 ? gpuBuffer(pL) : null;

        // The fallback should be any of the non-null buffers.
        const anyBuf = buf_pN || buf_pMo || buf_pL || buf_pM || dummyBuffer;

        mapState.bgRenderData = {
            posMercator: buf_pM || anyBuf,
            posNE2: buf_pN || anyBuf,
            posMollweide: buf_pMo || anyBuf,
            posLonLat: buf_pL || anyBuf,
            uv: gpuBuffer(uvs),
            colors: gpuBuffer(cols),
            barycentric: gpuBuffer(barys),
            count: uvs.length
        };

        const topRing = [], bottomRing = [], leftRing = [], rightRing = [];
        const boundaryStep = 1.0;
        for (let lon = -180; lon <= 180; lon += boundaryStep) {
            bottomRing.push([lon, -currentClampLat]);
            topRing.push([lon, currentClampLat]);
        }
        for (let lat = -currentClampLat; lat <= currentClampLat; lat += boundaryStep) {
            leftRing.push([-180, lat]);
            rightRing.push([180, lat]);
        }

        const createOutlineItem = (rings) => {
            const geom = getThickLineGeometryMorph(rings, currentClampLat, true, activeProjections);
            return {
                lineVertexBuffer: interleaveLineData(geom),
                elements: gpuElements({ data: new Uint32Array(geom.indices) })
            };
        };

        mapState.outlineHorizontalData = createOutlineItem([topRing, bottomRing]);
        mapState.outlineVerticalData = createOutlineItem([leftRing, rightRing]);
    }

    async function loadGraticules() {
        try {
            const graticule = d3.geoGraticule();
            const data = graticule();
            const currentClampLat = getCurrentClampLat();

            let allP_M = [], allP_N = [], allP_Mo = [], allP_L = [];
            let allPr_M = [], allPr_N = [], allPr_Mo = [], allPr_L = [];
            let allNx_M = [], allNx_N = [], allNx_Mo = [], allNx_L = [];
            let allSides = [];
            let allIndices = [];
            let vertexOffset = 0;

            const morphing = getMorphingEnabled();
            const projKey = appState.get('projection');
            const activeProjections = morphing ? null : {
                merc: projKey === 'mercator' || projKey === 'miller',
                ne2: projKey === 'naturalearth2',
                moll: projKey === 'mollweide',
                lonlat: projKey === 'lonlat'
            };

            data.coordinates.forEach(ring => {
                const geom = getThickLineGeometryMorph([ring], currentClampLat, false, activeProjections);
                if (geom.p_Merc.length > 0) { allP_M.push(...geom.p_Merc); allPr_M.push(...geom.pr_Merc); allNx_M.push(...geom.n_Merc); }
                if (geom.p_NE2.length > 0) { allP_N.push(...geom.p_NE2); allPr_N.push(...geom.pr_NE2); allNx_N.push(...geom.n_NE2); }
                if (geom.p_Moll.length > 0) { allP_Mo.push(...geom.p_Moll); allPr_Mo.push(...geom.pr_Moll); allNx_Mo.push(...geom.n_Moll); }
                if (geom.p_LonLat.length > 0) { allP_L.push(...geom.p_LonLat); allPr_L.push(...geom.pr_LonLat); allNx_L.push(...geom.n_LonLat); }
                allSides.push(...geom.sides);
                geom.indices.forEach(idx => allIndices.push(idx + vertexOffset));
                vertexOffset += geom.sides.length;
            });

            if (allP_M.length > 0 || allP_N.length > 0 || allP_Mo.length > 0 || allP_L.length > 0) {
                const combinedGeom = {
                    p_Merc: allP_M, pr_Merc: allPr_M, n_Merc: allNx_M,
                    p_NE2: allP_N, pr_NE2: allPr_N, n_NE2: allNx_N,
                    p_Moll: allP_Mo, pr_Moll: allPr_Mo, n_Moll: allNx_Mo,
                    p_LonLat: allP_L, pr_LonLat: allPr_L, n_LonLat: allNx_L,
                    sides: allSides,
                    indices: allIndices
                };
                mapState.graticuleRenderData = {
                    lineVertexBuffer: interleaveLineData(combinedGeom),
                    elements: gpuElements({ data: new Uint32Array(allIndices) })
                };
                redraw();
            }
        } catch (e) {
            console.warn('Could not load graticules:', e);
        }
    }

    const getLocalScale = (proj, pt) => {
        const p1 = proj(pt);
        const p2 = proj([pt[0] + 0.1, pt[1]]);
        if (!p1 || !p2) return 1.0;
        return Math.abs(p2[0] - p1[0]);
    };

    function processAndAddFeature(v, opts = {}) {
        const { countrySat, countryLit } = getTheme();
        const { mapState, fontAtlas } = deps;
        const currentClampLat = getCurrentClampLat();

        const countryName = v.properties.NAME_FR || v.properties.name_fr || v.properties.NAME || v.properties.name || v.properties.ADMIN || v.properties.admin || "Unknown";
        v.displayName = countryName;

        const getIso = (p) => {
            const val = p.ADM0_A3 || p.adm0_a3 || p.ISO_A2 || p.iso_a2;
            if (!val || val === "-99" || val === -99) return "XX";
            return val;
        };
        v.iso = getIso(v.properties).toUpperCase();

        const propColorIdx = v.properties.MAPCOLOR9 || v.properties.mapcolor9 || 1;
        const baseColor = getMapColor(propColorIdx);
        v.baseColor = baseColor;

        // Apply theme HSL adjustments
        const hsl = d3.hsl(d3.rgb(baseColor[0] * 255, baseColor[1] * 255, baseColor[2] * 255));
        hsl.s = countrySat;
        hsl.l = countryLit;
        const rgb = hsl.rgb();
        const vColor = [rgb.r / 255, rgb.g / 255, rgb.b / 255];

        let allPosMerc = [], allPosNE2 = [], allPosMoll = [], allPosLonLat = [], allColors = [], allUVs = [];
        let allP_M = [], allP_N = [], allP_Mo = [], allP_L = [];
        let allPr_M = [], allPr_N = [], allPr_Mo = [], allPr_L = [];
        let allNx_M = [], allNx_N = [], allNx_Mo = [], allNx_L = [];
        let allSides = [];
        let allIndices = [];
        let vertexOffset = 0;

        const morphing = getMorphingEnabled();
        const projKey = appState.get('projection');

        // Define which projections we actually need to calculate
        const activeProjections = morphing ? null : {
            merc: projKey === 'mercator' || projKey === 'miller',
            ne2: projKey === 'naturalearth2',
            moll: projKey === 'mollweide',
            lonlat: projKey === 'lonlat'
        };

        const addGeo = (rings) => {
            // Pass activeProjections to skip redundant D3 projections
            const flat = flattenRingsMorph(rings, currentClampLat, activeProjections);

            // In non-morphing mode, we use the active projection as the triangulation pivot
            const pivotPts = (activeProjections && !activeProjections.merc)
                ? (flat.ptsNE2.length > 0 ? flat.ptsNE2 : (flat.ptsMoll.length > 0 ? flat.ptsMoll : flat.ptsLonLat))
                : flat.ptsMerc;

            if (pivotPts.length > 0) {
                const tris = earcut(pivotPts, flat.holes);
                for (let t = 0; t < tris.length; t++) {
                    const idx = tris[t] * 2;

                    if (flat.ptsMerc.length > 0) allPosMerc.push([flat.ptsMerc[idx], flat.ptsMerc[idx + 1]]);
                    if (flat.ptsNE2.length > 0) allPosNE2.push([flat.ptsNE2[idx], flat.ptsNE2[idx + 1]]);
                    if (flat.ptsMoll.length > 0) allPosMoll.push([flat.ptsMoll[idx], flat.ptsMoll[idx + 1]]);
                    if (flat.ptsLonLat.length > 0) allPosLonLat.push([flat.ptsLonLat[idx], flat.ptsLonLat[idx + 1]]);

                    allColors.push(vColor);

                    const ptLonLat = (flat.ptsLonLat.length > 0) ? [flat.ptsLonLat[idx], flat.ptsLonLat[idx + 1]] : [0, 0];
                    allUVs.push([(ptLonLat[0] + 180) / 360, 1.0 - (ptLonLat[1] + 90) / 180]);
                }
            }

            const lg = getThickLineGeometryMorph(rings, currentClampLat, false, activeProjections);
            if (lg.p_Merc.length > 0 || lg.p_NE2.length > 0 || lg.p_Moll.length > 0 || lg.p_LonLat.length > 0) {
                if (lg.p_Merc.length > 0) { allP_M.push(...lg.p_Merc); allPr_M.push(...lg.pr_Merc); allNx_M.push(...lg.n_Merc); }
                if (lg.p_NE2.length > 0) { allP_N.push(...lg.p_NE2); allPr_N.push(...lg.pr_NE2); allNx_N.push(...lg.n_NE2); }
                if (lg.p_Moll.length > 0) { allP_Mo.push(...lg.p_Moll); allPr_Mo.push(...lg.pr_Moll); allNx_Mo.push(...lg.n_Moll); }
                if (lg.p_LonLat.length > 0) { allP_L.push(...lg.p_LonLat); allPr_L.push(...lg.pr_LonLat); allNx_L.push(...lg.n_LonLat); }

                allSides.push(...lg.sides);
                lg.indices.forEach(idx => allIndices.push(idx + vertexOffset));
                vertexOffset += lg.sides.length;
            }
        };
        if (v.geometry.type === 'Polygon') addGeo(v.geometry.coordinates);
        else if (v.geometry.type === 'MultiPolygon') v.geometry.coordinates.forEach(r => addGeo(r));

        if (allPosMerc.length > 0 || allPosNE2.length > 0 || allPosMoll.length > 0 || allPosLonLat.length > 0) {
            const bGeo = geometryBox(v.geometry);
            const combinedGeom = {
                p_Merc: allP_M, pr_Merc: allPr_M, n_Merc: allNx_M,
                p_NE2: allP_N, pr_NE2: allPr_N, n_NE2: allNx_N,
                p_Moll: allP_Mo, pr_Moll: allPr_Mo, n_Moll: allNx_Mo,
                p_LonLat: allP_L, pr_LonLat: allPr_L, n_LonLat: allNx_L,
                sides: allSides,
                indices: allIndices
            };

            const buf_pM = allPosMerc.length > 0 ? gpuBuffer(allPosMerc) : null;
            const buf_pN = allPosNE2.length > 0 ? gpuBuffer(allPosNE2) : null;
            const buf_pMo = allPosMoll.length > 0 ? gpuBuffer(allPosMoll) : null;
            const buf_pL = allPosLonLat.length > 0 ? gpuBuffer(allPosLonLat) : null;

            const anyBuf = buf_pN || buf_pMo || buf_pL || buf_pM || dummyBuffer;

            mapState.renderList.push({
                feature: v,
                box: (() => {
                    if (isOrthographic) return geometryBoxProjected(v.geometry, projection);

                    const projKey = appState.get('projection');
                    if (projKey === 'mercator' || projKey === 'miller') {
                        const pA = projMercator([bGeo[0][0], bGeo[0][1]]);
                        const pB = projMercator([bGeo[1][0], bGeo[1][1]]);
                        return [[Math.min(pA[0], pB[0]), Math.min(pA[1], pB[1])], [Math.max(pA[0], pB[0]), Math.max(pA[1], pB[1])]];
                    }
                    if (projKey === 'naturalearth2') return geometryBoxProjected(v.geometry, projNE2);
                    if (projKey === 'mollweide') return geometryBoxProjected(v.geometry, projMollweide);

                    return geometryBoxProjected(v.geometry, projection);
                })(),
                posMercator: buf_pM || anyBuf,
                posNE2: buf_pN || anyBuf,
                posMollweide: buf_pMo || anyBuf,
                posLonLat: buf_pL || anyBuf,
                colors: gpuBuffer(allColors), uv: gpuBuffer(allUVs),
                count: allColors.length,
                lineVertexBuffer: allSides.length > 0 ? interleaveLineData(combinedGeom) : null,
                elements: allIndices.length > 0 ? gpuElements({ data: new Uint32Array(allIndices) }) : null,
                isRegion: opts.isRegion,
                parentIso: opts.parentIso
            });

            const mMerc = getLabelMetrics(v, projMercator);
            const sizeMerc_orig = computeLabelSize(countryName, mMerc, fontAtlas);
            const isAntarctica = v.iso === 'ATA' || countryName.toLowerCase() === 'antarctica' || countryName === 'Antarctique';
            const sizeMerc = isAntarctica ? sizeMerc_orig * 0.4 : sizeMerc_orig;

            let anchorPoint = (mMerc && mMerc.geoPoint) ? mMerc.geoPoint : v.bestCentroid;
            if (isAntarctica) {
                anchorPoint = [anchorPoint[0], -80.0];
            }

            const lsMerc = getLocalScale(projMercator, anchorPoint);
            const lsNE2 = getLocalScale(projNE2, anchorPoint);
            const lsMoll = getLocalScale(projMollweide, anchorPoint);
            const lsOrtho = getLocalScale(d3.geoOrthographic().scale(160).rotate([-anchorPoint[0], -anchorPoint[1]]), anchorPoint);

            const sizeNE2 = sizeMerc * (lsNE2 / lsMerc);
            const sizeMoll = sizeMerc * (lsMoll / lsMerc);
            const sizeOrtho = sizeMerc * (lsOrtho / lsMerc);

            if (anchorPoint) {
                mapState.textLabels.push({
                    name: countryName,
                    centroid: anchorPoint,
                    size: sizeMerc,
                    iso: v.iso,
                    isRegion: opts.isRegion,
                    parentIso: opts.parentIso
                });

                const geom = getTextGeometry(countryName, 1.0, fontAtlas);
                mapState.textRenderList.push({
                    name: countryName,
                    centroid: anchorPoint,
                    sizes: [sizeMerc, sizeNE2, sizeMoll, sizeOrtho],
                    iso: v.iso,
                    aMercator: projMercator(anchorPoint),
                    aNE2: projNE2(anchorPoint),
                    aMollweide: projMollweide(anchorPoint),
                    aLonLat: anchorPoint,
                    positions: gpuBuffer(geom.positions),
                    uvs: gpuBuffer(geom.uvs),
                    count: geom.positions.length,
                    isRegion: opts.isRegion,
                    parentIso: opts.parentIso
                });
            }
        }
    }

    async function loadRegion(iso, clearPrevious = true, focusMode = false) {
        const currentProvider = getCurrentProvider();
        const res = appState.get('default_quality') || '10m';

        if (currentProvider.loadStatesData && !mapState.statesProcessed && (res === '10m' || res === '5m')) {
            loadingDiv.style.display = 'block';
            loadingDiv.innerText = 'Chargement des régions...';
            try {
                const sData = await currentProvider.loadStatesData(res);
                if (sData && sData.meta) {
                    processBinaryAtlas(sData, { isRegion: true });
                }
                mapState.statesProcessed = true;
            } catch (e) {
                console.error("Failed to load regional data:", e);
            }
            loadingDiv.style.display = 'none';
        }

        const isAlreadyLoaded = mapState.loadedRegions.has(iso);

        if (clearPrevious) {
            const wasOnlyOneLoaded = mapState.loadedRegions.size === 1 && isAlreadyLoaded;
            const sameFocusMode = mapState.exclusiveFocusMode === focusMode;

            if (wasOnlyOneLoaded && sameFocusMode) {
                mapState.loadedRegions.clear();
                mapState.exclusiveFocusMode = false;
                redraw();
                return;
            }

            mapState.loadedRegions.clear();
            mapState.loadedRegions.add(iso);
            mapState.exclusiveFocusMode = focusMode;
        } else {
            mapState.exclusiveFocusMode = false;
            if (isAlreadyLoaded) {
                mapState.loadedRegions.delete(iso);
            } else {
                mapState.loadedRegions.add(iso);
            }
        }

        redraw();
    }

    async function loadGlobalData() {
        const tGlobalStart = performance.now();
        console.log("--- Chargement ---");

        try {
            const currentProvider = getCurrentProvider();
            loadingDiv.style.display = 'block';
            loadingDiv.innerText = `Loading ${currentProvider.id.toUpperCase()} Map...`;

            if (mapState.renderList.length > 0) {
                const buffersToDestroy = new Set();
                const addBuf = (buf) => { if (buf && buf.destroy) buffersToDestroy.add(buf); };

                mapState.renderList.forEach(item => {
                    addBuf(item.posMercator); addBuf(item.posNE2); addBuf(item.posMollweide); addBuf(item.posLonLat);
                    addBuf(item.colors); addBuf(item.barycentric); addBuf(item.uv);
                    addBuf(item.pA_Merc); addBuf(item.pA_NE2); addBuf(item.pA_Moll); addBuf(item.pA_LonLat);
                    addBuf(item.pr_Merc); addBuf(item.pr_NE2); addBuf(item.pr_Moll); addBuf(item.pr_LonLat);
                    addBuf(item.nx_Merc); addBuf(item.nx_NE2); addBuf(item.nx_Moll); addBuf(item.nx_LonLat);
                    addBuf(item.sides);
                });

                mapState.textRenderList.forEach(item => {
                    addBuf(item.positions); addBuf(item.uvs);
                });

                for (const buf of buffersToDestroy) {
                    try { buf.destroy(); } catch (e) { }
                }

                mapState.renderList = [];
                mapState.textLabels = [];
                mapState.textRenderList = [];
                mapState.globalFeatures = [];
                mapState.loadedRegions.clear();
            }

            const data = await currentProvider.loadData((percent) => {
                loadingDiv.innerText = `Loading ${currentProvider.id.toUpperCase()} Map Data (${percent}%)...`;
            });

            const tPrepStart = performance.now();
            if (data.isBinary) {
                const tCountriesStart = performance.now();
                processBinaryAtlas(data.countries, { isRegion: false });
                console.log(`  - Pays : ${(performance.now() - tCountriesStart).toFixed(2)}ms`);

                if (data.states && data.states.meta) {
                    const tStatesStart = performance.now();
                    processBinaryAtlas(data.states, { isRegion: true });
                    mapState.statesProcessed = true;
                    console.log(`  - États/Régions : ${(performance.now() - tStatesStart).toFixed(2)}ms`);
                } else {
                    mapState.statesProcessed = false;
                }
            } else {
                data.forEach(v => {
                    rewind(v);
                    mapState.globalFeatures.push(v);
                    processAndAddFeature(v);
                });
            }
            console.log(`Géométrie totale : ${(performance.now() - tPrepStart).toFixed(2)}ms`);

            const tBaseStart = performance.now();
            const tMapBaseStart = performance.now();
            loadMapBase();
            console.log(`  - Fond de carte : ${(performance.now() - tMapBaseStart).toFixed(2)}ms`);

            if (getGraticulesEnabled()) {
                const tGraticulesStart = performance.now();
                loadGraticules();
                console.log(`  - Graticules : ${(performance.now() - tGraticulesStart).toFixed(2)}ms`);
            }
            console.log(`Fond & Grilles total : ${(performance.now() - tBaseStart).toFixed(2)}ms`);

            const tRedrawStart = performance.now();
            redraw();
            console.log(`Rendu initial : ${(performance.now() - tRedrawStart).toFixed(2)}ms`);

            loadingDiv.style.display = 'none';
            console.log(`Total : ${((performance.now() - tGlobalStart) / 1000).toFixed(2)}s`);

        } catch (e) {
            console.error("Erreur :", e);
            loadingDiv.innerText = "Error loading map data: " + e.message;
        }
    }

    function rebuildGeometry() {
        loadingDiv.style.display = 'block';
        loadingDiv.innerText = `Reprojection de la carte...`;

        const buffersToDestroy = new Set();
        const addBuf = (buf) => { if (buf && buf.destroy) buffersToDestroy.add(buf); };

        mapState.renderList.forEach(item => {
            addBuf(item.posMercator); addBuf(item.posNE2); addBuf(item.posMollweide); addBuf(item.posLonLat);
            addBuf(item.colors); addBuf(item.barycentric); addBuf(item.uv);
            addBuf(item.pA_Merc); addBuf(item.pA_NE2); addBuf(item.pA_Moll); addBuf(item.pA_LonLat);
            addBuf(item.pr_Merc); addBuf(item.pr_NE2); addBuf(item.pr_Moll); addBuf(item.pr_LonLat);
            addBuf(item.nx_Merc); addBuf(item.nx_NE2); addBuf(item.nx_Moll); addBuf(item.nx_LonLat);
            addBuf(item.sides);
            if (item.elements && item.elements.destroy) addBuf(item.elements);
        });

        mapState.textRenderList.forEach(item => {
            addBuf(item.positions); addBuf(item.uvs);
        });

        for (const buf of buffersToDestroy) {
            try { buf.destroy(); } catch (e) { }
        }

        const extraItems = mapState.renderList.filter(item => item.isRegion);

        mapState.renderList = [];
        mapState.textLabels = [];
        mapState.textRenderList = [];

        loadMapBase();
        if (getGraticulesEnabled()) {
            loadGraticules();
        }

        const total = mapState.globalFeatures.length + extraItems.length;
        let count = 0;
        let featIdx = 0;
        let extraIdx = 0;

        const tReprojStart = performance.now();
        function processChunk() {
            const start = performance.now();
            while (performance.now() - start < 30) {
                if (featIdx < mapState.globalFeatures.length) {
                    processAndAddFeature(mapState.globalFeatures[featIdx]);
                    featIdx++;
                    count++;
                } else if (extraIdx < extraItems.length) {
                    const item = extraItems[extraIdx];
                    processAndAddFeature(item.feature, {
                        isRegion: item.isRegion,
                        parentIso: item.parentIso
                    });
                    extraIdx++;
                    count++;
                } else {
                    loadingDiv.style.display = 'none';
                    const tDrawStart = performance.now();
                    redraw();
                    console.log(`Reprojection terminée en ${(performance.now() - tReprojStart).toFixed(2)}ms (Rendu final: ${(performance.now() - tDrawStart).toFixed(2)}ms)`);
                    return;
                }
            }
            loadingDiv.innerText = `Reprojection... ${Math.floor((count / total) * 100)}%`;
            redraw();
            requestAnimationFrame(processChunk);
        }

        requestAnimationFrame(processChunk);
    }

    return { loadGlobalData, loadRegion, loadGraticules, loadMapBase, rebuildGeometry, updateTheme };
}


