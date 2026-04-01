/**
 * shaders.js — Pipelines WebGPU (WGSL) remplaçant les shaders regl/GLSL.
 * Pipelines: drawPolygons, drawThickLines, drawText, drawGlobeBackground, drawThickCircle
 *
 * Stratégie uniforms:
 *   - Un grand buffer uniforme par pipeline (ring buffer, 256 slots de 256 octets)
 *   - Dynamic offset: setBindGroup(0, bg, [slotIndex * 256])
 *   - device.queue.writeBuffer() avant chaque draw
 *
 * Textures (satellite, font atlas):
 *   - group(1): sampler + texture_2d — rarement changé
 */
import { device, presentationFormat } from '../core/gpuContext.js';

// ─── Constantes ────────────────────────────────────────────────────────────────
const RING_SLOTS = 4096;      // slots max par frame
const SLOT_STRIDE = 256;       // bytes par slot (alignement typique = 256)
const RING_SIZE = RING_SLOTS * SLOT_STRIDE;

// ─── Blend state standard (src_alpha / one_minus_src_alpha) ────────────────────
const BLEND_OVER = {
    color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

// ─── Ring buffer uniforme global (partagé par toutes les pipelines) ────────────
let uniformRingBuffer = null;
let uniformRingArray = null;   // Float32Array view sur le même buffer CPU (pour writeBuffer)
let ringSlotIndex = 0;      // reset chaque frame

function ensureRingBuffer() {
    if (!uniformRingBuffer) {
        uniformRingBuffer = device.createBuffer({
            label: 'UniformRingBuffer',
            size: RING_SIZE,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        uniformRingArray = new Float32Array(RING_SIZE / 4);
    }
}

export function resetUniformRing() {
    ringSlotIndex = 0;
}

/**
 * Alloue un slot dans le ring buffer et écrit les données.
 * @param {Float32Array} data  Données à écrire
 * @returns {number} offset en octets dans le ring buffer
 */
function allocSlot(data) {
    ensureRingBuffer();
    const offset = ringSlotIndex * SLOT_STRIDE;
    device.queue.writeBuffer(uniformRingBuffer, offset, data);
    ringSlotIndex = (ringSlotIndex + 1) % RING_SLOTS;
    return offset;
}

// ─── Helper: créer un GPUShaderModule ──────────────────────────────────────────
function makeShader(label, code) {
    return device.createShaderModule({ label, code });
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. DRAW POLYGONS
// ─────────────────────────────────────────────────────────────────────────────

const POLY_WGSL = /* wgsl */`
struct Uniforms {
    uFrom         : f32,
    uTo           : f32,
    uMorph        : f32,
    uOpacity      : f32,
    uTranslate    : vec2f,
    uScale        : f32,
    uOffset       : f32,
    uResolution   : vec2f,
    uRotate       : vec2f,
    uShowSatellite: f32,
    _pad          : f32,
};

@group(0) @binding(0) var<uniform> u : Uniforms;
@group(1) @binding(0) var uSampler  : sampler;
@group(1) @binding(1) var uTex      : texture_2d<f32>;

struct VIn {
    @location(0) aMerc  : vec2f,
    @location(1) aNE2   : vec2f,
    @location(2) aMoll  : vec2f,
    @location(3) aLL    : vec2f,
    @location(4) aUV    : vec2f,
    @location(5) aColor : vec3f,
};
struct VOut {
    @builtin(position) pos : vec4f,
    @location(0) vColor    : vec3f,
    @location(1) vUV       : vec2f,
    @location(2) vZ        : f32,
};

const PI = 3.14159265358979323846f;

fn getPos(idx: f32, m: vec2f, n: vec2f, mo: vec2f, ortho: vec3f, rawM: vec2f) -> vec3f {
    if (idx > 9.0) {
        let px = rawM * u.uScale + u.uTranslate + vec2f(u.uOffset, 0.0);
        var c = (px / u.uResolution) * 2.0 - 1.0; c.y = -c.y;
        return vec3f(c, 0.0);
    }
    if (idx < 0.5) { return vec3f(m, 0.0); }
    if (idx < 1.5) { return vec3f(n, 0.0); }
    if (idx < 2.5) { return vec3f(mo, 0.0); }
    return ortho;
}

@vertex fn vs(i: VIn) -> VOut {
    var o: VOut;
    o.vColor = i.aColor; o.vUV = i.aUV;
    let center = u.uResolution / 2.0;

    var cm = ((i.aMerc  * 1.333333f) * u.uScale + u.uTranslate + center + vec2f(u.uOffset,0));
    var cn = ((i.aNE2   * 1.573887f) * u.uScale + u.uTranslate + center + vec2f(u.uOffset,0));
    var cmo= ((i.aMoll  * 1.480963f) * u.uScale + u.uTranslate + center + vec2f(u.uOffset,0));
    var clipM  = (cm  / u.uResolution) * 2.0 - 1.0; clipM.y  = -clipM.y;
    var clipN  = (cn  / u.uResolution) * 2.0 - 1.0; clipN.y  = -clipN.y;
    var clipMo = (cmo / u.uResolution) * 2.0 - 1.0; clipMo.y = -clipMo.y;

    let lon = i.aLL.x * PI/180.0; let lat = i.aLL.y * PI/180.0;
    let rLon = u.uRotate.x * PI/180.0; let rLat = u.uRotate.y * PI/180.0;
    let dl = lon - rLon;
    let xr = cos(lat)*sin(dl);
    let yr = cos(rLat)*sin(lat) - sin(rLat)*cos(lat)*cos(dl);
    let zr = sin(rLat)*sin(lat) + cos(rLat)*cos(lat)*cos(dl);
    let boP  = vec2f(160.0*xr, -160.0*yr);
    let pxO  = boP * u.uScale + u.uTranslate + center;
    var clipO = (pxO / u.uResolution) * 2.0 - 1.0; clipO.y = -clipO.y;

    let pF = getPos(u.uFrom, clipM, clipN, clipMo, vec3f(clipO, zr), i.aMerc);
    let pT = getPos(u.uTo,   clipM, clipN, clipMo, vec3f(clipO, zr), i.aMerc);
    let fp = mix(pF, pT, u.uMorph);
    o.vZ = fp.z; o.pos = vec4f(fp.xy, 0.0, 1.0);
    return o;
}

@fragment fn fs(i: VOut) -> @location(0) vec4f {
    if (i.vZ < -0.1 && (u.uFrom > 2.5 || u.uTo > 2.5)) { discard; }
    var col = i.vColor;
    if (u.uShowSatellite > 0.5) { col = textureSample(uTex, uSampler, i.vUV).rgb; }
    return vec4f(col, u.uOpacity);
}
`;

// Vertex buffer layout for polygons (6 separate buffers → 6 locations)
const POLY_VB_LAYOUTS = [
    { arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }, // aMerc
    { arrayStride: 8, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x2' }] }, // aNE2
    { arrayStride: 8, attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }] }, // aMoll
    { arrayStride: 8, attributes: [{ shaderLocation: 3, offset: 0, format: 'float32x2' }] }, // aLL
    { arrayStride: 8, attributes: [{ shaderLocation: 4, offset: 0, format: 'float32x2' }] }, // aUV
    { arrayStride: 12, attributes: [{ shaderLocation: 5, offset: 0, format: 'float32x3' }] }, // aColor
];

let polyPipeline = null;
let polyBGL_Uniforms = null;  // layout group 0 (uniforms, dynamic)
let polyBGL_Texture = null;  // layout group 1 (sampler + texture)
let polyBG_Uniforms = null;  // bind group group 0
let polyBG_Texture = null;  // bind group group 1 (dépend de la texture)
let lastSatTexView = null;

function ensurePolyPipeline() {
    if (polyPipeline) return;
    ensureRingBuffer();
    const mod = makeShader('poly', POLY_WGSL);

    polyBGL_Uniforms = device.createBindGroupLayout({
        label: 'poly-bgl-u',
        entries: [{
            binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 56 }
        }],
    });
    polyBGL_Texture = device.createBindGroupLayout({
        label: 'poly-bgl-t',
        entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        ],
    });

    polyBG_Uniforms = device.createBindGroup({
        label: 'poly-bg-u',
        layout: polyBGL_Uniforms,
        entries: [{ binding: 0, resource: { buffer: uniformRingBuffer, size: 64 } }],
    });

    polyPipeline = device.createRenderPipeline({
        label: 'polygon-pipeline',
        layout: device.createPipelineLayout({ bindGroupLayouts: [polyBGL_Uniforms, polyBGL_Texture] }),
        vertex: { module: mod, entryPoint: 'vs', buffers: POLY_VB_LAYOUTS },
        fragment: { module: mod, entryPoint: 'fs', targets: [{ format: presentationFormat, blend: BLEND_OVER }] },
        primitive: { topology: 'triangle-list' },
    });
}

function ensurePolyTexBindGroup(texFn) {
    const view = texFn._gpuView;
    if (view !== lastSatTexView) {
        lastSatTexView = view;
        polyBG_Texture = device.createBindGroup({
            label: 'poly-bg-t',
            layout: polyBGL_Texture,
            entries: [
                { binding: 0, resource: texFn._gpuSampler },
                { binding: 1, resource: view },
            ],
        });
    }
}

const polyUniformBuf = new Float32Array(16); // 64 bytes / 4

function writePolyUniforms(p) {
    polyUniformBuf[0] = p.uFrom; polyUniformBuf[1] = p.uTo;
    polyUniformBuf[2] = p.uMorph; polyUniformBuf[3] = p.uOpacity;
    polyUniformBuf[4] = p.uTranslate[0]; polyUniformBuf[5] = p.uTranslate[1];
    polyUniformBuf[6] = p.uScale; polyUniformBuf[7] = p.uOffset;
    polyUniformBuf[8] = p.uResolution[0]; polyUniformBuf[9] = p.uResolution[1];
    polyUniformBuf[10] = p.uRotate[0]; polyUniformBuf[11] = p.uRotate[1];
    polyUniformBuf[12] = p.uShowSatellite; polyUniformBuf[13] = 0;
}

/**
 * drawPolygons(pass, propsOrArray) — appelle le pipeline polygones
 */
export function drawPolygons(pass, propsArray) {
    if (!propsArray) return;
    const items = Array.isArray(propsArray) ? propsArray : [propsArray];
    if (items.length === 0) return;
    ensurePolyPipeline();

    pass.setPipeline(polyPipeline);

    for (const p of items) {
        if (!p.posMercator || p.count <= 0) continue;
        ensurePolyTexBindGroup(p.uSatelliteTexture);
        writePolyUniforms(p);
        const dynOffset = allocSlot(polyUniformBuf);
        pass.setBindGroup(0, polyBG_Uniforms, [dynOffset]);
        pass.setBindGroup(1, polyBG_Texture);
        pass.setVertexBuffer(0, p.posMercator._gpuBuffer);
        pass.setVertexBuffer(1, p.posNE2._gpuBuffer);
        pass.setVertexBuffer(2, p.posMollweide._gpuBuffer);
        pass.setVertexBuffer(3, p.posLonLat._gpuBuffer);
        pass.setVertexBuffer(4, p.uv._gpuBuffer);
        pass.setVertexBuffer(5, p.colors._gpuBuffer);
        pass.draw(p.count);
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. DRAW THICK LINES
// ─────────────────────────────────────────────────────────────────────────────
// Vertex buffer: un seul buffer interleaved 26 float32 par vertex
// [Merc.xy, PrevMerc.xy, NextMerc.xy, NE2.xy, PrevNE2.xy, NextNE2.xy,
//  Moll.xy, PrevMoll.xy, NextMoll.xy, LL.xy, PrevLL.xy, NextLL.xy, Side, 0]
const LINE_STRIDE = 26 * 4; // 104 bytes
const LINE_VB_LAYOUT = [{
    arrayStride: LINE_STRIDE,
    attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x2' }, // aMerc
        { shaderLocation: 1, offset: 8, format: 'float32x2' }, // aPrevMerc
        { shaderLocation: 2, offset: 16, format: 'float32x2' }, // aNextMerc
        { shaderLocation: 3, offset: 24, format: 'float32x2' }, // aNE2
        { shaderLocation: 4, offset: 32, format: 'float32x2' }, // aPrevNE2
        { shaderLocation: 5, offset: 40, format: 'float32x2' }, // aNextNE2
        { shaderLocation: 6, offset: 48, format: 'float32x2' }, // aMoll
        { shaderLocation: 7, offset: 56, format: 'float32x2' }, // aPrevMoll
        { shaderLocation: 8, offset: 64, format: 'float32x2' }, // aNextMoll
        { shaderLocation: 9, offset: 72, format: 'float32x2' }, // aLL
        { shaderLocation: 10, offset: 80, format: 'float32x2' }, // aPrevLL
        { shaderLocation: 11, offset: 88, format: 'float32x2' }, // aNextLL
        { shaderLocation: 12, offset: 96, format: 'float32' }, // aSide
    ],
}];

const LINE_WGSL = /* wgsl */`
struct Uniforms {
    uFrom      : f32, uTo   : f32, uMorph : f32, uOpacity  : f32,
    uTranslate : vec2f,
    uScale     : f32,  uOffset: f32,
    uResolution: vec2f,
    uRotate    : vec2f,
    uThickness : f32,  _pad   : f32,
    uColor     : vec3f, _pad2 : f32,
};
@group(0) @binding(0) var<uniform> u : Uniforms;

struct VIn {
    @location(0)  aMerc     : vec2f,
    @location(1)  aPrevMerc : vec2f,
    @location(2)  aNextMerc : vec2f,
    @location(3)  aNE2      : vec2f,
    @location(4)  aPrevNE2  : vec2f,
    @location(5)  aNextNE2  : vec2f,
    @location(6)  aMoll     : vec2f,
    @location(7)  aPrevMoll : vec2f,
    @location(8)  aNextMoll : vec2f,
    @location(9)  aLL       : vec2f,
    @location(10) aPrevLL   : vec2f,
    @location(11) aNextLL   : vec2f,
    @location(12) aSide     : f32,
};
struct VOut {
    @builtin(position) pos : vec4f,
    @location(0) vZ        : f32,
};

const PI = 3.14159265358979323846f;

fn projectGlobe(ll: vec2f, center: vec2f) -> vec3f {
    let lon = ll.x*PI/180.0; let lat = ll.y*PI/180.0;
    let rLon = u.uRotate.x*PI/180.0; let rLat = u.uRotate.y*PI/180.0;
    let dl = lon - rLon;
    let x = cos(lat)*sin(dl);
    let y = cos(rLat)*sin(lat) - sin(rLat)*cos(lat)*cos(dl);
    let z = sin(rLat)*sin(lat) + cos(rLat)*cos(lat)*cos(dl);
    let bo = vec2f(160.0*x, -160.0*y);
    return vec3f(bo*u.uScale + u.uTranslate + center, z);
}

fn getScreenPos(idx: f32, pm: vec2f, pn: vec2f, pmo: vec2f, pll: vec2f, center: vec2f) -> vec3f {
    if (idx < 0.5) { return vec3f((pm *1.333333f)*u.uScale + u.uTranslate + center + vec2f(u.uOffset,0), 0.0); }
    if (idx < 1.5) { return vec3f((pn *1.573887f)*u.uScale + u.uTranslate + center + vec2f(u.uOffset,0), 0.0); }
    if (idx < 2.5) { return vec3f((pmo*1.480963f)*u.uScale + u.uTranslate + center + vec2f(u.uOffset,0), 0.0); }
    return projectGlobe(pll, center);
}

@vertex fn vs(i: VIn) -> VOut {
    var o: VOut;
    let center = u.uResolution / 2.0;
    let pos  = mix(getScreenPos(u.uFrom,i.aMerc,i.aNE2,i.aMoll,i.aLL,center),
                   getScreenPos(u.uTo,  i.aMerc,i.aNE2,i.aMoll,i.aLL,center), u.uMorph);
    let prev = mix(getScreenPos(u.uFrom,i.aPrevMerc,i.aPrevNE2,i.aPrevMoll,i.aPrevLL,center),
                   getScreenPos(u.uTo,  i.aPrevMerc,i.aPrevNE2,i.aPrevMoll,i.aPrevLL,center), u.uMorph);
    let next = mix(getScreenPos(u.uFrom,i.aNextMerc,i.aNextNE2,i.aNextMoll,i.aNextLL,center),
                   getScreenPos(u.uTo,  i.aNextMerc,i.aNextNE2,i.aNextMoll,i.aNextLL,center), u.uMorph);

    let d1 = pos.xy - prev.xy; let d2 = next.xy - pos.xy;
    var dir1 = vec2f(1.0, 0.0); var dir2 = vec2f(1.0, 0.0);
    if (length(d1) > 0.001) { dir1 = normalize(d1); }
    if (length(d2) > 0.001) { dir2 = normalize(d2); }
    if (length(d1) <= 0.001) { dir1 = dir2; }
    if (length(d2) <= 0.001) { dir2 = dir1; }
    let ds = dir1 + dir2;
    var miterDir = dir1;
    if (length(ds) > 0.001) { miterDir = normalize(ds); }
    let normal = vec2f(-miterDir.y, miterDir.x);
    let lineN  = vec2f(-dir1.y, dir1.x);
    let miterDot = dot(normal, lineN);
    var miterLen = u.uThickness / max(miterDot, 0.1);
    miterLen = min(miterLen, u.uThickness * 4.0);
    let offset2 = normal * i.aSide * (miterLen / 2.0);
    let finalPos = pos.xy + offset2;
    var clip = (finalPos / u.uResolution) * 2.0 - 1.0; clip.y = -clip.y;
    o.vZ = pos.z; o.pos = vec4f(clip, 0.0, 1.0);
    return o;
}

@fragment fn fs(i: VOut) -> @location(0) vec4f {
    if (i.vZ < -0.1 && (u.uFrom > 2.5 || u.uTo > 2.5)) { discard; }
    return vec4f(u.uColor, u.uOpacity);
}
`;

let linePipeline = null;
let lineBGL = null;
let lineBG = null;
const lineUniBuf = new Float32Array(16); // 64 bytes

function ensureLinePipeline() {
    if (linePipeline) return;
    ensureRingBuffer();
    const mod = makeShader('line', LINE_WGSL);
    lineBGL = device.createBindGroupLayout({
        label: 'line-bgl',
        entries: [{
            binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 80 }
        }],
    });
    lineBG = device.createBindGroup({
        label: 'line-bg',
        layout: lineBGL,
        entries: [{ binding: 0, resource: { buffer: uniformRingBuffer, size: 80 } }],
    });
    linePipeline = device.createRenderPipeline({
        label: 'line-pipeline',
        layout: device.createPipelineLayout({ bindGroupLayouts: [lineBGL] }),
        vertex: { module: mod, entryPoint: 'vs', buffers: LINE_VB_LAYOUT },
        fragment: { module: mod, entryPoint: 'fs', targets: [{ format: presentationFormat, blend: BLEND_OVER }] },
        primitive: { topology: 'triangle-list' },
    });
}

function writeLineUniforms(p) {
    lineUniBuf[0] = p.uFrom; lineUniBuf[1] = p.uTo;
    lineUniBuf[2] = p.uMorph; lineUniBuf[3] = p.uOpacity;
    lineUniBuf[4] = p.uTranslate[0]; lineUniBuf[5] = p.uTranslate[1];
    lineUniBuf[6] = p.uScale; lineUniBuf[7] = p.uOffset;
    lineUniBuf[8] = p.uResolution[0]; lineUniBuf[9] = p.uResolution[1];
    lineUniBuf[10] = p.uRotate[0]; lineUniBuf[11] = p.uRotate[1];
    lineUniBuf[12] = p.uThickness; lineUniBuf[13] = 0;
    lineUniBuf[14] = p.uColor[0]; lineUniBuf[15] = p.uColor[1];
    // uColor.z et pad dans le slot suivant — il faut 18 floats mais on écrit 16 ici → bug!
    // On utilise un buffer de 20 floats
}

// Correction: buffer de 80 bytes (20 floats) pour couvrir vec3 + pad
const lineUniBuf2 = new Float32Array(20);
function writeLineUniforms2(p) {
    lineUniBuf2[0] = p.uFrom; lineUniBuf2[1] = p.uTo;
    lineUniBuf2[2] = p.uMorph; lineUniBuf2[3] = p.uOpacity;
    lineUniBuf2[4] = p.uTranslate[0]; lineUniBuf2[5] = p.uTranslate[1];
    lineUniBuf2[6] = p.uScale; lineUniBuf2[7] = p.uOffset;
    lineUniBuf2[8] = p.uResolution[0]; lineUniBuf2[9] = p.uResolution[1];
    lineUniBuf2[10] = p.uRotate[0]; lineUniBuf2[11] = p.uRotate[1];
    lineUniBuf2[12] = p.uThickness; lineUniBuf2[13] = 0;
    // Padding to 16-byte alignment (vec3f starts at index 16)
    lineUniBuf2[14] = 0; lineUniBuf2[15] = 0;
    lineUniBuf2[16] = p.uColor[0]; lineUniBuf2[17] = p.uColor[1];
    lineUniBuf2[18] = p.uColor[2]; lineUniBuf2[19] = 0;
}

export function drawThickLines(pass, props) {
    if (!props) return;
    const items = Array.isArray(props) ? props : [props];
    if (items.length === 0) return;
    ensureLinePipeline();
    pass.setPipeline(linePipeline);

    for (const p of items) {
        if (!p.lineVertexBuffer || !p.elements) continue;
        writeLineUniforms2(p);
        const dynOffset = allocSlot(lineUniBuf2);
        pass.setBindGroup(0, lineBG, [dynOffset]);
        pass.setVertexBuffer(0, p.lineVertexBuffer._gpuBuffer);
        pass.setIndexBuffer(p.elements._gpuBuffer, 'uint32');
        pass.drawIndexed(p.elements._indexCount);
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. DRAW GLOBE BACKGROUND
// ─────────────────────────────────────────────────────────────────────────────
const GLOBE_BG_WGSL = /* wgsl */`
struct Uniforms {
    uRadius      : f32, uStrokeWidth : f32,
    uCenter      : vec2f,
    uColor       : vec3f, _p1 : f32,
    uStrokeColor : vec3f, _p2 : f32,
    uResolution  : vec2f,
    uOpacity     : f32,  _p3 : f32,
};
@group(0) @binding(0) var<uniform> u : Uniforms;

var<private> QUAD: array<vec2f, 6> = array<vec2f,6>(
    vec2f(-1,-1), vec2f(1,-1), vec2f(-1,1),
    vec2f(-1, 1), vec2f(1,-1), vec2f(1, 1)
);

struct VOut { @builtin(position) pos: vec4f, @location(0) vPos: vec2f };

@vertex fn vs(@builtin(vertex_index) vi: u32) -> VOut {
    let vPos  = QUAD[vi] * (u.uRadius + u.uStrokeWidth + 2.0); // +2 for AA margin
    let pos   = vPos + u.uCenter;
    var clip  = (pos / u.uResolution) * 2.0 - 1.0; clip.y = -clip.y;
    return VOut(vec4f(clip,0,1), vPos);
}

@fragment fn fs(i: VOut) -> @location(0) vec4f {
    let d = length(i.vPos);
    let edge = u.uRadius;
    
    // Antialiasing simple sur le bord
    let alpha = 1.0 - smoothstep(edge - 1.0, edge + 1.0, d);
    if (alpha <= 0.0) { discard; }
    
    var col = u.uColor;
    // Stroke si d > radius
    if (d > u.uRadius && u.uStrokeWidth > 0.0) {
        col = u.uStrokeColor;
    }
    
    return vec4f(col, u.uOpacity * alpha);
}
`;

let globeBGPipeline = null;
let globeBGBGL = null;
let globeBGBG = null;
const globeBGBuf = new Float32Array(16);

function ensureGlobeBGPipeline() {
    if (globeBGPipeline) return;
    ensureRingBuffer();
    const mod = makeShader('globebg', GLOBE_BG_WGSL);
    globeBGBGL = device.createBindGroupLayout({
        label: 'globebg-bgl',
        entries: [{
            binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 64 }
        }],
    });
    globeBGBG = device.createBindGroup({
        label: 'globebg-bg',
        layout: globeBGBGL,
        entries: [{ binding: 0, resource: { buffer: uniformRingBuffer, size: 64 } }],
    });
    globeBGPipeline = device.createRenderPipeline({
        label: 'globebg-pipeline',
        layout: device.createPipelineLayout({ bindGroupLayouts: [globeBGBGL] }),
        vertex: { module: mod, entryPoint: 'vs' },
        fragment: { module: mod, entryPoint: 'fs', targets: [{ format: presentationFormat, blend: BLEND_OVER }] },
        primitive: { topology: 'triangle-list' },
    });
}

export function drawGlobeBackground(pass, p) {
    ensureGlobeBGPipeline();
    globeBGBuf[0] = p.uRadius; globeBGBuf[1] = p.uStrokeWidth;
    globeBGBuf[2] = p.uCenter[0]; globeBGBuf[3] = p.uCenter[1];
    globeBGBuf[4] = p.uColor[0]; globeBGBuf[5] = p.uColor[1]; globeBGBuf[6] = p.uColor[2]; globeBGBuf[7] = 0;
    globeBGBuf[8] = p.uStrokeColor[0]; globeBGBuf[9] = p.uStrokeColor[1]; globeBGBuf[10] = p.uStrokeColor[2]; globeBGBuf[11] = 0;
    globeBGBuf[12] = p.uResolution[0]; globeBGBuf[13] = p.uResolution[1];
    globeBGBuf[14] = p.uOpacity; globeBGBuf[15] = 0;
    const dynOffset = allocSlot(globeBGBuf);
    pass.setPipeline(globeBGPipeline);
    pass.setBindGroup(0, globeBGBG, [dynOffset]);
    pass.draw(6);
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. DRAW THICK CIRCLE
// ─────────────────────────────────────────────────────────────────────────────
// Vertex buffer interleaved: [pA.xy, pB.xy, dir(f32), pad(f32)] stride=24
const CIRCLE_STRIDE = 6 * 4; // 24 bytes (pA:2, pB:2, dir:1, pad:1)
const CIRCLE_VB_LAYOUT = [{
    arrayStride: CIRCLE_STRIDE,
    attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x2' }, // pA
        { shaderLocation: 1, offset: 8, format: 'float32x2' }, // pB
        { shaderLocation: 2, offset: 16, format: 'float32' }, // dir
        { shaderLocation: 3, offset: 20, format: 'float32' }, // pad
    ],
}];

const CIRCLE_WGSL = /* wgsl */`
struct Uniforms {
    uRadius     : f32, uThickness : f32,
    uCenter     : vec2f,
    uResolution : vec2f,
    uOpacity    : f32, _pad: f32,
    uColor      : vec3f, _pad2: f32,
};
@group(0) @binding(0) var<uniform> u : Uniforms;
struct VIn {
    @location(0) pA  : vec2f,
    @location(1) pB  : vec2f,
    @location(2) aDir: f32,
};
@vertex fn vs(i: VIn) -> @builtin(position) vec4f {
    let pA = u.uCenter + i.pA * u.uRadius;
    let pB = u.uCenter + i.pB * u.uRadius;
    let dir    = normalize(pB - pA);
    let normal = vec2f(-dir.y, dir.x) * i.aDir;
    let fp     = pA + normal * (u.uThickness / 2.0);
    var clip   = (fp / u.uResolution) * 2.0 - 1.0; clip.y = -clip.y;
    return vec4f(clip, 0.0, 1.0);
}
@fragment fn fs() -> @location(0) vec4f {
    return vec4f(u.uColor, u.uOpacity);
}
`;

let circlePipeline = null;
let circleBGL = null;
let circleBG = null;
const circleBuf = new Float32Array(12);

function ensureCirclePipeline() {
    if (circlePipeline) return;
    ensureRingBuffer();
    const mod = makeShader('circle', CIRCLE_WGSL);
    circleBGL = device.createBindGroupLayout({
        label: 'circle-bgl',
        entries: [{
            binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 48 }
        }],
    });
    circleBG = device.createBindGroup({
        label: 'circle-bg',
        layout: circleBGL,
        entries: [{ binding: 0, resource: { buffer: uniformRingBuffer, size: 48 } }],
    });
    circlePipeline = device.createRenderPipeline({
        label: 'circle-pipeline',
        layout: device.createPipelineLayout({ bindGroupLayouts: [circleBGL] }),
        vertex: { module: mod, entryPoint: 'vs', buffers: CIRCLE_VB_LAYOUT },
        fragment: { module: mod, entryPoint: 'fs', targets: [{ format: presentationFormat, blend: BLEND_OVER }] },
        primitive: { topology: 'triangle-list' },
    });
}

export function drawThickCircle(pass, p) {
    if (!p.circleVertexBuffer) return;
    ensureCirclePipeline();
    circleBuf[0] = p.uRadius; circleBuf[1] = p.uThickness;
    circleBuf[2] = p.uCenter[0]; circleBuf[3] = p.uCenter[1];
    circleBuf[4] = p.uResolution[0]; circleBuf[5] = p.uResolution[1];
    circleBuf[6] = p.uOpacity; circleBuf[7] = 0;
    circleBuf[8] = p.uColor[0]; circleBuf[9] = p.uColor[1]; circleBuf[10] = p.uColor[2]; circleBuf[11] = 0;
    const dynOffset = allocSlot(circleBuf);
    pass.setPipeline(circlePipeline);
    pass.setBindGroup(0, circleBG, [dynOffset]);
    pass.setVertexBuffer(0, p.circleVertexBuffer._gpuBuffer);
    pass.draw(p.count);
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. DRAW TEXT (font atlas)
// ─────────────────────────────────────────────────────────────────────────────
const TEXT_WGSL = /* wgsl */`
struct Uniforms {
    uFrom          : f32, uTo     : f32, uMorph  : f32, uOpacity: f32,
    uTranslate     : vec2f,
    uScale         : f32,  uOffset: f32,
    uResolution    : vec2f,
    uRotate        : vec2f,
    uAnchorMerc    : vec2f,
    uAnchorNE2     : vec2f,
    uAnchorMoll    : vec2f,
    uAnchorLL      : vec2f,
    uColor         : vec3f, _p1 : f32,
    uHaloColor     : vec3f, _p2 : f32,
    uHaloThick     : f32, uSizeMerc: f32, uSizeNE2: f32, uSizeMoll: f32,
    uSizeOrtho     : f32, uAtlasW : f32,  uAtlasH : f32, _p3: f32,
};
@group(0) @binding(0) var<uniform> u  : Uniforms;
@group(1) @binding(0) var uAtlasSampler: sampler;
@group(1) @binding(1) var uAtlasTex    : texture_2d<f32>;

struct VIn { @location(0) position: vec2f, @location(1) uv: vec2f };
struct VOut {
    @builtin(position) pos: vec4f,
    @location(0) vUV: vec2f,
    @location(1) vZ : f32,
};

const PI = 3.14159265358979323846f;

fn projectGlobe2(ll: vec2f, center: vec2f) -> vec3f {
    let lon = ll.x*PI/180.0; let lat = ll.y*PI/180.0;
    let rLon = u.uRotate.x*PI/180.0; let rLat = u.uRotate.y*PI/180.0;
    let dl = lon - rLon;
    let x = cos(lat)*sin(dl);
    let y = cos(rLat)*sin(lat) - sin(rLat)*cos(lat)*cos(dl);
    let z = sin(rLat)*sin(lat) + cos(rLat)*cos(lat)*cos(dl);
    return vec3f(vec2f(160.0*x,-160.0*y)*u.uScale + u.uTranslate + center, z);
}

fn getAnchor(idx: f32, center: vec2f) -> vec3f {
    if (idx > 9.0)  { return vec3f(u.uAnchorMerc*u.uScale + u.uTranslate + vec2f(u.uOffset,0), 0.0); }
    if (idx < 0.5)  { return vec3f((u.uAnchorMerc *1.333333f)*u.uScale + u.uTranslate + center + vec2f(u.uOffset,0), 0.0); }
    if (idx < 1.5)  { return vec3f((u.uAnchorNE2  *1.573887f)*u.uScale + u.uTranslate + center + vec2f(u.uOffset,0), 0.0); }
    if (idx < 2.5)  { return vec3f((u.uAnchorMoll *1.480963f)*u.uScale + u.uTranslate + center + vec2f(u.uOffset,0), 0.0); }
    return projectGlobe2(u.uAnchorLL, center);
}
fn getSize(idx: f32) -> f32 {
    if (idx < 0.5) { return u.uSizeMerc; }
    if (idx < 1.5) { return u.uSizeNE2; }
    if (idx < 2.5) { return u.uSizeMoll; }
    return u.uSizeOrtho;
}
fn getMultiplier(idx: f32) -> f32 {
    if (idx < 0.5) { return 1.333333f; }
    if (idx < 1.5) { return 1.573887f; }
    if (idx < 2.5) { return 1.480963f; }
    return 1.0f;
}

@vertex fn vs(i: VIn) -> VOut {
    var o: VOut; o.vUV = i.uv;
    let center = u.uResolution / 2.0;
    let scaleFrom = getMultiplier(u.uFrom); let scaleTo = getMultiplier(u.uTo);
    let mult = mix(scaleFrom, scaleTo, u.uMorph);
    let size = mix(getSize(u.uFrom), getSize(u.uTo), u.uMorph);
    let targetSize = size * mult * u.uScale;
    let pF = getAnchor(u.uFrom, center);
    let pT = getAnchor(u.uTo,   center);
    let anc = mix(pF, pT, u.uMorph);
    let fp  = anc.xy + i.position * targetSize;
    var clip = (fp / u.uResolution) * 2.0 - 1.0; clip.y = -clip.y;
    o.vZ  = anc.z; o.pos = vec4f(clip, 0.0, 1.0);
    return o;
}

@fragment fn fs(i: VOut) -> @location(0) vec4f {
    if (i.vZ < -0.1 && (u.uFrom > 2.5 || u.uTo > 2.5)) { discard; }
    let alpha = textureSample(uAtlasTex, uAtlasSampler, i.vUV).a;
    let d = vec2f(u.uHaloThick / u.uAtlasW, u.uHaloThick / u.uAtlasH);
    var hA = 0.0;
    hA += textureSample(uAtlasTex, uAtlasSampler, i.vUV + vec2f( d.x, 0  )).a;
    hA += textureSample(uAtlasTex, uAtlasSampler, i.vUV + vec2f(-d.x, 0  )).a;
    hA += textureSample(uAtlasTex, uAtlasSampler, i.vUV + vec2f( 0,   d.y)).a;
    hA += textureSample(uAtlasTex, uAtlasSampler, i.vUV + vec2f( 0,  -d.y)).a;
    hA += textureSample(uAtlasTex, uAtlasSampler, i.vUV + vec2f( d.x, d.y)).a * 0.7;
    hA += textureSample(uAtlasTex, uAtlasSampler, i.vUV + vec2f(-d.x, d.y)).a * 0.7;
    hA += textureSample(uAtlasTex, uAtlasSampler, i.vUV + vec2f( d.x,-d.y)).a * 0.7;
    hA += textureSample(uAtlasTex, uAtlasSampler, i.vUV + vec2f(-d.x,-d.y)).a * 0.7;
    hA = clamp(hA, 0.0, 1.0);
    let sA  = smoothstep(0.45, 0.55, alpha);
    let sH  = smoothstep(0.45, 0.55, hA);
    if (sA < 0.01 && sH < 0.01) { discard; }
    let col  = mix(u.uHaloColor, u.uColor, sA);
    return vec4f(col, max(sA, sH) * u.uOpacity);
}
`;

const TEXT_VB_LAYOUTS = [
    { arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }, // position
    { arrayStride: 8, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x2' }] }, // uv
];

let textPipeline = null;
let textBGL_Uniforms = null;
let textBGL_Texture = null;
let textBG_Uniforms = null;
let textBG_Texture = null;
let lastAtlasView = null;
const textUniBuf = new Float32Array(32); // 128 bytes

function ensureTextPipeline() {
    if (textPipeline) return;
    ensureRingBuffer();
    const mod = makeShader('text', TEXT_WGSL);
    textBGL_Uniforms = device.createBindGroupLayout({
        label: 'text-bgl-u',
        entries: [{
            binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 144 }
        }],
    });
    textBGL_Texture = device.createBindGroupLayout({
        label: 'text-bgl-t',
        entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        ],
    });
    textBG_Uniforms = device.createBindGroup({
        label: 'text-bg-u',
        layout: textBGL_Uniforms,
        entries: [{ binding: 0, resource: { buffer: uniformRingBuffer, size: 144 } }],
    });
    textPipeline = device.createRenderPipeline({
        label: 'text-pipeline',
        layout: device.createPipelineLayout({ bindGroupLayouts: [textBGL_Uniforms, textBGL_Texture] }),
        vertex: { module: mod, entryPoint: 'vs', buffers: TEXT_VB_LAYOUTS },
        fragment: { module: mod, entryPoint: 'fs', targets: [{ format: presentationFormat, blend: BLEND_OVER }] },
        primitive: { topology: 'triangle-list' },
    });
}

function ensureAtlasBindGroup(fontAtlasFn) {
    const view = fontAtlasFn._gpuView;
    if (view !== lastAtlasView) {
        lastAtlasView = view;
        textBG_Texture = device.createBindGroup({
            label: 'text-bg-t',
            layout: textBGL_Texture,
            entries: [
                { binding: 0, resource: fontAtlasFn._gpuSampler },
                { binding: 1, resource: view },
            ],
        });
    }
}

export function drawText(pass, propsArray) {
    if (!propsArray) return;
    const items = Array.isArray(propsArray) ? propsArray : [propsArray];
    if (items.length === 0) return;
    ensureTextPipeline();
    pass.setPipeline(textPipeline);

    for (const p of items) {
        if (!p.uPositions || p.count <= 0) continue;
        ensureAtlasBindGroup(p.uFontAtlas);

        let i = 0;
        textUniBuf[i++] = p.uFrom; textUniBuf[i++] = p.uTo;
        textUniBuf[i++] = p.uMorph; textUniBuf[i++] = p.uOpacity;
        textUniBuf[i++] = p.uTranslate[0]; textUniBuf[i++] = p.uTranslate[1];
        textUniBuf[i++] = p.uScale; textUniBuf[i++] = p.uOffset;
        textUniBuf[i++] = p.uResolution[0]; textUniBuf[i++] = p.uResolution[1];
        textUniBuf[i++] = p.uRotate[0]; textUniBuf[i++] = p.uRotate[1];
        textUniBuf[i++] = p.aMercator[0]; textUniBuf[i++] = p.aMercator[1];
        textUniBuf[i++] = p.aNE2[0]; textUniBuf[i++] = p.aNE2[1];
        textUniBuf[i++] = p.aMollweide[0]; textUniBuf[i++] = p.aMollweide[1];
        textUniBuf[i++] = p.aLonLat[0]; textUniBuf[i++] = p.aLonLat[1];
        textUniBuf[i++] = p.uColor[0]; textUniBuf[i++] = p.uColor[1];
        textUniBuf[i++] = p.uColor[2]; textUniBuf[i++] = 0;
        textUniBuf[i++] = p.uHaloColor[0]; textUniBuf[i++] = p.uHaloColor[1];
        textUniBuf[i++] = p.uHaloColor[2]; textUniBuf[i++] = 0;
        textUniBuf[i++] = p.uHaloThick; textUniBuf[i++] = p.uSizeMerc;
        textUniBuf[i++] = p.uSizeNE2; textUniBuf[i++] = p.uSizeMoll;
        // idx 32 →  uSizeOrtho, uAtlasW, uAtlasH, pad  (slots 0-3 du prochain vec4)
        // On a déjà 32 floats = 128 bytes. Besoin de 4 de plus → 36 floats
        // → resize le buffer à 36 floats
        // Correction ci-dessous:

        const dynOffset = allocSlot(textUniBuf);
        // Les 4 derniers floats (uSizeOrtho, uAtlasW, uAtlasH, pad) sont dans le même slot (256 bytes)
        // mais writeBuffer n'écrit que 32*4=128 bytes. Il faut un buffer de 36 floats.
        // Voir textUniBuf36 ci-dessous.

        pass.setBindGroup(0, textBG_Uniforms, [dynOffset]);
        pass.setBindGroup(1, textBG_Texture);
        pass.setVertexBuffer(0, p.uPositions._gpuBuffer);
        pass.setVertexBuffer(1, p.uUvs._gpuBuffer);
        pass.draw(p.count);
    }
}

// Correction: buffer de 36 floats (144 bytes) pour drawText
const textUniBuf36 = new Float32Array(36);
export function drawTextFull(pass, propsArray) {
    if (!propsArray) return;
    const items = Array.isArray(propsArray) ? propsArray : [propsArray];
    if (items.length === 0) return;
    ensureTextPipeline();
    pass.setPipeline(textPipeline);

    for (const p of items) {
        if (!p.uPositions || p.count <= 0) continue;
        ensureAtlasBindGroup(p.uFontAtlas);

        let i = 0;
        textUniBuf36[i++] = p.uFrom; textUniBuf36[i++] = p.uTo;
        textUniBuf36[i++] = p.uMorph; textUniBuf36[i++] = p.uOpacity;
        textUniBuf36[i++] = p.uTranslate[0]; textUniBuf36[i++] = p.uTranslate[1];
        textUniBuf36[i++] = p.uScale; textUniBuf36[i++] = p.uOffset;
        textUniBuf36[i++] = p.uResolution[0]; textUniBuf36[i++] = p.uResolution[1];
        textUniBuf36[i++] = p.uRotate[0]; textUniBuf36[i++] = p.uRotate[1];
        textUniBuf36[i++] = p.aMercator[0]; textUniBuf36[i++] = p.aMercator[1];
        textUniBuf36[i++] = p.aNE2[0]; textUniBuf36[i++] = p.aNE2[1];
        textUniBuf36[i++] = p.aMollweide[0]; textUniBuf36[i++] = p.aMollweide[1];
        textUniBuf36[i++] = p.aLonLat[0]; textUniBuf36[i++] = p.aLonLat[1];
        // Offset 80 / Index 20 : uColor (vec3f, align 16) - no padding needed after vec2 (80 is multiple of 16)
        textUniBuf36[i++] = p.uColor[0]; textUniBuf36[i++] = p.uColor[1];
        textUniBuf36[i++] = p.uColor[2]; textUniBuf36[i++] = 0;
        // Offset 96 / Index 24 : uHaloColor (vec3f, align 16)
        textUniBuf36[i++] = p.uHaloColor[0]; textUniBuf36[i++] = p.uHaloColor[1];
        textUniBuf36[i++] = p.uHaloColor[2]; textUniBuf36[i++] = 0;
        // Offset 112 / Index 28
        textUniBuf36[i++] = p.uHaloThick; textUniBuf36[i++] = p.uSizeMerc;
        textUniBuf36[i++] = p.uSizeNE2; textUniBuf36[i++] = p.uSizeMoll;
        // Offset 128 / Index 32
        textUniBuf36[i++] = p.uSizeOrtho; textUniBuf36[i++] = p.uAtlasSize[0];
        textUniBuf36[i++] = p.uAtlasSize[1]; textUniBuf36[i++] = 0;

        const dynOffset = allocSlot(textUniBuf36);
        pass.setBindGroup(0, textBG_Uniforms, [dynOffset]);
        pass.setBindGroup(1, textBG_Texture);
        pass.setVertexBuffer(0, p.uPositions._gpuBuffer);
        pass.setVertexBuffer(1, p.uUvs._gpuBuffer);
        pass.draw(p.count);
    }
}
