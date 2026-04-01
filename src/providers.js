import { rewind, geometryBox } from './math/geoUtils.js';
import { appState } from './state/appState.js';


export const NATURAL_EARTH_PROVIDER = {
    id: 'natural_earth',
    async loadData(onProgress) {
        const tStart = performance.now();
        const res = appState.get('default_quality') || '10m';

        async function fetchAndDecode(url) {
            const t0 = performance.now();
            const response = await fetch(url);
            if (!response.ok) return null;

            const contentType = response.headers.get('content-type');
            if (contentType && contentType.includes('text/html')) {
                return null;
            }

            const ds = new DecompressionStream('gzip');
            const decompressedStream = response.body.pipeThrough(ds);

            const reader = decompressedStream.getReader();
            const chunks = [];
            let totalLen = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                chunks.push(value);
                totalLen += value.length;
            }
            const buf = new Uint8Array(totalLen);
            let offset = 0;
            for (let chunk of chunks) {
                buf.set(chunk, offset);
                offset += chunk.length;
            }

            const t1 = performance.now();

            const magic = new TextDecoder().decode(buf.slice(0, 4));
            if (magic !== 'GEOB') throw new Error("Format Binaire non reconnu");

            const dataView = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
            const headerLen = dataView.getUint32(4, true);
            const headerStr = new TextDecoder().decode(buf.slice(8, 8 + headerLen));
            const header = JSON.parse(headerStr);

            const metaOffset = 8 + headerLen;
            const metaStr = new TextDecoder().decode(buf.slice(metaOffset, metaOffset + header.metaLength));
            const meta = JSON.parse(metaStr);

            const dataOffset = metaOffset + header.metaLength;
            const t2 = performance.now();

            return {
                meta,
                header,
                buffer: buf.buffer,
                dataOffset,
                timings: {
                    fetch: t1 - t0,
                    parse: t2 - t1
                }
            };
        }

        this._fetchAndDecode = fetchAndDecode;
        this._statesLoaded = false;
        this._statesPromise = null;

        const urlParams = new URL(window.location.href).searchParams;
        const morphing = urlParams.get('morphing') !== 'false';
        let proj = urlParams.get('proj') || 'mercator';
        if (proj === 'naturalearth2') proj = 'ne2';
        this._suffix = morphing ? '' : `_${proj}`;

        const cData = await fetchAndDecode(`data/binary/${res}/countries_${res}${this._suffix}.bin`);

        if (!cData) {
            throw new Error("Échec du chargement des fichiers pays.");
        }

        console.log(`Fetch & Gzip : ${cData.timings.fetch.toFixed(2)}ms`);
        console.log(`Parsing JSON : ${cData.timings.parse.toFixed(2)}ms`);

        if (onProgress) onProgress(100);

        return {
            isBinary: true,
            countries: cData,
            states: { meta: null }
        };
    },
    async loadStatesData(res) {
        if (this._statesLoaded || this._statesPromise) return this._statesPromise;
        if (!this._fetchAndDecode) return null;

        this._statesPromise = this._fetchAndDecode(`data/binary/${res}/states_${res}${this._suffix || ''}.bin`).then(sData => {
            this._statesLoaded = true;
            return sData || { meta: null };
        });
        return this._statesPromise;
    },
    handleRightClick(feature, { loadRegion, isCtrlShift, isCtrl }) {
        const iso = feature.properties?.parentIso || feature.iso;
        if (!iso || iso === "UNK") return;

        if (isCtrlShift) {
            loadRegion(iso, true, true);
        } else if (isCtrl) {
            loadRegion(iso, false, false);
        } else {
            loadRegion(iso, true, false);
        }
    }
};

export function getProvider(id) {
    return NATURAL_EARTH_PROVIDER;
}
