/* ================================================================
   内蒙古森林草原火灾气象预警 · 前端逻辑（原生 JS + Leaflet）

   阅读顺序建议：
     1. state —— 全局状态（当前图层 / 时间 / 缓存）
     2. boot() —— 启动：取 /api/meta → 初始化地图、图层栏、时间轴 → 首屏数据
     3. 色谱与网格渲染 —— 网格数值 → canvas 伪彩色图 → 叠到地图上
     4. 站点 —— /api/stations → 地图圆点 + 弹窗 + 侧栏列表
     5. 警报 —— /api/alerts → 侧栏卡片 + POST 确认
     6. 时间轴 —— 拖动 / 播放，逐时次刷新
   ================================================================ */

const state = {
    meta: null,
    map: null,
    layerId: 'fire',
    t: 0,
    playing: false,
    timer: null,

    fieldOverlay: null,         // 土地覆被原图 overlay（其他格点图层用 canvas 渲染）
    fieldLayerObj: null,        // 色斑 canvas 的 Leaflet 图层
    fieldCanvas: null,
    fieldImg: null,             // ImageData 缓存（帧间插值逐帧复用，避免 GC）
    fieldGrid: null,            // 当前图层最新的网格（含 values）
    fieldLayerOfGrid: null,     // fieldGrid 属于哪个图层
    fieldTween: null,           // 时次切换的平滑过渡 { from, to, start, dur }
    fieldSeq: 0,
    gridCache: new Map(),       // "layer:t" -> 网格 JSON

    animOn: true,               // 动效总开关（风场流线 / 火势蔓延 / 降水粒子 / 时次插值）
    animRaf: 0,                 // requestAnimationFrame 句柄
    animLast: 0,
    fxLayerObj: null,           // 粒子特效 canvas 的 Leaflet 图层
    fxCanvas: null,
    fxCtx: null,
    contourLayerObj: null,      // 等值线流动动画 canvas 的 Leaflet 图层
    contourCanvas: null,
    contourCtx: null,
    contourOn: false,
    fxW: 0,
    fxH: 0,
    fxMode: '',                 // 当前特效类型：wind / fire / rain
    fxPalette: null,            // 风速配色 + 分批绘制缓冲（缓存）
    windGrid: null,             // 当前时次风矢量网格（u/v），风场粒子与火势蔓延共用
    windGridKey: '',
    windParticles: [],
    embers: [],
    emberAcc: 0,
    rainDrops: [],
    dustParticles: [],          // 沙尘粒子（wind 图层）
    dustAcc: 0,
    dustHum: null,              // 湿度网格（沙尘起沙判据）
    dustLand: null,             // 土地覆被网格（沙尘 / 火势蔓延共用的荒漠判据）
    dustKey: '',
    overlayCellCache: null,     // 网格格点 → overlay 画布像素坐标缓存
    lightning: null,            // 雨区闪电 { x, y, start, dur, seed }
    lightningNextAt: 0,
    fireSim: null,              // 火势蔓延元胞自动机状态
    windTipFetching: false,

    stationSeq: 0,
    stationCache: new Map(),    // t -> 站点 JSON

    stations: [],
    markers: new Map(),         // stationId -> L.circleMarker
    alerts: [],
    alertFilter: 'all',         // 预警等级筛选：all / 极高 / 较高 / 关注

    clipRings: null,            // 内蒙古边界的所有环（[lng, lat] 数组），用于把色斑裁剪到行政区内
    riversOn: false,            // 河网开关（矢量叠加层）
    hotspots: [],               // 历史常起火点
    hotspotMarkers: new Map(),  // hotspotId -> L.Marker
    fires: [],                  // 卫星火点（含蒙古国境外火）
    fireMarkers: new Map(),     // fireId -> L.circleMarker

    layerDefs: new Map(),       // id -> 图层定义（来自 /api/meta）
    colorStops: new Map(),      // id -> [[t, [r,g,b]], ...]

    token: localStorage.getItem('fire_token') || '',   // 登录凭证（localStorage 记忆）
    user: null,                 // { id, username, role }
    historyCache: new Map(),    // stationId -> 24 时次序列（画折线图）

    liveTick: 0,                // 实时模拟心跳：后端每 10 秒 +1
    toastTimer: null,
};

const $ = (sel) => document.querySelector(sel);

// 后端返回中文等级，这里映射成 CSS class 和标记颜色
const LEVEL_CLASS = { '极高': 'extreme', '高': 'high', '较高': 'watch', '较低': 'low', '低': 'normal' };
const RISK_COLOR  = { '极高': '#ef4444', '高': '#fb923c', '较高': '#facc15', '较低': '#38bdf8', '低': '#22c55e' };
const SIGNAL_CLASS = { '红色': 'red', '橙色': 'orange', '黄色': 'yellow', '蓝色': 'blue' };
// 预警状态流转：当前状态 → [按钮文字, 下一个状态]
const NEXT_STATUS = { '待会商': ['会商签发', '已签发'], '已签发': ['发布预警', '已发布'], '已发布': ['确认触达', '已确认'] };

const LAYER_ICON = {
    temp: 'icon/ico-temperature-white.png',
    humidity: 'icon/ico-humidity-white.png',
    wind: 'icon/ico-wind-white.png',
    rain: 'icon/ico-rain-white.png',
    veg: 'icon/leaf.svg',
    fire: 'icon/fire.svg',
    landcover: 'icon/terrain.svg',
};

const esc = (s) => String(s)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

/* ================= 网络请求封装（自动带登录凭证） ================= */

function authHeaders(extra = {}) {
    const h = { ...extra };
    if (state.token) h.Authorization = 'Bearer ' + state.token;
    return h;
}

// 统一的 fetch 封装：返回 JSON；401/403 时自动弹登录框（除非 silent: true）
async function api(path, options = {}, silent = false) {
    const opt = { ...options, headers: authHeaders(options.headers || {}) };
    const res = await fetch(path, opt);
    let data = null;
    try { data = await res.json(); } catch (_) { /* 非 JSON 响应 */ }

    if (res.status === 401 || res.status === 403) {
        if (!silent && path !== '/api/login') {
            showLogin((data && data.error) || '该操作需要管理员登录');
        }
        throw new Error((data && data.error) || ('HTTP ' + res.status));
    }
    if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
    return data;
}

function showToast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

/* ================= 启动 ================= */

async function boot() {
    const res = await fetch('/api/meta');
    if (!res.ok) throw new Error('GET /api/meta -> ' + res.status);
    const meta = await res.json();
    state.meta = meta;

    initLayerDefs(meta);
    await initMap(meta);
    initLayerBar(meta);
    initTimeline(meta);
    initTabs();
    initAlertFilter();
    initAuth();
    initStationForm();
    initSearch();
    initExport();
    initWindTip();
    initFireSimUI();
    initLive();

    updateLegend();
    applyTimeLabel(0);

    // 副标题显示当前气象数据来源：真实数据（ERA5/预报）或合成模拟数据
    const src = meta.dataSource || '模拟数据';
    const sub = document.getElementById('subtitle');
    if (sub) sub.textContent = 'Fire Weather Early Warning Platform · ' + src;

    await restoreSession();

    await Promise.all([loadField(), loadStations(), loadAlerts(), loadHotspots(), loadFirePoints()]);
}

/* ================= 图层定义 / 色带 ================= */

function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function initLayerDefs(meta) {
    meta.layers.forEach(layer => {
        state.layerDefs.set(layer.id, layer);
        state.colorStops.set(layer.id, layer.stops.map(s => [s.t, hexToRgb(s.color)]));
    });
}

// 在色带上按 t（0~1）取颜色，分段线性插值
function colorAt(stops, t) {
    if (t <= stops[0][0]) return stops[0][1];
    const last = stops[stops.length - 1];
    if (t >= last[0]) return last[1];

    for (let i = 1; i < stops.length; i++) {
        if (t <= stops[i][0]) {
            const [t0, c0] = stops[i - 1];
            const [t1, c1] = stops[i];
            const k = (t - t0) / (t1 - t0);
            return [
                Math.round(c0[0] + (c1[0] - c0[0]) * k),
                Math.round(c0[1] + (c1[1] - c0[1]) * k),
                Math.round(c0[2] + (c1[2] - c0[2]) * k),
            ];
        }
    }
    return last[1];
}

/* ================= 地图 ================= */

// 从 GeoJSON 里收集所有多边形环（支持 Polygon / MultiPolygon），坐标顺序 [lng, lat]
function extractRings(geo) {
    const rings = [];
    const pushPolygon = (poly) => {
        (poly || []).forEach(ring => {
            if (ring && ring.length > 2) rings.push(ring);
        });
    };
    (geo.features || []).forEach(f => {
        const g = f.geometry;
        if (!g) return;
        if (g.type === 'Polygon') pushPolygon(g.coordinates);
        else if (g.type === 'MultiPolygon') (g.coordinates || []).forEach(pushPolygon);
    });
    return rings;
}

// 所有环的最小外接矩形 → [[minLat, minLng], [maxLat, maxLng]]
function ringsBounds(rings) {
    let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
    rings.forEach(ring => ring.forEach(([lng, lat]) => {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
    }));
    return [[minLat, minLng], [maxLat, maxLng]];
}

async function initMap(meta) {
    const [south, west, north, east] = meta.bbox;

    const map = L.map('map', {
        zoomControl: false,
        minZoom: 4.5,
        maxZoom: 10,
        zoomSnap: 0.25,
    }).setView([44.0, 112.5], 5);
    state.map = map;

    L.control.zoom({ position: 'bottomright' }).addTo(map);

    // 卫星底图（Esri World Imagery，无任何文字标注）
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 16,
        className: 'basemap-sat',
        attribution: 'Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics'
    }).addTo(map);

    // 图层夹层（从下到上）：底图 tilePane(200) → 数据色斑 fieldPane(350) → 内蒙古边界 borderPane(370) → 地名 labelPane(380) → 站点 overlayPane(400)
    map.createPane('fieldPane');
    map.getPane('fieldPane').style.zIndex = 350;
    map.getPane('fieldPane').style.pointerEvents = 'none';

    // 等值线动效层（温度/湿度/植被/火险的流动虚线）：压在色斑之上
    map.createPane('contourPane');
    map.getPane('contourPane').style.zIndex = 352;
    map.getPane('contourPane').style.pointerEvents = 'none';

    // 粒子动效层（风场流线 / 火势蔓延 / 降水粒子）：等值线之上、河网之下
    map.createPane('fxPane');
    map.getPane('fxPane').style.zIndex = 355;
    map.getPane('fxPane').style.pointerEvents = 'none';

    // 内蒙古以外区域压暗（在底图之上、色斑之下）
    map.createPane('maskPane');
    map.getPane('maskPane').style.zIndex = 300;
    map.getPane('maskPane').style.pointerEvents = 'none';

    map.createPane('borderPane');
    map.getPane('borderPane').style.zIndex = 370;
    map.getPane('borderPane').style.pointerEvents = 'none';

    map.createPane('labelPane');
    map.getPane('labelPane').style.zIndex = 380;
    map.getPane('labelPane').style.pointerEvents = 'none';

    // 河网（矢量）：压在色斑之上、省界之下
    map.createPane('riverPane');
    map.getPane('riverPane').style.zIndex = 360;

    // 内蒙古自治区边界（本地 GeoJSON，不依赖网络）：画边界 + 保存环坐标给色斑裁剪用
    try {
        const geo = await fetch('data/neimenggu.json').then(r => r.json());
        state.clipRings = extractRings(geo);
        L.geoJSON(geo, {
            pane: 'borderPane',
            interactive: false,
            style: {
                color: '#7dd3fc',
                weight: 1.8,
                opacity: 0.9,
                fill: false
            }
        }).addTo(map);

        // 边界流光：在实线边界上再叠一层短亮段，CSS 动画让它绕边界跑
        L.geoJSON(geo, {
            pane: 'borderPane',
            interactive: false,
            style: {
                color: '#c8f2ff',
                weight: 2.6,
                opacity: 0.85,
                fill: false,
                className: 'border-flow',
            }
        }).addTo(map);

        // 视野对准内蒙古自治区（不再显示其他省份）；并限制不要拖太远
        if (state.clipRings.length) {
            const b = ringsBounds(state.clipRings);
            // 自治区以外压暗：外圈直接用整个世界范围（-85° ~ 85° 纬，-180° ~ 180° 经），
            // 这样无论怎么缩放 / 拖动，蒙版都不会在视野里露出边界；内蒙古的环当作"洞"（evenodd）
            const outer = [
                [-85, -180], [-85, 180], [85, 180], [85, -180],
            ];
            const holes = state.clipRings.map(r => r.map(p => [p[1], p[0]]));
            L.polygon([outer, ...holes], {
                pane: 'maskPane',
                interactive: false,
                stroke: false,
                fillColor: '#04070e',
                fillOpacity: 0.62,
            }).addTo(map);

            map.fitBounds(b, { padding: [12, 12] });
            // 拖动范围放宽到 ±5°（邻国/邻省也能看看），viscosity=1 表示到边界直接停住、不弹回来
            const panPad = 5;
            map.setMaxBounds([[b[0][0] - panPad, b[0][1] - panPad], [b[1][0] + panPad, b[1][1] + panPad]]);
            map.options.maxBoundsViscosity = 1.0;
        }
    } catch (err) {
        console.warn('boundary load failed:', err);
    }

    await initCityLabels(map);

    initAnimLayers();

    // 点击地图空白处 → 找最近站点（⑤）
    map.on('click', onMapClick);
}

// 点击地图 → 请求 /api/nearest → 打开最近站点的弹窗 + 提示距离
async function onMapClick(e) {
    const target = e.originalEvent && e.originalEvent.target;
    // 点在站点圆点（SVG path）上时，交给圆点自己的点击，不算“地图空白处”
    if (target && target.closest && target.closest('.leaflet-interactive')) return;

    try {
        const data = await api(`/api/nearest?lat=${e.latlng.lat.toFixed(4)}&lng=${e.latlng.lng.toFixed(4)}`, {}, true);
        const s = data.station;
        const marker = state.markers.get(s.id);
        if (marker) marker.openPopup();
        showToast(`点击处最近站点：${s.name}（${s.league}），距离 ${s.distanceKm} km`);
    } catch (err) {
        console.warn('nearest failed:', err.message);
    }
}

/* ================= 中文地名标注 ================= */

// 「内蒙古自治区」→「内蒙古」，「呼和浩特市」→「呼和浩特」，「兴安盟」保持
function shortPlaceName(name) {
    return name.replace(/(壮族自治区|回族自治区|维吾尔自治区|自治区|特别行政区|省|市)$/, '');
}

function addMapLabel(map, latlng, text, cls) {
    return L.tooltip({
        permanent: true,
        direction: 'center',
        className: 'map-label ' + cls,
        pane: 'labelPane',
        interactive: false,
    }).setLatLng(latlng).setContent(text).addTo(map);
}

// 只保留内蒙古：盟市名用 neimenggu_cities.json（12 个盟市），拉远时显示「内蒙古自治区」区域名
async function initCityLabels(map) {
    const cityLabels = [];

    const pickPoint = (props) => {
        if (Array.isArray(props.centroid) && props.centroid.length === 2) return props.centroid;
        if (Array.isArray(props.center) && props.center.length === 2) return props.center;
        return null;
    };

    // 区域名（拉远时显示，代替其他省份名）
    const regionLabel = addMapLabel(map, [44.4, 113.2], '内蒙古自治区', 'province');

    try {
        const geo = await fetch('data/neimenggu_cities.json').then(r => r.json());
        geo.features.forEach(f => {
            const p = f.properties || {};
            const pt = pickPoint(p);
            if (!p.name || !pt) return;
            cityLabels.push(addMapLabel(map, [pt[1], pt[0]], shortPlaceName(p.name), 'city'));
        });
    } catch (err) {
        console.warn('city labels load failed:', err);
    }

    const refresh = () => {
        const showCity = map.getZoom() >= 5.75;
        const rEl = regionLabel.getElement();
        if (rEl) rEl.style.display = showCity ? 'none' : '';
        cityLabels.forEach(t => {
            const el = t.getElement();
            if (el) el.style.display = showCity ? '' : 'none';
        });
    };

    map.on('zoomend', refresh);
    refresh();
}

function fieldBounds() {
    const [south, west, north, east] = state.meta.bbox;
    return [[south, west], [north, east]];
}

/* ================= 网格 → 伪彩色图片 ================= */

const FIELD_SCALE = 4;   // 每个网格放大成 4×4 像素，再做双线性插值

function sampleGrid(values, rows, cols, fr, fc) {
    const r0 = Math.max(0, Math.min(rows - 1, Math.floor(fr)));
    const c0 = Math.max(0, Math.min(cols - 1, Math.floor(fc)));
    const r1 = Math.min(rows - 1, r0 + 1);
    const c1 = Math.min(cols - 1, c0 + 1);
    const dr = fr - r0;
    const dc = fc - c0;

    const v00 = values[r0 * cols + c0];
    const v01 = values[r0 * cols + c1];
    const v10 = values[r1 * cols + c0];
    const v11 = values[r1 * cols + c1];

    const top = v00 + (v01 - v00) * dc;
    const bot = v10 + (v11 - v10) * dc;
    return top + (bot - top) * dr;
}

// —— Web 墨卡托（Leaflet 底图和 GeoJSON 都用墨卡托投影，纬度方向不是线性的）——
// 画布像素行 → 纬度 必须按墨卡托换算，否则色斑、裁剪边界会和底图/省界错位
const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
const latFromMercY = (y) => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI;

// 画布（w×h）里第 y 行对应的纬度：从北到南按墨卡托线性插值
function latAtPixelRow(y, h, south, north) {
    const yTop = mercY(north), yBot = mercY(south);
    return latFromMercY(yTop + (yBot - yTop) * ((y + 0.5) / h));
}

// 纬度 → 画布像素行（与 latAtPixelRow 互逆）
function pixelRowForLat(lat, h, south, north) {
    const yTop = mercY(north), yBot = mercY(south);
    return (yTop - mercY(lat)) / (yTop - yBot) * h;
}

// —— 色斑 canvas 图层：定位方式和 Leaflet 的 ImageOverlay 完全一致（跟着缩放动画走），
//    但像素内容可以逐帧重画，用来做"时次之间平滑插值"的动效 ——
const BboxCanvasLayer = L.Layer.extend({
    initialize(bounds, pane, w, h) {
        this._bounds = L.latLngBounds(bounds);
        this.options = { pane };
        this._canvas = document.createElement('canvas');
        this._canvas.width = w;
        this._canvas.height = h;
        this._canvas.className = 'leaflet-zoom-animated bbox-canvas';
    },
    getCanvas() { return this._canvas; },
    onAdd(map) {
        this._map = map;
        this.getPane().appendChild(this._canvas);
        this._reset();
    },
    onRemove() {
        L.DomUtil.remove(this._canvas);
        this._map = null;
    },
    getEvents() {
        return { zoom: this._reset, viewreset: this._reset, zoomanim: this._animateZoom };
    },
    _animateZoom(e) {
        const scale = this._map.getZoomScale(e.zoom);
        const offset = this._map._latLngBoundsToNewLayerBounds(this._bounds, e.zoom, e.center).min;
        L.DomUtil.setTransform(this._canvas, offset, scale);
    },
    _reset() {
        const nw = this._map.latLngToLayerPoint(this._bounds.getNorthWest());
        const se = this._map.latLngToLayerPoint(this._bounds.getSouthEast());
        const size = se.subtract(nw);
        L.DomUtil.setPosition(this._canvas, nw);
        this._canvas.style.width = size.x + 'px';
        this._canvas.style.height = size.y + 'px';
    },
});

// bbox 在墨卡托下按给定横向像素数算高度（和底图/边界裁剪保持同一比例）
function bboxCanvasSize(width) {
    const [south, west, north, east] = state.meta.bbox;
    const yTop = mercY(north), yBot = mercY(south);
    const h = Math.round(width * (yTop - yBot) / ((east - west) * Math.PI / 180));
    return { w: width, h };
}

// 把网格画到色斑 canvas 上；gridA + alpha 用于两帧之间的插值过渡，并裁剪到内蒙古行政区内
function renderFieldCanvas(gridA, gridB, alpha, layerDef, stops) {
    const canvas = state.fieldCanvas;
    if (!canvas || !gridB || !layerDef || !stops) return;
    const { rows, cols } = gridB;
    const categorical = !!layerDef.categorical;
    // 土地覆被网格本身是 4 倍精细网格（132×236），再放大 2 倍就够平滑；其他图层照旧 4 倍
    const scale = categorical ? 2 : FIELD_SCALE;
    const w = cols * scale;
    const h = rows * scale;
    if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    if (!state.fieldImg || state.fieldImg.width !== w || state.fieldImg.height !== h) {
        state.fieldImg = ctx.createImageData(w, h);
    }
    const img = state.fieldImg;
    const data = img.data;
    const valuesA = gridA ? gridA.values : null;
    const valuesB = gridB.values;

    const [south, west, north, east] = state.meta.bbox;
    const min = layerDef.min;
    const max = layerDef.max;
    const baseAlpha = Math.round(layerDef.opacity * 255);
    const catColors = categorical
        ? (layerDef.categories || []).map(c => hexToRgb(c.color))
        : null;

    for (let y = 0; y < h; y++) {
        // 图片顶边 = 北边 → 先按墨卡托算出这一行的真实纬度，再换成网格行坐标
        const lat = latAtPixelRow(y, h, south, north);
        const fr = Math.max(0, Math.min(rows - 1, (lat - south) / (north - south) * rows - 0.5));

        for (let x = 0; x < w; x++) {
            const fc = Math.max(0, Math.min(cols - 1, (x + 0.5) / scale - 0.5));
            let r, g, b, a = baseAlpha;

            if (categorical) {
                // 分类图层（土地覆被）：取最近格点的类别 + 类别颜色，不做插值
                const rr = Math.max(0, Math.min(rows - 1, Math.round(fr)));
                const cc = Math.max(0, Math.min(cols - 1, Math.round(fc)));
                const code = Math.round(valuesB[rr * cols + cc]);
                const idx = Math.max(0, Math.min(catColors.length - 1, code));
                [r, g, b] = catColors[idx] || [128, 128, 128];
            } else {
                let v = sampleGrid(valuesB, rows, cols, fr, fc);
                if (valuesA) {
                    const va = sampleGrid(valuesA, rows, cols, fr, fc);
                    v = va + (v - va) * alpha;
                }
                const t = Math.max(0, Math.min(1, (v - min) / (max - min)));
                [r, g, b] = colorAt(stops, t);
                if (layerDef.id === 'rain') {
                    // 降水：无雨完全透明，只要有雨就明显显色，雨越大越浓（ERA5 4 月雨量很小也能看清落区）
                    a = v > 0.01 ? Math.round(baseAlpha * Math.min(1, 0.30 + Math.sqrt(t) * 1.6)) : 0;
                }
            }

            const o = (y * w + x) * 4;
            data[o] = r;
            data[o + 1] = g;
            data[o + 2] = b;
            data[o + 3] = a;
        }
    }

    ctx.putImageData(img, 0, 0);
    clipToInnerMongolia(ctx, w, h);
}

// 把已经画好的色斑裁剪到内蒙古边界内（边界外的像素变透明）
function clipToInnerMongolia(ctx, w, h) {
    if (!state.clipRings || !state.clipRings.length) return;
    const [south, west, north, east] = state.meta.bbox;

    ctx.globalCompositeOperation = 'destination-in';
    ctx.beginPath();
    state.clipRings.forEach(ring => {
        ring.forEach((point, i) => {
            const lng = point[0], lat = point[1];
            const px = (lng - west) / (east - west) * w;
            const py = pixelRowForLat(lat, h, south, north);   // 墨卡托换算，和底图/省界对齐
            if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        });
        ctx.closePath();
    });
    ctx.fillStyle = '#000';
    ctx.fill('evenodd');
    ctx.globalCompositeOperation = 'source-over';
}

// —— 土地覆被图层直接用 MODIS 原图（NASA GIBS 渲染的 500 m 分类影像，public/data/modis_landcover_raw.png）——
// 不走 /api/layers 的网格数据；后端那张 198×354 的分类网格仍用于火险计算与站点地表类型。
// 原图是等经纬度（lat 线性）的，Leaflet 底图是墨卡托（lat 非线性），所以逐行重采样 + 裁剪到内蒙古
const RAW_LAYER_ID = 'landcover';
let rawLayerUrl = null;      // 画布渲染结果缓存（只算一次）

async function rawLandcoverDataUrl() {
    if (rawLayerUrl) return rawLayerUrl;

    const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error('modis_landcover_raw.png 加载失败'));
        im.src = 'data/modis_landcover_raw.png';
    });

    const [south, west, north, east] = state.meta.bbox;
    const W = 1416;
    const yTop = mercY(north), yBot = mercY(south);
    const H = Math.round(W * (yTop - yBot) / ((east - west) * Math.PI / 180));

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    const def = state.layerDefs.get(RAW_LAYER_ID);
    ctx.globalAlpha = def ? def.opacity : 0.85;

    // 逐行：输出行 → 墨卡托纬度 → 原图行号（原图行号是纬度线性的）
    for (let y = 0; y < H; y++) {
        const lat = latAtPixelRow(y, H, south, north);
        const sy = Math.max(0, Math.min(img.height - 1,
            Math.round((north - lat) / (north - south) * img.height)));
        ctx.drawImage(img, 0, sy, img.width, 1, 0, y, W, 1);
    }
    ctx.globalAlpha = 1;

    clipToInnerMongolia(ctx, W, H);
    rawLayerUrl = canvas.toDataURL('image/png');
    return rawLayerUrl;
}

/* ================= 动效引擎（风场流线 / 火势蔓延 / 降水粒子 / 时次平滑过渡） ================= */

const FX_WIDTH = 1000;        // 粒子特效 canvas 的横向分辨率（墨卡托等比，随地图缩放）
const WIND_COUNT = 1500;      // 风场流线粒子数
const EMBER_MAX = 110;        // 火星数上限（火势蔓延幅度别太大）
const RAIN_COUNT = 500;       // 雨滴数（特效已调小，避免遮挡色斑）
const PAL_N = 32;             // 风速配色分级数
const TAU = Math.PI * 2;

// 等值线流动动画：按图层的数值步长画等值线（不在表里的图层不画）
const CONTOUR_STEP = { temp: 4, humidity: 10, veg: 15, fire: 15 };
const CONTOUR_STYLE = {
    temp:     { glow: 'rgba(255, 255, 255, 0.08)', line: 'rgba(245, 250, 255, 0.44)' },
    humidity: { glow: 'rgba(125, 211, 252, 0.08)', line: 'rgba(175, 235, 255, 0.44)' },
    veg:      { glow: 'rgba(134, 239, 172, 0.07)', line: 'rgba(185, 246, 200, 0.40)' },
    fire:     { glow: 'rgba(255, 180, 90, 0.04)',  line: 'rgba(255, 225, 170, 0.20)' },
};
const contourCache = new WeakMap();    // grid 对象 -> { layerId: { path, labels } }
const riskGlowCache = new WeakMap();   // grid 对象 -> { p1, p2 } 极高火险格点 Path2D
const rainGlowCache = new WeakMap();   // grid 对象 -> { pLight, pMid, pHeavy, area, cells, maxRain }

// 土地覆被 IGBP 编码 → 可燃物系数（与 backend/land.h 的 landCoverFuel 一致，前端火势蔓延模拟用）
const FUEL_BY_LC = {
    0: 0.05, 1: 0.98, 2: 0.72, 3: 0.95, 4: 0.70, 5: 0.88, 6: 0.90, 7: 0.80,
    8: 1.05, 9: 1.10, 10: 1.00, 11: 0.35, 12: 0.78, 13: 0.20, 14: 0.86, 15: 0.10, 16: 0.58,
};
const CA_MAX_HOURS = 6;   // 火势蔓延模拟 0~6 小时

function initAnimLayers() {
    const [south, west, north, east] = state.meta.bbox;
    const bounds = L.latLngBounds([south, west], [north, east]);

    const field = new BboxCanvasLayer(bounds, 'fieldPane',
        state.meta.cols * FIELD_SCALE, state.meta.rows * FIELD_SCALE);
    field.addTo(state.map);
    state.fieldLayerObj = field;
    state.fieldCanvas = field.getCanvas();

    const size = bboxCanvasSize(FX_WIDTH);
    const contour = new BboxCanvasLayer(bounds, 'contourPane', size.w, size.h);
    contour.addTo(state.map);
    state.contourLayerObj = contour;
    state.contourCanvas = contour.getCanvas();
    state.contourCtx = state.contourCanvas.getContext('2d');

    const fx = new BboxCanvasLayer(bounds, 'fxPane', size.w, size.h);
    fx.addTo(state.map);
    state.fxLayerObj = fx;
    state.fxCanvas = fx.getCanvas();
    state.fxCtx = state.fxCanvas.getContext('2d');
    state.fxW = size.w;
    state.fxH = size.h;
}

/* ---------- 网格获取（带缓存 + 预取） ---------- */

async function fetchGrid(layerId, t) {
    const key = layerId + ':' + t;
    const cached = state.gridCache.get(key);
    if (cached) return cached;
    const res = await fetch(`/api/layers/${layerId}?t=${t}`);
    if (!res.ok) throw new Error(`GET /api/layers/${layerId}?t=${t} -> ${res.status}`);
    const grid = await res.json();
    state.gridCache.set(key, grid);
    return grid;
}

function prefetchGrid(layerId, t) {
    if (state.gridCache.has(layerId + ':' + t)) return;
    fetchGrid(layerId, t).catch(() => { /* 预取失败无所谓，真正用到时会重试 */ });
}

// 风矢量网格（u/v）：风场流线图层直接用 /api/layers/wind 的返回，
// 火险图层画"火势蔓延"时也要借它算顺风漂移，所以单独补拉一次并缓存
async function ensureWindGrid(t) {
    const key = 'wind:' + t;
    if (state.windGrid && state.windGridKey === key) return state.windGrid;
    let grid;
    try {
        grid = await fetchGrid('wind', t);
    } catch (_) {
        return null;
    }
    if (!grid || !grid.u || !grid.v || state.t !== t) return null;
    state.windGrid = grid;
    state.windGridKey = key;
    ensureAnimLoop();
    return grid;
}

async function loadField() {
    const layerId = state.layerId;
    const t = state.t;
    const seq = ++state.fieldSeq;
    if (state.fireSim && layerId !== 'fire') stopFireSim();

    if (layerId === RAW_LAYER_ID) {
        // 土地覆被：直接显示 MODIS 原图（重采样成墨卡托后的 dataURL），不做粒子动效
        let url;
        try {
            url = await rawLandcoverDataUrl();
        } catch (err) {
            console.error('load raw landcover failed:', err.message);
            return;
        }
        if (seq !== state.fieldSeq) return;
        if (state.fieldCanvas) state.fieldCanvas.style.display = 'none';
        if (state.fieldOverlay) {
            state.fieldOverlay.setUrl(url);
            if (!state.map.hasLayer(state.fieldOverlay)) state.fieldOverlay.addTo(state.map);
        } else {
            state.fieldOverlay = L.imageOverlay(url, fieldBounds(), {
                pane: 'fieldPane', opacity: 1, interactive: false,
            }).addTo(state.map);
        }
        state.fieldGrid = null;
        state.fieldLayerOfGrid = null;
        state.fieldTween = null;
        ensureAnimLoop();
        return;
    }

    let grid;
    try {
        grid = await fetchGrid(layerId, t);
    } catch (err) {
        console.error('load field failed:', err.message);
        return;
    }
    if (seq !== state.fieldSeq) return;   // 期间又切了图层/时间 → 丢弃旧结果

    // 土地覆被原图 overlay 和格点 canvas 只显示一个
    if (state.fieldOverlay && state.map.hasLayer(state.fieldOverlay)) state.map.removeLayer(state.fieldOverlay);
    if (state.fieldCanvas) state.fieldCanvas.style.display = '';

    const layerDef = state.layerDefs.get(layerId);
    const stops = state.colorStops.get(layerId);
    const prev = state.fieldGrid;
    const layerSwitched = state.fieldLayerOfGrid !== layerId;
    if (state.animOn && prev && !layerSwitched &&
        prev.rows === grid.rows && prev.cols === grid.cols && prev.values !== grid.values) {
        // 同一图层的两个时次之间做平滑插值过渡（播放/拖动时间轴不再硬切帧）
        state.fieldTween = { from: prev, to: grid, start: performance.now(), dur: 560 };
    } else {
        state.fieldTween = null;
        renderFieldCanvas(null, grid, 1, layerDef, stops);
        if (state.animOn && layerSwitched) pulseFieldFade();   // 切换图层时色斑淡入
    }
    state.fieldGrid = grid;
    state.fieldLayerOfGrid = layerId;

    prefetchGrid(layerId, (t + 1) % state.meta.steps);   // 预取下一时次，播放时不等网络
    if (layerId === 'wind') {
        state.windGrid = grid;
        state.windGridKey = 'wind:' + t;
        ensureDustData(t);                                // 沙尘粒子需要湿度 + 土地覆被
        prefetchGrid('humidity', (t + 1) % state.meta.steps);
    } else if (layerId === 'fire' || layerId === 'rain') {
        ensureWindGrid(t);
        prefetchGrid('wind', (t + 1) % state.meta.steps);
    }
    ensureAnimLoop();
}

function pulseFieldFade() {
    const el = state.fieldCanvas;
    if (!el) return;
    el.classList.remove('field-fade-in');
    void el.offsetWidth;      // 强制重排，重启 CSS 动画
    el.classList.add('field-fade-in');
}

// 沙尘数据：湿度（判干旱）+ 土地覆被（判荒漠戈壁）
async function ensureDustData(t) {
    const key = 'dust:' + t;
    if (state.dustKey === key && state.dustHum && state.dustLand) return;
    try {
        const [hum, land] = await Promise.all([fetchGrid('humidity', t), fetchGrid('landcover', 0)]);
        if (state.t !== t) return;
        state.dustHum = hum;
        state.dustLand = land;
        state.dustKey = key;
        ensureAnimLoop();
    } catch (_) { /* 拿不到数据就不画沙尘 */ }
}

/* ---------- 动画主循环 ---------- */

function ensureAnimLoop() {
    if (state.animRaf || !state.animOn) return;
    state.animLast = performance.now();
    state.animRaf = requestAnimationFrame(animFrame);
}

function animFrame(now) {
    state.animRaf = 0;
    if (!state.animOn) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - state.animLast) / 1000));
    state.animLast = now;
    let busy = false;

    if (state.fieldTween) {
        const tw = state.fieldTween;
        const k = Math.min(1, (now - tw.start) / tw.dur);
        const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;   // easeInOutQuad
        const def = state.layerDefs.get(state.fieldLayerOfGrid);
        const stops = state.colorStops.get(state.fieldLayerOfGrid);
        if (def && stops) renderFieldCanvas(tw.from, tw.to, e, def, stops);
        if (k >= 1) state.fieldTween = null;
        else busy = true;
    }

    if (updateFx(now, dt)) busy = true;
    if (updateOverlay(now, dt)) busy = true;
    if (busy) state.animRaf = requestAnimationFrame(animFrame);
}

/* ---------- 粒子特效分发 ---------- */

function clearFxCanvas() {
    if (state.fxCtx) state.fxCtx.clearRect(0, 0, state.fxW, state.fxH);
}

function resetFxMode(mode) {
    state.fxMode = mode;
    state.windParticles = [];
    state.embers = [];
    state.rainDrops = [];
    state.dustParticles = [];
    state.emberAcc = 0;
    state.dustAcc = 0;
    state.lightning = null;
    state.lightningNextAt = 0;
    clearFxCanvas();
}

function updateFx(now, dt) {
    const layerId = state.layerId;
    const mode = layerId === 'wind' ? 'wind'
        : layerId === 'fire' ? 'fire'
        : layerId === 'rain' ? 'rain' : '';
    if (state.fxMode !== mode) resetFxMode(mode);
    if (!mode) return false;
    if (mode === 'wind') return updateWindFx(now, dt);
    if (mode === 'fire') return updateFireFx(now, dt);
    return updateRainFx(now, dt);
}

/* ======================================================================
   叠加动效层（contourPane 的 canvas，每帧 clearRect 后重绘）：
     · 等值线流动 + 数值标注（温度 / 湿度 / 植被 / 火险）
     · 极高火险区呼吸光晕（火险）
     · 风向箭头（风速）
     · 雨区脉冲光晕 + 雷达扫描 + 闪电（降水）
     · 火势蔓延元胞自动机
     · 通用雷达脉冲圈（卫星火点 / 极高站点，所有图层）
   ====================================================================== */

function getClipPathFx() {
    if (state.clipPathFx) return state.clipPathFx;
    const path = new Path2D();
    const [south, west, north, east] = state.meta.bbox;
    for (const ring of (state.clipRings || [])) {
        ring.forEach((pt, i) => {
            const x = (pt[0] - west) / (east - west) * state.fxW;
            const y = pixelRowForLat(pt[1], state.fxH, south, north);
            if (i === 0) path.moveTo(x, y); else path.lineTo(x, y);
        });
        path.closePath();
    }
    state.clipPathFx = path;
    return path;
}

// 网格格点（cell 中心）→ overlay canvas 像素坐标（33×59 固定网格，缓存一次）
function getCellCenters() {
    if (state.overlayCellCache) return state.overlayCellCache;
    const [south, , north] = state.meta.bbox;
    const rows = state.meta.rows, cols = state.meta.cols;
    const xs = new Float32Array(cols), ys = new Float32Array(rows);
    for (let c = 0; c < cols; c++) xs[c] = (c + 0.5) / cols * state.fxW;
    for (let r = 0; r < rows; r++) {
        const lat = south + (r + 0.5) * (north - south) / rows;
        ys[r] = pixelRowForLat(lat, state.fxH, south, north);
    }
    state.overlayCellCache = { xs, ys };
    return state.overlayCellCache;
}

function clearContourCanvas() {
    if (state.contourCtx) state.contourCtx.clearRect(0, 0, state.fxW, state.fxH);
    state.contourOn = false;
}

/* ---------- 等值线 + 数值标注 ---------- */

function formatContourLabel(layerId, lv) {
    if (layerId === 'temp') return `${Math.round(lv)}℃`;
    if (layerId === 'humidity' || layerId === 'veg') return `${Math.round(lv)}%`;
    return `${Math.round(lv)}`;
}

// 用 marching squares 把一张网格的等值线拼成一个 Path2D，并在每条等值线上挑 1~2 个标注点
function buildContourData(grid, step, layerId) {
    const { rows, cols, values } = grid;
    const W = state.fxW, H = state.fxH;
    const [south, west, north, east] = state.meta.bbox;
    const xs = new Float32Array(cols);
    for (let c = 0; c < cols; c++) xs[c] = (c + 0.5) / cols * W;
    const ys = new Float32Array(rows);
    for (let r = 0; r < rows; r++) {
        const lat = south + (r + 0.5) * (north - south) / rows;
        ys[r] = pixelRowForLat(lat, H, south, north);
    }

    let vmin = Infinity, vmax = -Infinity;
    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
    }
    if (!isFinite(vmin) || vmax - vmin < step * 0.5) return null;

    const path = new Path2D();
    const labels = [];
    const targets = layerId === 'fire' ? [W * 0.5] : [W * 0.32, W * 0.68];
    const first = Math.ceil(vmin / step) * step;

    for (let lv = first; lv < vmax; lv += step) {
        const best = targets.map(() => ({ d: 1e9, s: null }));
        const consider = (ax, ay, bx, by) => {
            if ((bx - ax) * (bx - ax) + (by - ay) * (by - ay) < 9) return;
            const mx = (ax + bx) / 2, my = (ay + by) / 2;
            for (let i = 0; i < targets.length; i++) {
                const d = Math.abs(mx - targets[i]);
                if (d < best[i].d) best[i] = { d, s: [ax, ay, bx, by, mx, my] };
            }
        };

        for (let r = 0; r < rows - 1; r++) {
            const y0 = ys[r], y1 = ys[r + 1];
            const base = r * cols, up = (r + 1) * cols;
            for (let c = 0; c < cols - 1; c++) {
                const a = values[base + c] - lv;
                const b = values[base + c + 1] - lv;
                const c2 = values[up + c + 1] - lv;
                const d = values[up + c] - lv;
                const sa = a > 0, sb = b > 0, sc = c2 > 0, sd = d > 0;
                if (sa === sb && sb === sc && sc === sd) continue;

                const x0 = xs[c], x1 = xs[c + 1];
                const pts = [];
                if (sa !== sb) pts.push([x0 + (x1 - x0) * (a / (a - b)), y0]);
                if (sb !== sc) pts.push([x1, y0 + (y1 - y0) * (b / (b - c2))]);
                if (sc !== sd) pts.push([x0 + (x1 - x0) * (d / (d - c2)), y1]);
                if (sd !== sa) pts.push([x0, y0 + (y1 - y0) * (a / (a - d))]);

                if (pts.length === 2) {
                    path.moveTo(pts[0][0], pts[0][1]);
                    path.lineTo(pts[1][0], pts[1][1]);
                    consider(pts[0][0], pts[0][1], pts[1][0], pts[1][1]);
                } else if (pts.length === 4) {
                    path.moveTo(pts[0][0], pts[0][1]);
                    path.lineTo(pts[1][0], pts[1][1]);
                    path.moveTo(pts[2][0], pts[2][1]);
                    path.lineTo(pts[3][0], pts[3][1]);
                    consider(pts[0][0], pts[0][1], pts[1][0], pts[1][1]);
                    consider(pts[2][0], pts[2][1], pts[3][0], pts[3][1]);
                }
            }
        }

        for (const b of best) {
            if (!b.s) continue;
            const [ax, ay, bx, by, mx, my] = b.s;
            let ang = Math.atan2(by - ay, bx - ax);
            if (ang > Math.PI / 2 || ang < -Math.PI / 2) ang += Math.PI;
            labels.push({ x: mx, y: my, ang, text: formatContourLabel(layerId, lv) });
        }
    }
    return { path, labels };
}

function getContourPath(grid, layerId) {
    const step = CONTOUR_STEP[layerId];
    if (!step || !grid || !grid.values) return null;
    let perGrid = contourCache.get(grid);
    if (!perGrid) {
        perGrid = {};
        contourCache.set(grid, perGrid);
    }
    if (!(layerId in perGrid)) perGrid[layerId] = buildContourData(grid, step, layerId);
    return perGrid[layerId];
}

function drawContours(ctx, data, layerId, now) {
    const style = CONTOUR_STYLE[layerId];
    ctx.save();
    if (state.clipRings && state.clipRings.length) ctx.clip(getClipPathFx(), 'evenodd');
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash([7, 6]);
    ctx.lineDashOffset = -(now / 1000) * 16;   // 虚线沿等值线流动
    ctx.strokeStyle = style.glow;
    ctx.lineWidth = 3.0;
    ctx.stroke(data.path);
    ctx.strokeStyle = style.line;
    ctx.lineWidth = 1.25;
    ctx.stroke(data.path);
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;

    // 等值线数值标注（跟着线转，带深色描边保证可读）
    ctx.font = '600 11px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    for (const lab of data.labels) {
        ctx.save();
        ctx.translate(lab.x, lab.y);
        ctx.rotate(lab.ang);
        ctx.strokeStyle = 'rgba(6, 12, 24, 0.82)';
        ctx.lineWidth = 3.4;
        ctx.strokeText(lab.text, 0, 0);
        ctx.fillStyle = style.label || 'rgba(242, 249, 255, 0.92)';
        ctx.fillText(lab.text, 0, 0);
        ctx.restore();
    }
    ctx.restore();
}

/* ---------- 极高火险区呼吸光晕（fire 图层） ---------- */

function getRiskGlowPaths(grid) {
    if (riskGlowCache.has(grid)) return riskGlowCache.get(grid);
    const { rows, cols, values } = grid;
    const centers = getCellCenters();
    const p1 = new Path2D(), p2 = new Path2D();
    let any = false;
    for (let r = 0; r < rows; r++) {
        const y = centers.ys[r];
        for (let c = 0; c < cols; c++) {
            const v = values[r * cols + c];
            if (v < 75) continue;
            any = true;
            const x = centers.xs[c];
            const p = v >= 85 ? p2 : p1;
            p.moveTo(x + 14, y);
            p.arc(x, y, 14, 0, TAU);
        }
    }
    const out = any ? { p1, p2 } : null;
    riskGlowCache.set(grid, out);
    return out;
}

function drawRiskBreathing(ctx, grid, now) {
    const paths = getRiskGlowPaths(grid);
    if (!paths) return false;
    const pulse = 0.5 + 0.5 * Math.sin((now / 1000) * 2.0);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = 'rgb(255, 95, 40)';
    ctx.globalAlpha = 0.06 + 0.06 * pulse;
    if (paths.p1) ctx.fill(paths.p1);
    ctx.fillStyle = 'rgb(255, 55, 25)';
    ctx.globalAlpha = 0.09 + 0.09 * pulse;
    if (paths.p2) ctx.fill(paths.p2);
    ctx.restore();
    return true;
}

/* ---------- 风向箭头（wind 图层，叠在流线之上） ---------- */

function drawWindArrows(ctx, grid, now) {
    if (!grid || !grid.u || !grid.v) return false;
    const { rows, cols, u: us, v: vs } = grid;
    const centers = getCellCenters();
    const pal = ensureWindPalette();
    const t = now / 1000;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    let any = false;
    for (let r = 4; r < rows - 1; r += 5) {
        for (let c = 4; c < cols - 1; c += 8) {
            const i = r * cols + c;
            const u = us[i], v = vs[i];
            const sp = Math.hypot(u, v);
            if (sp < 1.0) continue;
            any = true;
            const x = centers.xs[c], y = centers.ys[r];
            const ang = Math.atan2(-v, u);      // canvas: +x 东，+y 南
            const len = 7 + sp * 1.25;
            const dx = Math.cos(ang), dy = Math.sin(ang);
            const x0 = x - dx * len * 0.5, y0 = y - dy * len * 0.5;
            const x1 = x + dx * len * 0.5, y1 = y + dy * len * 0.5;
            const head = Math.max(3, len * 0.32);
            const tt = Math.max(0, Math.min(1, (sp - pal.min) / (pal.max - pal.min)));
            const b = Math.min(PAL_N - 1, Math.floor(tt * PAL_N));
            ctx.globalAlpha = 0.55 + 0.35 * Math.sin(t * 2.2 + r * 0.6 + c * 0.4);
            ctx.strokeStyle = pal.lut[b];
            ctx.lineWidth = 1.3 + Math.min(1.2, sp * 0.09);
            ctx.beginPath();
            ctx.moveTo(x0, y0);
            ctx.lineTo(x1, y1);
            ctx.moveTo(x1, y1);
            ctx.lineTo(x1 - Math.cos(ang - 0.42) * head, y1 - Math.sin(ang - 0.42) * head);
            ctx.moveTo(x1, y1);
            ctx.lineTo(x1 - Math.cos(ang + 0.42) * head, y1 - Math.sin(ang + 0.42) * head);
            ctx.stroke();
        }
    }
    ctx.restore();
    return any;
}

/* ---------- 雨区脉冲光晕 + 雷达扫描 + 闪电（rain 图层） ---------- */

function getRainCache(grid) {
    if (rainGlowCache.has(grid)) return rainGlowCache.get(grid);
    const { rows, cols, values } = grid;
    const centers = getCellCenters();
    const pLight = new Path2D(), pMid = new Path2D(), pHeavy = new Path2D(), area = new Path2D();
    const cells = [];
    let maxRain = 0;
    for (let r = 0; r < rows; r++) {
        const y = centers.ys[r];
        for (let c = 0; c < cols; c++) {
            const v = values[r * cols + c];
            if (v > maxRain) maxRain = v;
            if (v < 0.05) continue;
            const x = centers.xs[c];
            cells.push({ x, y, v });
            const rad = Math.min(34, 12 + v * 7);
            const add = (p) => { p.moveTo(x + rad, y); p.arc(x, y, rad, 0, TAU); };
            add(area);
            if (v >= 1.5) add(pHeavy);
            else if (v >= 0.35) add(pMid);
            else add(pLight);
        }
    }
    const out = cells.length ? { pLight, pMid, pHeavy, area, cells, maxRain } : null;
    rainGlowCache.set(grid, out);
    return out;
}

function drawLightning(ctx, now) {
    const lt = state.lightning;
    if (!lt) return false;
    const k = (now - lt.start) / lt.dur;
    if (k >= 1) { state.lightning = null; return false; }
    const flash = Math.sin(Math.PI * Math.max(0, Math.min(1, k))) * (0.65 + 0.35 * Math.sin(k * 40 + lt.seed));
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const g = ctx.createRadialGradient(lt.x, lt.y, 0, lt.x, lt.y, 48);
    g.addColorStop(0, `rgba(215, 242, 255, ${(0.58 * flash).toFixed(3)})`);
    g.addColorStop(0.55, `rgba(150, 210, 255, ${(0.24 * flash).toFixed(3)})`);
    g.addColorStop(1, 'rgba(120, 180, 255, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(lt.x, lt.y, 48, 0, TAU);
    ctx.fill();

    const topY = lt.y - 48;
    ctx.beginPath();
    ctx.moveTo(lt.x + Math.sin(lt.seed) * 6, topY);
    for (let s = 1; s <= 5; s++) {
        const ny = topY + (48 * s) / 5;
        const nx = lt.x + (s === 5 ? 0 : Math.sin(lt.seed + s * 2.7) * (9 - s) + Math.sin(lt.seed * 1.3 + s) * 5);
        ctx.lineTo(nx, ny);
    }
    ctx.lineJoin = 'round';
    ctx.strokeStyle = `rgba(175, 222, 255, ${(0.45 * flash).toFixed(3)})`;
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.strokeStyle = `rgba(240, 250, 255, ${(0.92 * flash).toFixed(3)})`;
    ctx.lineWidth = 2.2;
    ctx.stroke();
    ctx.restore();
    return true;
}

function drawRainOverlay(ctx, grid, now) {
    const cache = getRainCache(grid);
    if (!cache) return false;
    const W = state.fxW, H = state.fxH, t = now / 1000;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';

    // 雨区呼吸光晕：越强的雨越亮
    ctx.fillStyle = 'rgb(90, 170, 255)';
    ctx.globalAlpha = 0.04 + 0.025 * Math.sin(t * 2.4);
    ctx.fill(cache.pLight);
    ctx.globalAlpha = 0.065 + 0.035 * Math.sin(t * 2.4 + 0.8);
    ctx.fill(cache.pMid);
    ctx.fillStyle = 'rgb(150, 205, 255)';
    ctx.globalAlpha = 0.095 + 0.05 * Math.sin(t * 3.0 + 1.6);
    ctx.fill(cache.pHeavy);

    // 雷达扫描：一条渐变亮带在雨区里旋转扫过
    ctx.save();
    ctx.clip(cache.area);
    const cx = W * 0.5, cy = H * 0.5;
    const ang = t * 1.1;
    const grad = ctx.createLinearGradient(cx, cy, cx + Math.cos(ang) * W, cy + Math.sin(ang) * W);
    grad.addColorStop(0, 'rgba(190, 235, 255, 0)');
    grad.addColorStop(1, 'rgba(205, 242, 255, 0.16)');
    ctx.globalAlpha = 0.4;
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
    ctx.restore();

    // 闪电：每隔几秒在雨强较大的格子上劈一下
    if (!state.lightningNextAt) state.lightningNextAt = now + 1600;
    if (now >= state.lightningNextAt) {
        const cands = cache.cells.filter(c => c.v >= Math.max(0.5, cache.maxRain * 0.55));
        if (cands.length) {
            const c = cands[(Math.random() * cands.length) | 0];
            state.lightning = { x: c.x, y: c.y, start: now, dur: 280, seed: Math.random() * 1000 };
        }
        state.lightningNextAt = now + 4200 + Math.random() * 4200;
    }
    ctx.restore();
    return true;
}

/* ---------- 通用雷达脉冲圈（卫星火点 / 极高站点，所有图层） ---------- */

function drawRadarPulses(ctx, now) {
    const tSec = now / 1000;
    const W = state.fxW, H = state.fxH;
    const list = [];
    if (state.fires) {
        for (let i = 0; i < state.fires.length; i++) {
            const f = state.fires[i];
            list.push({ lat: f.lat, lng: f.lng, kind: f.kind === '境外' ? 'cross' : 'fire', idx: i });
        }
    }
    if (state.stations) {
        for (let i = 0; i < state.stations.length; i++) {
            const st = state.stations[i];
            if (st.level === '极高') list.push({ lat: st.lat, lng: st.lng, kind: 'station', idx: i });
        }
    }
    if (!list.length) return false;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    let drawn = false;
    for (const tg of list) {
        const [x, y] = geoToFx(tg.lat, tg.lng);
        if (x < -30 || x > W + 30 || y < -30 || y > H + 30) continue;
        const period = tg.kind === 'station' ? 2.6 : 3.4;
        const rings = tg.kind === 'station' ? 1 : 2;
        const rgb = tg.kind === 'cross' ? '190, 130, 255' : tg.kind === 'station' ? '255, 100, 80' : '255, 150, 70';
        for (let j = 0; j < rings; j++) {
            const ph = ((tSec + tg.idx * 0.47 + j * 0.5) % period) / period;
            const r = 6 + ph * (tg.kind === 'station' ? 20 : 26);
            const a = (1 - ph) * (1 - ph) * 0.55;
            ctx.beginPath();
            ctx.arc(x, y, r, 0, TAU);
            ctx.strokeStyle = `rgba(${rgb}, ${a.toFixed(3)})`;
            ctx.lineWidth = 1.4;
            ctx.stroke();
        }
        drawn = true;
    }
    ctx.restore();
    return drawn;
}

/* ---------- 鼠标悬停读风（地图上移动鼠标，采样 windGrid 的 u/v） ---------- */

const WIND_DIR_NAMES = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];

function windDirName(deg) {
    return WIND_DIR_NAMES[Math.round(deg / 45) % 8];
}

function initWindTip() {
    const tip = $('#windTip');
    const map = state.map;
    if (!tip || !map) return;
    const container = map.getContainer();

    container.addEventListener('mousemove', (e) => {
        if (!state.meta) { tip.classList.add('hidden'); return; }
        const [south, west, north, east] = state.meta.bbox;
        const latlng = map.mouseEventToLatLng(e);
        if (latlng.lat < south || latlng.lat > north || latlng.lng < west || latlng.lng > east) {
            tip.classList.add('hidden');
            return;
        }
        // 当前时次的风矢量网格还没拉过来 → 按需拉一次
        if (!state.windGrid || state.windGridKey !== 'wind:' + state.t) {
            if (!state.windTipFetching) {
                state.windTipFetching = true;
                ensureWindGrid(state.t).finally(() => { state.windTipFetching = false; });
            }
            tip.classList.add('hidden');
            return;
        }
        const grid = state.windGrid;
        if (!grid.u || !grid.v) { tip.classList.add('hidden'); return; }
        const fr = Math.max(0, Math.min(grid.rows - 1, (latlng.lat - south) / (north - south) * grid.rows - 0.5));
        const fc = Math.max(0, Math.min(grid.cols - 1, (latlng.lng - west) / (east - west) * grid.cols - 0.5));
        const u = sampleGrid(grid.u, grid.rows, grid.cols, fr, fc);   // 向东
        const v = sampleGrid(grid.v, grid.rows, grid.cols, fr, fc);   // 向北
        const sp = Math.hypot(u, v);
        // 气象风向 = 风"从哪来"：来向向量 = (-u, -v)，正北为 0° 顺时针
        let deg = Math.atan2(-u, -v) * 180 / Math.PI;
        if (deg < 0) deg += 360;
        tip.innerHTML = `<b>${sp.toFixed(1)} m/s</b> · ${windDirName(deg)}风 · 来向 ${Math.round(deg)}°`;
        tip.style.left = (e.clientX + 14) + 'px';
        tip.style.top = (e.clientY + 14) + 'px';
        tip.classList.remove('hidden');
    });
    container.addEventListener('mouseleave', () => tip.classList.add('hidden'));
    map.on('dragstart zoomstart', () => tip.classList.add('hidden'));
}

/* ---------- 火势蔓延元胞自动机（fire 图层；从火点弹窗按钮启动） ---------- */

function initFireSimUI() {
    const closeBtn = $('#simClose');
    if (closeBtn) closeBtn.addEventListener('click', stopFireSim);
    const container = state.map && state.map.getContainer();
    if (container) {
        container.addEventListener('click', (e) => {
            const btn = e.target && e.target.closest && e.target.closest('.sim-btn');
            if (!btn) return;
            e.stopPropagation();
            e.preventDefault();
            const lat = parseFloat(btn.dataset.lat);
            const lng = parseFloat(btn.dataset.lng);
            if (state.map.closePopup) state.map.closePopup();
            startFireSim(lat, lng, btn.dataset.name || '起火点');
        }, true);
    }
}

async function startFireSim(lat, lng, name) {
    const t = state.t;
    let fireGrid, windGrid, landGrid;
    try {
        [fireGrid, windGrid, landGrid] = await Promise.all([
            fetchGrid('fire', t),
            ensureWindGrid(t),
            fetchGrid('landcover', 0),
        ]);
    } catch (err) {
        console.warn('fire sim data failed:', err.message);
        showToast('火势蔓延模拟数据加载失败');
        return;
    }
    if (state.layerId !== 'fire') setLayer('fire');

    const rows = fireGrid.rows, cols = fireGrid.cols, n = rows * cols;
    const risk = fireGrid.values;
    const ux = new Float32Array(n), uy = new Float32Array(n);
    const fuel = new Float32Array(n), inside = new Uint8Array(n);
    const [south, west, north, east] = state.meta.bbox;

    if (windGrid && windGrid.u && windGrid.v && windGrid.u.length === n) {
        for (let i = 0; i < n; i++) {
            const u = windGrid.u[i], v = windGrid.v[i];
            const sp = Math.hypot(u, v);
            if (sp > 0.1) { ux[i] = u / sp; uy[i] = v / sp; }
            else { ux[i] = 0.82; uy[i] = -0.57; }
        }
    } else {
        for (let i = 0; i < n; i++) { ux[i] = 0.82; uy[i] = -0.57; }
    }

    const landRows = landGrid.rows, landCols = landGrid.cols, landVals = landGrid.values;
    for (let r = 0; r < rows; r++) {
        const cellLat = south + (r + 0.5) * (north - south) / rows;
        for (let c = 0; c < cols; c++) {
            const cellLng = west + (c + 0.5) * (east - west) / cols;
            const idx = r * cols + c;
            let lr = Math.floor((cellLat - south) / (north - south) * landRows);
            let lc = Math.floor((cellLng - west) / (east - west) * landCols);
            lr = Math.max(0, Math.min(landRows - 1, lr));
            lc = Math.max(0, Math.min(landCols - 1, lc));
            const code = Math.round(landVals[lr * landCols + lc]);
            fuel[idx] = FUEL_BY_LC[code] ?? 1.0;
            inside[idx] = pointInClip(cellLng, cellLat) ? 1 : 0;
        }
    }

    const cr = Math.max(0, Math.min(rows - 1, Math.floor((lat - south) / (north - south) * rows)));
    const cc = Math.max(0, Math.min(cols - 1, Math.floor((lng - west) / (east - west) * cols)));
    const origin = cr * cols + cc;
    const clipInside = !!inside[origin];
    const sim = {
        name: name || '起火点', lat, lng, rows, cols, risk, ux, uy, fuel, inside, clipInside,
        states: new Uint8Array(n), burning: [origin], origin,
        hour: 0, maxHours: CA_MAX_HOURS, nextAt: performance.now() + 500,
        done: false, total: 1,
    };
    sim.states[origin] = 1;
    state.fireSim = sim;
    updateSimHud(true);
    ensureAnimLoop();
    showToast(`开始火势蔓延模拟：${sim.name}`);
}

function updateSimHud() {
    const hud = $('#simHud');
    if (!hud) return;
    const sim = state.fireSim;
    if (!sim) { hud.classList.add('hidden'); return; }
    hud.classList.remove('hidden');
    $('#simPlace').textContent = sim.name + (sim.done ? ' · 已稳定' : '');
    $('#simHour').textContent = `T+${sim.hour}h`;
    $('#simCells').textContent = `过火 ${sim.total} 格`;
}

function stopFireSim() {
    state.fireSim = null;
    updateSimHud();
}

// 推进一步（默认每 0.9s 推演 1 小时；整场只播一遍，结束时停在最终过火范围）
function stepFireSim(now) {
    const sim = state.fireSim;
    if (!sim || sim.done || now < sim.nextAt) return;
    if (sim.hour >= sim.maxHours || sim.total >= 520) {
        finishFireSim(sim);
        updateSimHud();
        return;
    }

    sim.hour++;
    const { rows, cols, states, burning, risk, ux, uy, fuel, inside, clipInside } = sim;
    const mark = new Uint8Array(rows * cols);
    for (let bi = 0; bi < burning.length; bi++) {
        const idx = burning[bi];
        const r = (idx / cols) | 0, c = idx % cols;
        for (let dr = -1; dr <= 1; dr++) {
            for (let dc = -1; dc <= 1; dc++) {
                if (!dr && !dc) continue;
                const nr = r + dr, nc = c + dc;
                if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
                const nidx = nr * cols + nc;
                if (states[nidx] !== 0 || mark[nidx]) continue;
                if (clipInside && !inside[nidx]) continue;
                const dist = Math.hypot(dr, dc);
                const dot = (ux[nidx] * dc + uy[nidx] * dr) / dist;    // 顺风为正
                const windBoost = 0.52 + 1.05 * Math.max(0, dot);      // 顺风最多 1.57，逆风 0.52
                const rv = Math.max(0, risk[nidx]);
                if (rv < 12 && fuel[nidx] < 0.3) continue;
                let p = (0.08 + 0.60 * rv / 100) * windBoost * (0.45 + 0.65 * fuel[nidx]);
                if (dr && dc) p *= 0.72;
                if (rv < 25) p *= 0.35;
                if (Math.random() < p) mark[nidx] = 1;
            }
        }
    }
    for (let i = 0; i < burning.length; i++) states[burning[i]] = 2;
    const next = [];
    for (let i = 0; i < mark.length; i++) {
        if (mark[i] && states[i] === 0) { states[i] = 1; next.push(i); }
    }
    sim.burning = next;
    sim.total += next.length;
    if (!next.length) finishFireSim(sim);
    else sim.nextAt = now + 900;
    updateSimHud();
}

// 推演结束：燃烧前锋转为已过火（不再闪烁），保留最终过火范围，不自动重播
function finishFireSim(sim) {
    for (let i = 0; i < sim.burning.length; i++) sim.states[sim.burning[i]] = 2;
    sim.burning = [];
    sim.done = true;
}

function drawFireSim(ctx, now) {
    const sim = state.fireSim;
    if (!sim) return;
    const centers = getCellCenters();
    const { cols, states } = sim;
    const t = now / 1000;

    // 已过火区域：暗红焦土块
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    const burned = new Path2D();
    let anyB = false;
    for (let i = 0; i < states.length; i++) {
        if (states[i] !== 2) continue;
        const x = centers.xs[i % cols], y = centers.ys[(i / cols) | 0];
        burned.moveTo(x + 11, y);
        burned.arc(x, y, 11, 0, TAU);
        anyB = true;
    }
    if (anyB) {
        ctx.fillStyle = 'rgba(100, 26, 12, 0.42)';
        ctx.fill(burned);
    }

    // 燃烧前锋：亮橙/黄色火团 + 闪烁 + 飘散火星
    ctx.globalCompositeOperation = 'lighter';
    for (let bi = 0; bi < sim.burning.length; bi++) {
        const idx = sim.burning[bi];
        const x = centers.xs[idx % cols], y = centers.ys[(idx / cols) | 0];
        const flick = 0.65 + 0.35 * Math.sin(t * 9 + (idx % 17) * 0.7);
        ctx.beginPath();
        ctx.arc(x, y, 12 + 2 * flick, 0, TAU);
        ctx.fillStyle = `rgba(255, 110, 30, ${(0.24 + 0.18 * flick).toFixed(3)})`;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, 5, 0, TAU);
        ctx.fillStyle = `rgba(255, 226, 132, ${(0.55 + 0.3 * flick).toFixed(3)})`;
        ctx.fill();
        for (let k = 0; k < 2; k++) {
            const ph = t * 2.3 + idx * 0.37 + k * 2.1;
            const sx = x + Math.sin(ph) * (8 + 5 * ((idx + k) % 3) / 2);
            const sy = y + Math.cos(ph * 0.8) * 9 - 4;
            ctx.beginPath();
            ctx.arc(sx, sy, 1.4, 0, TAU);
            ctx.fillStyle = 'rgba(255, 190, 90, 0.75)';
            ctx.fill();
        }
    }
    ctx.restore();
}

/* ---------- 叠加层总调度 ---------- */

function updateOverlay(now, dt) {
    const ctx = state.contourCtx;
    if (!ctx) return false;
    ctx.clearRect(0, 0, state.fxW, state.fxH);
    const layerId = state.layerId;
    const grid = state.fieldGrid;
    let active = false;

    if (grid && state.fieldLayerOfGrid === layerId) {
        if (layerId === 'fire' && state.fireSim) {
            stepFireSim(now);
            drawFireSim(ctx, now);
            active = !state.fireSim.done;
        } else if (CONTOUR_STEP[layerId]) {
            const data = getContourPath(grid, layerId);
            if (data) {
                drawContours(ctx, data, layerId, now);
                active = true;
            }
            if (layerId === 'fire' && drawRiskBreathing(ctx, grid, now)) active = true;
        }
        if (layerId === 'wind' && drawWindArrows(ctx, state.windGrid, now)) active = true;
        if (layerId === 'rain' && drawRainOverlay(ctx, grid, now)) active = true;
    }
    if (layerId === 'rain' && grid && state.fieldLayerOfGrid === layerId && drawLightning(ctx, now)) active = true;
    if (drawRadarPulses(ctx, now)) active = true;
    state.contourOn = active;
    return active;
}

/* ---------- 通用：canvas 像素坐标 ↔ 经纬度 ---------- */

function geoToFx(lat, lng) {
    const [south, west, north, east] = state.meta.bbox;
    const x = (lng - west) / (east - west) * state.fxW;
    const y = pixelRowForLat(lat, state.fxH, south, north);
    return [x, y];
}

function fxToGeo(x, y) {
    const [south, west, north, east] = state.meta.bbox;
    const lat = latAtPixelRow(y, state.fxH, south, north);
    const lng = west + (x / state.fxW) * (east - west);
    return [lat, lng];
}

function fxSample(grid, x, y) {
    const [lat, lng] = fxToGeo(x, y);
    const [south, west, north, east] = state.meta.bbox;
    const fr = Math.max(0, Math.min(grid.rows - 1, (lat - south) / (north - south) * grid.rows - 0.5));
    const fc = Math.max(0, Math.min(grid.cols - 1, (lng - west) / (east - west) * grid.cols - 0.5));
    return sampleGrid(grid.values, grid.rows, grid.cols, fr, fc);
}

// 墨卡托 canvas 上取风矢量方向（单位向量）+ 风速
function windAtFx(x, y) {
    const grid = state.windGrid;
    if (!grid || !grid.u || !grid.v) return null;
    const [lat, lng] = fxToGeo(x, y);
    const [south, west, north, east] = state.meta.bbox;
    const fr = Math.max(0, Math.min(grid.rows - 1, (lat - south) / (north - south) * grid.rows - 0.5));
    const fc = Math.max(0, Math.min(grid.cols - 1, (lng - west) / (east - west) * grid.cols - 0.5));
    const u = sampleGrid(grid.u, grid.rows, grid.cols, fr, fc);
    const v = sampleGrid(grid.v, grid.rows, grid.cols, fr, fc);
    const sp = Math.hypot(u, v);
    if (sp < 0.05) return { ux: 0.82, uy: -0.57, sp: 0 };   // 静风时给个默认方向（西北风 → 往东南吹）
    return { ux: u / sp, uy: v / sp, sp };
}

// 判断经纬度是否在内蒙古行政区内（和色斑裁剪同样的 evenodd 规则）
function pointInClip(lng, lat) {
    if (!state.clipRings || !state.clipRings.length) return true;
    let inside = false;
    for (const ring of state.clipRings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
            if (((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi)) {
                inside = !inside;
            }
        }
    }
    return inside;
}

/* ---------- 风场流线粒子（wind 图层） ---------- */

function ensureWindPalette() {
    if (state.fxPalette) return state.fxPalette;
    const stops = state.colorStops.get('wind');
    const def = state.layerDefs.get('wind');
    const lut = [];
    for (let i = 0; i < PAL_N; i++) {
        const [r0, g0, b0] = colorAt(stops, i / (PAL_N - 1));
        // 稍微提亮，深色风场色斑上也能看清流线
        const r = Math.min(255, Math.round(r0 * 0.8 + 70));
        const g = Math.min(255, Math.round(g0 * 0.8 + 70));
        const b = Math.min(255, Math.round(b0 * 0.8 + 70));
        lut.push(`rgb(${r},${g},${b})`);
    }
    state.fxPalette = {
        lut,
        min: def.min,
        max: def.max,
        buckets: Array.from({ length: PAL_N }, () => new Float32Array(8192)),
        counts: new Int32Array(PAL_N),
    };
    return state.fxPalette;
}

function respawnWind(p) {
    p.x = Math.random() * state.fxW;
    p.y = Math.random() * state.fxH;
    p.age = 0;
    p.life = 2.2 + Math.random() * 3.8;
    return p;
}

function updateWindFx(now, dt) {
    const grid = state.windGrid;
    const ctx = state.fxCtx;
    if (!ctx || !grid || !grid.u || !grid.v) return false;
    const W = state.fxW, H = state.fxH;

    // 拖尾淡出：每帧擦掉一点透明度，粒子身后自然留出渐隐流线（Ventusky 风格）
    const fade = 1 - Math.exp(-dt * 7);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = `rgba(0,0,0,${fade})`;
    ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.82;
    ctx.lineCap = 'round';
    ctx.lineWidth = 1.25;

    if (state.windParticles.length !== WIND_COUNT) {
        const arr = new Array(WIND_COUNT);
        for (let i = 0; i < WIND_COUNT; i++) arr[i] = respawnWind({});
        state.windParticles = arr;
    }

    const { rows, cols } = grid;
    const [south, west, north, east] = state.meta.bbox;
    const pal = ensureWindPalette();
    pal.counts.fill(0);

    for (let i = 0; i < WIND_COUNT; i++) {
        const p = state.windParticles[i];
        p.age += dt;
        if (p.age > p.life) { respawnWind(p); continue; }

        const lng = west + (p.x / W) * (east - west);
        const lat = latAtPixelRow(p.y, H, south, north);
        const fr = Math.max(0, Math.min(rows - 1, (lat - south) / (north - south) * rows - 0.5));
        const fc = Math.max(0, Math.min(cols - 1, (lng - west) / (east - west) * cols - 0.5));
        const u = sampleGrid(grid.u, rows, cols, fr, fc);
        const v = sampleGrid(grid.v, rows, cols, fr, fc);
        const sp = Math.hypot(u, v);
        if (sp < 0.2) { respawnWind(p); continue; }

        const pxSpeed = 8 + sp * 9;   // 视觉流速（内部像素/秒）：风速越大流线跑得越快
        const nx = p.x + (u / sp) * pxSpeed * dt;
        const ny = p.y - (v / sp) * pxSpeed * dt;
        if (nx < 0 || nx > W || ny < 0 || ny > H) { respawnWind(p); continue; }

        const t = Math.max(0, Math.min(1, (sp - pal.min) / (pal.max - pal.min)));
        const b = Math.min(PAL_N - 1, Math.floor(t * PAL_N));
        const buf = pal.buckets[b];
        const cnt = pal.counts[b];
        if (cnt * 4 + 4 <= buf.length) {
            buf[cnt * 4] = p.x; buf[cnt * 4 + 1] = p.y;
            buf[cnt * 4 + 2] = nx; buf[cnt * 4 + 3] = ny;
            pal.counts[b] = cnt + 1;
        }
        p.x = nx;
        p.y = ny;
    }

    // 按颜色档位批量描边（每个档位一次 stroke，比逐粒子改 strokeStyle 快得多）
    for (let b = 0; b < PAL_N; b++) {
        const cnt = pal.counts[b];
        if (!cnt) continue;
        const buf = pal.buckets[b];
        ctx.beginPath();
        for (let j = 0; j < cnt; j++) {
            ctx.moveTo(buf[j * 4], buf[j * 4 + 1]);
            ctx.lineTo(buf[j * 4 + 2], buf[j * 4 + 3]);
        }
        ctx.strokeStyle = pal.lut[b];
        ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    // 沙尘粒子：荒漠戈壁 + 低湿 + 大风处的沙尘团，顺风漂移（同一块 fx canvas 上叠画）
    drawDustFx(ctx, now, dt, W, H);
    return true;
}

// 起沙点：内蒙古境内 + 土地覆被为裸地/稀疏灌丛/稀树草原 + 空气干燥 + 风速够大
function dustSpawnSpot(W, H) {
    if (!state.dustHum || !state.dustLand) return null;
    const [south, west, north, east] = state.meta.bbox;
    const hum = state.dustHum, land = state.dustLand;
    for (let k = 0; k < 14; k++) {
        const x = Math.random() * W, y = Math.random() * H;
        const lng = west + (x / W) * (east - west);
        const lat = latAtPixelRow(y, H, south, north);
        if (!pointInClip(lng, lat)) continue;
        const fr = Math.max(0, Math.min(hum.rows - 1, (lat - south) / (north - south) * hum.rows - 0.5));
        const fc = Math.max(0, Math.min(hum.cols - 1, (lng - west) / (east - west) * hum.cols - 0.5));
        if (sampleGrid(hum.values, hum.rows, hum.cols, fr, fc) > 55) continue;
        const lr = Math.max(0, Math.min(land.rows - 1, Math.floor((lat - south) / (north - south) * land.rows)));
        const lc = Math.max(0, Math.min(land.cols - 1, Math.floor((lng - west) / (east - west) * land.cols)));
        const code = Math.round(land.values[lr * land.cols + lc]);
        if (code !== 16 && code !== 7 && code !== 9) continue;   // 裸地荒漠 / 稀疏灌丛 / 稀树草原
        const w = windAtFx(x, y);
        if (!w || w.sp < 4.0) continue;
        return { x, y };
    }
    return null;
}

function drawDustFx(ctx, now, dt, W, H) {
    if (!state.dustHum || !state.dustLand || !state.windGrid) return false;
    state.dustAcc += dt * 38;
    while (state.dustAcc >= 1) {
        state.dustAcc -= 1;
        if (state.dustParticles.length >= 420) { state.dustAcc = 0; break; }
        const spot = dustSpawnSpot(W, H);
        if (spot) {
            state.dustParticles.push({
                x: spot.x, y: spot.y, age: 0,
                life: 1.1 + Math.random() * 1.5,
                seed: Math.random() * 100,
                size: 1.1 + Math.random() * 2.2,
                alpha: 0.08 + Math.random() * 0.09,
            });
        }
    }
    if (!state.dustParticles.length) return false;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    for (let i = state.dustParticles.length - 1; i >= 0; i--) {
        const p = state.dustParticles[i];
        p.age += dt;
        if (p.age >= p.life) { state.dustParticles.splice(i, 1); continue; }
        const w = windAtFx(p.x, p.y);
        const ux = w ? w.ux : 0.82, uy = w ? w.uy : -0.57, sp = w ? w.sp : 6;
        const speed = 14 + sp * 8;
        const nx = p.x + (ux * speed + Math.sin(p.age * 5 + p.seed) * 10) * dt;
        const ny = p.y + (-uy * speed + Math.cos(p.age * 4 + p.seed) * 6) * dt;
        if (nx < 0 || nx > W || ny < 0 || ny > H) { state.dustParticles.splice(i, 1); continue; }
        const a = p.alpha * Math.sin(Math.PI * p.age / p.life);
        // 沙尘团（大而淡）+ 沙粒拖尾（小而亮）
        ctx.beginPath();
        ctx.arc(nx, ny, p.size * 2.2, 0, TAU);
        ctx.fillStyle = `rgba(206, 176, 126, ${(a * 0.55).toFixed(3)})`;
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(nx, ny);
        ctx.strokeStyle = `rgba(232, 205, 155, ${(a * 1.1).toFixed(3)})`;
        ctx.lineWidth = p.size;
        ctx.stroke();
        p.x = nx;
        p.y = ny;
    }
    ctx.restore();
    return true;
}

/* ---------- 火势蔓延动画（fire 图层）：顺风漂散的火星（雷达圈在 overlay 层） ---------- */

function spawnEmber(x, y) {
    return {
        x, y,
        age: 0,
        life: 0.55 + Math.random() * 1.1,
        seed: Math.random() * 100,
        size: 0.7 + Math.random() * 1.0,
    };
}

// 火星来源：卫星火点 / 历史常起火点（迸发），或极高火险格点（自燃后顺风蔓延）
function pickEmberSource() {
    const pts = [];
    if (state.fires && state.fires.length) for (const f of state.fires) pts.push(f);
    if (state.hotspots && state.hotspots.length) for (const h of state.hotspots) pts.push(h);
    if (pts.length && Math.random() < 0.5) {
        const p = pts[(Math.random() * pts.length) | 0];
        const [x, y] = geoToFx(p.lat, p.lng);
        return [x + (Math.random() - 0.5) * 14, y + (Math.random() - 0.5) * 14];
    }
    const grid = state.fieldGrid;
    if (!grid || state.fieldLayerOfGrid !== 'fire') return null;
    for (let k = 0; k < 10; k++) {
        const x = Math.random() * state.fxW;
        const y = Math.random() * state.fxH;
        if (fxSample(grid, x, y) < 68) continue;
        const [lat, lng] = fxToGeo(x, y);
        if (!pointInClip(lng, lat)) continue;
        return [x, y];
    }
    return null;
}

function updateFireFx(now, dt) {
    const ctx = state.fxCtx;
    if (!ctx) return false;
    const W = state.fxW, H = state.fxH;

    const fade = 1 - Math.exp(-dt * 6.5);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = `rgba(0,0,0,${fade})`;
    ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'lighter';

    // 火星：从火源冒出，顺着风向往下风方向漂散（没有风场时退回西北风）
    // （火点 / 极高站点的雷达脉冲圈改由 overlay 层统一绘制，所有图层可见）
    state.emberAcc += dt * 22;
    while (state.emberAcc >= 1) {
        state.emberAcc -= 1;
        if (state.embers.length >= EMBER_MAX) { state.emberAcc = 0; break; }
        const spot = pickEmberSource();
        if (spot) state.embers.push(spawnEmber(spot[0], spot[1]));
    }

    for (let i = state.embers.length - 1; i >= 0; i--) {
        const e = state.embers[i];
        e.age += dt;
        if (e.age >= e.life) { state.embers.splice(i, 1); continue; }
        const w = windAtFx(e.x, e.y);
        const ux = w ? w.ux : 0.82;
        const uy = w ? w.uy : -0.57;
        const sp = w ? w.sp : 6;
        const drift = 4 + sp * 3.4;            // 顺风漂移（内部像素/秒）
        const lift = 7 + e.size * 4;           // 热气流把火星往上托
        const nx = e.x + (ux * drift + Math.sin(e.age * 8 + e.seed) * 5) * dt;
        const ny = e.y + (-uy * drift - lift + Math.cos(e.age * 7 + e.seed) * 3) * dt;
        const t = e.age / e.life;
        const a = (1 - t) * 0.68;

        ctx.beginPath();
        ctx.moveTo(e.x, e.y);
        ctx.lineTo(nx, ny);
        ctx.strokeStyle = `rgba(255, ${Math.round(190 - 90 * t)}, ${Math.round(90 - 70 * t)}, ${a.toFixed(3)})`;
        ctx.lineWidth = e.size;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(nx, ny, e.size * 0.9, 0, TAU);
        ctx.fillStyle = `rgba(255, 225, 140, ${(a * 0.45).toFixed(3)})`;
        ctx.fill();

        e.x = nx;
        e.y = ny;
    }
    ctx.globalCompositeOperation = 'source-over';
    return true;
}

/* ---------- 降水粒子动画（rain 图层）：只在有雨的地方落雨丝 ---------- */

function respawnRainDrop(p, scatter) {
    p.x = Math.random() * state.fxW;
    p.y = scatter ? Math.random() * state.fxH : -10 - Math.random() * 40;
    p.px = p.x;
    p.py = p.y;
    p.vy = 220 + Math.random() * 260;
    return p;
}

function updateRainFx(now, dt) {
    const grid = state.fieldGrid;
    const ctx = state.fxCtx;
    if (!ctx || !grid || state.fieldLayerOfGrid !== 'rain') return false;
    const W = state.fxW, H = state.fxH;

    const fade = 1 - Math.exp(-dt * 9);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = `rgba(0,0,0,${fade})`;
    ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    ctx.lineWidth = 0.9;

    if (state.rainDrops.length !== RAIN_COUNT) {
        const arr = new Array(RAIN_COUNT);
        for (let i = 0; i < RAIN_COUNT; i++) arr[i] = respawnRainDrop({}, true);
        state.rainDrops = arr;
    }

    const { rows, cols } = grid;
    const [south, west, north, east] = state.meta.bbox;
    const def = state.layerDefs.get('rain');

    for (let i = 0; i < RAIN_COUNT; i++) {
        const p = state.rainDrops[i];
        const lng = west + (p.x / W) * (east - west);
        const lat = latAtPixelRow(p.y, H, south, north);
        const fr = Math.max(0, Math.min(rows - 1, (lat - south) / (north - south) * rows - 0.5));
        const fc = Math.max(0, Math.min(cols - 1, (lng - west) / (east - west) * cols - 0.5));
        const v = sampleGrid(grid.values, rows, cols, fr, fc);
        const t = Math.max(0, Math.min(1, (v - def.min) / (def.max - def.min)));
        if (v < 0.05 || p.y > H + 10) {
            respawnRainDrop(p, Math.random() < 0.5);
            continue;
        }
        p.px = p.x; p.py = p.y;
        // 雨丝顺着风向略微倾斜（风越大斜得越明显）
        const w = windAtFx(p.x, p.y);
        const wx = w ? w.ux * (30 + w.sp * 8) : 55;
        p.x += wx * dt;
        p.y += p.vy * dt;
        if (p.y > H + 10) { respawnRainDrop(p, false); continue; }
        const a = Math.min(0.55, 0.18 + Math.sqrt(t) * 0.72);
        ctx.beginPath();
        ctx.moveTo(p.px, p.py);
        ctx.lineTo(p.x, p.y);
        ctx.strokeStyle = `rgba(185, 232, 255, ${a.toFixed(3)})`;
        ctx.stroke();
    }
    ctx.globalCompositeOperation = 'source-over';
    return true;
}

/* ---------- 动效总开关 ---------- */

function toggleAnim() {
    state.animOn = !state.animOn;
    const btn = $('#animToggle');
    if (btn) btn.classList.toggle('active', state.animOn);
    document.body.classList.toggle('anim-off', !state.animOn);   // 同时暂停 CSS 动画（边界/河流/标记/图例流光）

    if (!state.animOn) {
        if (state.fieldTween) {
            const tw = state.fieldTween;
            state.fieldTween = null;
            const def = state.layerDefs.get(state.fieldLayerOfGrid);
            const stops = state.colorStops.get(state.fieldLayerOfGrid);
            if (def && stops) renderFieldCanvas(null, tw.to, 1, def, stops);
        }
        resetFxMode('');
        clearContourCanvas();
        if (state.animRaf) {
            cancelAnimationFrame(state.animRaf);
            state.animRaf = 0;
        }
    } else {
        ensureAnimLoop();
    }
    updateLegend();
    showToast(state.animOn ? '地图动效已开启' : '地图动效已暂停');
}

/* ================= 站点 ================= */

function stationPopup(st) {
    const cls = LEVEL_CLASS[st.level] || 'normal';
    return `
      <div class="pop">
        <div class="pop-head">
          <b>${esc(st.name)}</b>
          <span class="badge ${cls}">${esc(st.level)}</span>
        </div>
        <div class="pop-sub">${esc(st.league)}</div>
        <div class="pop-grid">
          <div><span>温度</span><b>${st.temp.toFixed(1)} ℃</b></div>
          <div><span>相对湿度</span><b>${st.humidity.toFixed(1)} %</b></div>
          <div><span>风速</span><b>${st.wind.toFixed(1)} m/s</b></div>
          <div><span>植被覆盖度</span><b>${st.veg.toFixed(1)} %</b></div>
          <div><span>3小时降水</span><b>${st.rain.toFixed(1)} mm</b></div>
          <div class="risk"><span>火险指数</span><b>${st.risk.toFixed(1)}</b></div>
          <div><span>地表类型</span><b>${esc(st.landcoverName || '--')}</b></div>
        </div>
        <div class="pop-chart-title">
          <span>未来 72 小时火险指数</span>
          <span>虚线：62 高 / 75 极高</span>
        </div>
        <canvas class="pop-chart" width="272" height="96"></canvas>
      </div>`;
}

function updateMarkers() {
    const aliveIds = new Set(state.stations.map(s => s.id));

    // 站点被删除 → 把对应圆点也清掉
    state.markers.forEach((marker, id) => {
        if (!aliveIds.has(id)) {
            state.map.removeLayer(marker);
            state.markers.delete(id);
        }
    });

    state.stations.forEach(st => {
        let marker = state.markers.get(st.id);
        if (!marker) {
            marker = L.circleMarker([st.lat, st.lng], {
                radius: 7,
                color: '#ffffff',
                weight: 1.5,
                fillOpacity: 0.95,
                className: 'station-marker',
            }).addTo(state.map);
            marker.on('popupopen', () => loadStationChart(st.id));
            state.markers.set(st.id, marker);
        } else {
            marker.setLatLng([st.lat, st.lng]);   // 站点被编辑后坐标可能变了
        }
        marker.setStyle({ fillColor: RISK_COLOR[st.level] || '#22c55e' });
        if (marker._path) {
            // 极高火险站点：白色描边呼吸脉冲（CSS 动画）
            marker._path.classList.toggle('station-pulse', st.level === '极高');
        }

        // 注意：不能每次刷新都 bindPopup —— 那会把已经打开的弹窗内容（含折线图）整个重建，
        // 造成「实时刷新后曲线/虚线闪一下没了」。已有弹窗时只换内容，并立刻重画折线图
        if (marker.getPopup()) {
            marker.setPopupContent(stationPopup(st));
            if (marker.isPopupOpen()) loadStationChart(st.id);
        } else {
            marker.bindPopup(stationPopup(st), { closeButton: true, autoPan: true });
        }
    });
}

/* ================= 站点历史曲线（①） ================= */

async function loadStationChart(stationId) {
    let hist = state.historyCache.get(stationId);
    if (!hist) {
        try {
            hist = await api('/api/stations/' + stationId + '/history', {}, true);
            state.historyCache.set(stationId, hist);
        } catch (err) {
            console.warn('history failed:', err.message);
            return;
        }
    }
    const canvas = document.querySelector('.leaflet-popup-content canvas.pop-chart');
    if (!canvas) return;
    animateRiskChart(canvas, hist.series.risk, hist.times, state.t);
}

// 折线图生长动画：从左到右慢慢画出来
function animateRiskChart(canvas, values, times, currentT) {
    if (canvas._animRaf) cancelAnimationFrame(canvas._animRaf);
    const start = performance.now();
    const dur = 720;
    const tick = (now) => {
        if (!canvas.isConnected) { canvas._animRaf = 0; return; }
        const p = Math.min(1, (now - start) / dur);
        drawRiskChart(canvas, values, times, currentT, p);
        canvas._animRaf = p < 1 ? requestAnimationFrame(tick) : 0;
    };
    canvas._animRaf = requestAnimationFrame(tick);
}

// 用 canvas 画 24 个时次的火险指数折线（不依赖图表库）；progress 0~1 控制从左到右的生长进度
function drawRiskChart(canvas, values, times, currentT, progress = 1) {
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    const padL = 6, padR = 6, padT = 12, padB = 18;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const n = values.length;

    const x = (i) => padL + (n <= 1 ? 0 : (i / (n - 1)) * plotW);
    const y = (v) => padT + (1 - v / 100) * plotH;   // 火险指数固定 0~100

    // 0 / 50 / 100 三条参考线（最底层）
    ctx.strokeStyle = 'rgba(120, 160, 220, 0.15)';
    ctx.lineWidth = 1;
    [0, 50, 100].forEach(v => {
        ctx.beginPath(); ctx.moveTo(padL, y(v)); ctx.lineTo(W - padR, y(v)); ctx.stroke();
    });

    // 生长动画：用裁切矩形只露出左边 progress 比例的部分
    const reveal = Math.max(0.001, Math.min(1, progress));
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, 0, plotW * reveal + 1, H);
    ctx.clip();

    // 折线下方的渐变填充
    const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    grad.addColorStop(0, 'rgba(239, 68, 68, 0.32)');
    grad.addColorStop(0.6, 'rgba(250, 204, 21, 0.16)');
    grad.addColorStop(1, 'rgba(34, 197, 94, 0.04)');
    ctx.beginPath();
    values.forEach((v, i) => i === 0 ? ctx.moveTo(x(i), y(v)) : ctx.lineTo(x(i), y(v)));
    ctx.lineTo(x(n - 1), padT + plotH);
    ctx.lineTo(x(0), padT + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // 等级阈值虚线：62 较高、75 极高
    // 画在渐变填充之后（折线之前），才不会被半透明填充盖得看不清
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = 'rgba(251, 146, 60, 0.85)';
    ctx.beginPath(); ctx.moveTo(padL, y(62)); ctx.lineTo(W - padR, y(62)); ctx.stroke();
    ctx.strokeStyle = 'rgba(239, 68, 68, 0.9)';
    ctx.beginPath(); ctx.moveTo(padL, y(75)); ctx.lineTo(W - padR, y(75)); ctx.stroke();
    ctx.setLineDash([]);

    // 折线
    ctx.beginPath();
    values.forEach((v, i) => i === 0 ? ctx.moveTo(x(i), y(v)) : ctx.lineTo(x(i), y(v)));
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.restore();

    // 当前时次的点
    if (progress >= 0.999 && currentT >= 0 && currentT < n) {
        ctx.beginPath();
        ctx.arc(x(currentT), y(values[currentT]), 3.5, 0, Math.PI * 2);
        ctx.fillStyle = '#facc15';
        ctx.fill();
        ctx.strokeStyle = '#0b1220';
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }

    // 峰值标注（生长动画结束后才出现）
    if (progress >= 0.999) {
        let peak = 0;
        for (let i = 1; i < n; i++) if (values[i] > values[peak]) peak = i;
        ctx.fillStyle = '#fca5a5';
        ctx.font = '10px "Microsoft YaHei", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(`峰值 ${values[peak].toFixed(0)} @ ${times[peak].slice(6)}`,
                     Math.min(W - 30, Math.max(30, x(peak))), Math.max(10, y(values[peak]) - 6));
    }

    // 横轴两端时间
    ctx.fillStyle = '#8ea3c0';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(times[0].slice(6), padL, H - 4);
    ctx.textAlign = 'right';
    ctx.fillText(times[n - 1].slice(6), W - padR, H - 4);
}

function focusStation(st) {
    state.map.flyTo([st.lat, st.lng], 6, { duration: 0.8 });
    const marker = state.markers.get(st.id);
    if (marker) marker.openPopup();
}

async function loadStations() {
    const t = state.t;
    const seq = ++state.stationSeq;

    let data = state.stationCache.get(t);
    if (!data) {
        const res = await fetch('/api/stations?t=' + t);
        data = await res.json();
        state.stationCache.set(t, data);
    }
    if (seq !== state.stationSeq) return;

    state.stations = data.stations;
    updateMarkers();
    renderStationPanel();
    updateCityList();
    renderKpi();
}

function updateCityList() {
    const list = $('#cityList');
    if (!list) return;
    list.innerHTML = state.stations
        .map(s => `<option value="${esc(s.name)}">${esc(s.league)}</option>`)
        .join('');
}

/* ================= 顶部 KPI 统计条（③） ================= */

function renderKpi() {
    const stations = state.stations || [];
    const counts = { '极高': 0, '高': 0, '较高': 0, '较低': 0, '低': 0 };
    let sumRisk = 0, sumTemp = 0, top = null;

    stations.forEach(s => {
        if (counts[s.level] !== undefined) counts[s.level]++;
        sumRisk += s.risk;
        sumTemp += s.temp;
        if (!top || s.risk > top.risk) top = s;
    });

    $('#kpiChips').innerHTML = ['极高', '高', '较高', '较低', '低'].map(lv => {
        const cls = LEVEL_CLASS[lv] || 'normal';
        return `<span class="kpi-chip ${cls}"><i></i>${lv} <b>${counts[lv]}</b></span>`;
    }).join('');

    $('#kpiMax').textContent = top ? top.risk.toFixed(1) : '--';
    $('#kpiMaxName').textContent = top ? `（${top.name}）` : '';
    $('#kpiAvg').textContent = stations.length ? (sumRisk / stations.length).toFixed(1) : '--';
    $('#kpiTemp').textContent = stations.length ? (sumTemp / stations.length).toFixed(1) + ' ℃' : '--';
}

function renderStationPanel() {
    const box = $('#panelStations');
    box.innerHTML = '';

    const tools = document.createElement('div');
    tools.className = 'station-tools';
    tools.innerHTML = `
      <span class="panel-hint">按当前时次火险从高到低 · 点击定位</span>
      <button class="mini-btn add" id="addStationBtn">＋ 新增站点</button>`;
    box.appendChild(tools);
    tools.querySelector('#addStationBtn').addEventListener('click', () => openStationModal(null));

    state.stations.forEach((st, idx) => {
        const cls = LEVEL_CLASS[st.level] || 'normal';
        const row = document.createElement('div');
        row.className = 'station-row';
        row.innerHTML = `
          <button class="station-main" title="定位到该站点">
            <span class="rank">${idx + 1}</span>
            <div>
              <div class="station-name">${esc(st.name)}</div>
              <div class="station-league">${esc(st.league)} · ${esc(st.landcoverName || '')} · ${st.temp.toFixed(1)}℃</div>
            </div>
          </button>
          <div class="station-right">
            <span class="badge ${cls}">${esc(st.level)} ${st.risk.toFixed(0)}</span>
            <span class="row-ops">
              <button class="op-btn edit" title="编辑站点">✎</button>
              <button class="op-btn del" title="删除站点">✕</button>
            </span>
          </div>`;

        row.querySelector('.station-main').addEventListener('click', () => focusStation(st));
        row.querySelector('.edit').addEventListener('click', () => openStationModal(st));
        row.querySelector('.del').addEventListener('click', () => deleteStation(st));
        box.appendChild(row);
    });
}

/* ================= 警报 ================= */

async function loadAlerts() {
    const res = await fetch('/api/alerts');
    const data = await res.json();
    state.alerts = data.alerts;
    renderAlertPanel();
}

function renderAlertPanel() {
    const box = $('#panelAlerts');
    box.innerHTML = '';

    // ④ 预警等级筛选：先更新筛选按钮上的数量
    const counts = { all: state.alerts.length, '极高': 0, '高': 0, '较高': 0 };
    state.alerts.forEach(a => { if (counts[a.level] !== undefined) counts[a.level]++; });
    document.querySelectorAll('#alertFilter .filter-chip').forEach(chip => {
        const lv = chip.dataset.level;
        const label = lv === 'all' ? '全部' : lv;
        chip.textContent = `${label} ${counts[lv] || 0}`;
        chip.classList.toggle('active', lv === state.alertFilter);
    });

    const list = state.alertFilter === 'all'
        ? state.alerts
        : state.alerts.filter(a => a.level === state.alertFilter);

    if (!list.length) {
        box.innerHTML = `<p class="empty">${state.alertFilter === 'all' ? '当前没有火险警报' : '该等级下没有预警'}</p>`;
        return;
    }

    list.forEach(a => {
        const cls = LEVEL_CLASS[a.level] || 'normal';
        const status = a.status || '待会商';
        const next = NEXT_STATUS[status];
        const signalCls = SIGNAL_CLASS[a.signal] || '';
        const card = document.createElement('div');
        card.className = `alert-card ${cls}${status === '已确认' ? ' acked' : ''}`;
        card.innerHTML = `
          <div class="alert-head">
            <div>
              <span class="alert-name">${esc(a.name)}</span>
              <span class="alert-league">${esc(a.league)}</span>
            </div>
            <div class="alert-tags">
              ${a.signal ? `<span class="signal ${signalCls}">${esc(a.signal)}预警</span>` : ''}
              <span class="badge ${cls}">${esc(a.level)}</span>
            </div>
          </div>
          <div class="alert-meta">火险指数 <b>${a.risk.toFixed(1)}</b> · 峰值 ${esc(a.timeLabel)}</div>
          <div class="alert-msg">${esc(a.message)}</div>
          <div class="alert-status">预警流程：<span class="status-pill">${esc(status)}</span></div>
          <div class="alert-actions">
            <button class="mini-btn locate">地图定位</button>
            <button class="mini-btn ack" ${next ? '' : 'disabled'}>${next ? next[0] : '已确认'}</button>
          </div>`;

        card.querySelector('.locate').addEventListener('click', () => {
            focusStation({ id: a.stationId, lat: a.lat, lng: a.lng });
        });
        card.querySelector('.ack').addEventListener('click', () => advanceAlert(a));
        box.appendChild(card);
    });
}

function initAlertFilter() {
    document.querySelectorAll('#alertFilter .filter-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            state.alertFilter = chip.dataset.level;
            renderAlertPanel();
        });
    });
}

async function advanceAlert(alert) {
    try {
        const data = await api(`/api/alerts/${alert.id}/advance`, { method: 'POST' });
        alert.status = data.status;
        alert.acked = (data.status === '已确认');
        renderAlertPanel();
        showToast(`「${alert.name}」预警 → ${data.status}`);
    } catch (err) {
        console.warn('advance failed:', err.message);
    }
}

/* ================= 图层栏 / 图例 ================= */

function initLayerBar(meta) {
    const bar = $('#layerBar');
    meta.layers.forEach(layer => {
        const btn = document.createElement('button');
        btn.className = 'layer-btn' + (layer.id === state.layerId ? ' active' : '');
        btn.dataset.layer = layer.id;
        btn.title = layer.name;
        btn.innerHTML = `
          <img src="${LAYER_ICON[layer.id]}" alt="">
          <span>${esc(layer.name)}</span>`;
        btn.addEventListener('click', () => setLayer(layer.id));
        bar.appendChild(btn);
    });

    // 河网是矢量叠加层，不参与"格点图层"的单选，单独做一个开关
    const divider = document.createElement('div');
    divider.className = 'layer-divider';
    bar.appendChild(divider);

    const riverBtn = document.createElement('button');
    riverBtn.className = 'layer-btn toggle';
    riverBtn.id = 'riverToggle';
    riverBtn.title = '叠加河网（Natural Earth 1:10m 河流中心线）';
    riverBtn.innerHTML = `<img src="icon/river.svg" alt=""><span>河网</span>`;
    riverBtn.addEventListener('click', toggleRivers);
    bar.appendChild(riverBtn);

    // 动效开关（风场流线 / 火势蔓延 / 降水粒子 / 时次平滑过渡）
    const animBtn = document.createElement('button');
    animBtn.className = 'layer-btn toggle active';
    animBtn.id = 'animToggle';
    animBtn.title = '地图动效开关：风场流线 · 火势蔓延 · 降水粒子 · 时次平滑过渡';
    animBtn.innerHTML = `<span class="anim-ico">✦</span><span>动效</span>`;
    animBtn.addEventListener('click', toggleAnim);
    bar.appendChild(animBtn);
}

/* ================= 河网图层（矢量，可叠在任意格点图层之上） ================= */

let riverData = null;      // data/rivers.json 缓存
let riverLayer = null;     // L.GeoJSON 实例

// 河流等级（Natural Earth scalerank，1 最大 ~ 9 最小）→ 线宽
const riverWeight = (rank) => (rank <= 4 ? 2.6 : rank <= 6 ? 2.0 : rank <= 8 ? 1.5 : 1.1);

async function toggleRivers() {
    const btn = $('#riverToggle');
    if (state.riversOn) {
        if (riverLayer) state.map.removeLayer(riverLayer);
        state.riversOn = false;
        btn.classList.remove('active');
        return;
    }
    if (!riverData) {
        try {
            riverData = await fetch('data/rivers.json').then(r => r.json());
        } catch (err) {
            console.warn('rivers load failed:', err.message);
            showToast('河网数据加载失败');
            return;
        }
    }
    if (!riverLayer) {
        riverLayer = L.geoJSON(riverData, {
            pane: 'riverPane',
            style: f => ({
                color: '#5cc8ff',
                weight: riverWeight(f.properties.rank || 9),
                opacity: 0.9,
                lineCap: 'round',
                lineJoin: 'round',
                className: 'river-flow',
            }),
            onEachFeature: (f, layer) => {
                layer.bindTooltip(f.properties.name, {
                    sticky: true, direction: 'top', offset: [0, -4], className: 'river-tip'
                });
            },
        });
    }
    riverLayer.addTo(state.map);
    state.riversOn = true;
    btn.classList.add('active');
}

function setLayer(layerId) {
    if (layerId === state.layerId) return;
    state.layerId = layerId;
    document.querySelectorAll('.layer-btn[data-layer]').forEach(b => {
        b.classList.toggle('active', b.dataset.layer === layerId);
    });
    updateLegend();
    loadField();
}

function updateLegend() {
    const def = state.layerDefs.get(state.layerId);
    if (!def) return;

    $('#legendName').textContent = def.name;
    $('#legendUnit').textContent = def.unit ? `(${def.unit})` : '';
    updateLegendAnim();

    if (def.categorical) {
        $('#legendBar').style.display = 'none';
        document.querySelector('.legend-ticks').style.display = 'none';
        const cats = $('#legendCats');
        cats.classList.remove('hidden');
        cats.innerHTML = (def.categories || []).map(c =>
            `<span class="legend-cat"><i style="background:${c.color}"></i>${esc(c.name)}</span>`).join('');
        return;
    }

    $('#legendBar').style.display = '';
    document.querySelector('.legend-ticks').style.display = '';
    $('#legendCats').classList.add('hidden');

    const grad = def.stops.map(s => `${s.color} ${(s.t * 100).toFixed(0)}%`).join(', ');
    $('#legendBar').style.background = `linear-gradient(90deg, ${grad})`;
    $('#legendMin').textContent = def.min;
    $('#legendMax').textContent = def.max;
}

// 图例下方的一行动效提示（告诉用户当前图层在播什么动画）
function updateLegendAnim() {
    const el = $('#legendAnim');
    if (!el) return;
    if (!state.animOn) {
        el.textContent = '⏸ 动效已暂停';
        el.classList.add('off');
        return;
    }
    const label = {
        wind: '流线粒子 + 风向箭头 + 沙尘',
        fire: '火星蔓延 + 等值线 + 极高火险呼吸',
        rain: '雨丝粒子 + 雨区扫描 + 闪电',
        temp: '温度等值线流动 + 数值标注',
        humidity: '湿度等值线流动 + 数值标注',
        veg: '植被等值线流动 + 数值标注',
    }[state.layerId];
    if (state.layerId === 'landcover') {
        el.textContent = '';
    } else if (label) {
        el.textContent = '● ' + label;
        el.classList.remove('off');
    } else {
        el.textContent = '● 时次切换平滑过渡';
        el.classList.remove('off');
    }
}

/* ================= 时间轴 ================= */

function initTimeline(meta) {
    const slider = $('#timeSlider');
    slider.max = meta.steps - 1;
    slider.value = 0;

    $('#timeStart').textContent = meta.times[0];
    $('#timeEnd').textContent = meta.times[meta.times.length - 1];

    slider.addEventListener('input', () => {
        stopPlay();
        setTime(parseInt(slider.value, 10));
    });
    $('#playBtn').addEventListener('click', () => {
        if (state.playing) stopPlay();
        else startPlay();
    });
}

function applyTimeLabel(t) {
    const label = state.meta.times[t];
    $('#timeNow').textContent = label;
    $('#currentTimePill').textContent = '预报时间 · ' + label;
}

function setTime(t) {
    state.t = t;
    $('#timeSlider').value = t;
    applyTimeLabel(t);
    loadField();
    loadStations();
}

function startPlay() {
    state.playing = true;
    $('#playBtn').textContent = '⏸';
    state.timer = setInterval(() => {
        const next = (state.t + 1) % state.meta.steps;
        setTime(next);
    }, 800);
}

function stopPlay() {
    state.playing = false;
    clearInterval(state.timer);
    state.timer = null;
    $('#playBtn').textContent = '▶';
}

/* ================= 侧栏 Tab ================= */

function initTabs() {
    const panels = { alerts: '#panelAlerts', stations: '#panelStations', hotspots: '#panelHotspots', fires: '#panelFirePoints' };
    document.querySelectorAll('.tab').forEach(tab => {
        tab.addEventListener('click', () => {
            const name = tab.dataset.tab;
            document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
            Object.keys(panels).forEach(key => {
                const el = $(panels[key]);
                if (el) el.classList.toggle('hidden', key !== name);
            });
            $('#alertFilter').classList.toggle('hidden', name !== 'alerts');
        });
    });
}

/* ================= 历史常起火点 ================= */

async function loadHotspots() {
    try {
        const res = await fetch('/api/hotspots');
        const data = await res.json();
        state.hotspots = data.hotspots || [];
    } catch (err) {
        console.warn('hotspots load failed:', err.message);
        return;
    }
    updateHotspotMarkers();
    renderHotspotPanel();
}

function hotspotPopup(h) {
    return `
      <div class="pop">
        <div class="pop-head">
          <b>${esc(h.name)}</b>
          <span class="badge extreme">历史火点</span>
        </div>
        <div class="pop-sub">${esc(h.league)}</div>
        <div class="pop-grid">
          <div><span>历史火情</span><b>${h.count} 次</b></div>
          <div><span>主要成因</span><b>${esc(h.cause)}</b></div>
        </div>
        <div class="hotspot-note">${esc(h.note)}</div>
        <button class="mini-btn sim-btn" data-lat="${h.lat}" data-lng="${h.lng}" data-name="${esc(h.name)}">🔥 火势蔓延模拟</button>
      </div>`;
}

function updateHotspotMarkers() {
    state.hotspotMarkers.forEach(m => state.map.removeLayer(m));
    state.hotspotMarkers.clear();

    state.hotspots.forEach(h => {
        const icon = L.divIcon({
            className: 'hotspot-icon',
            html: '🔥',
            iconSize: [24, 24],
            iconAnchor: [12, 12],
        });
        const marker = L.marker([h.lat, h.lng], { icon, zIndexOffset: 500 }).addTo(state.map);
        marker.bindPopup(hotspotPopup(h), { closeButton: true, autoPan: true });
        state.hotspotMarkers.set(h.id, marker);
    });
}

function renderHotspotPanel() {
    const box = $('#panelHotspots');
    if (!box) return;
    box.innerHTML = '';

    const hint = document.createElement('div');
    hint.className = 'panel-hint';
    hint.textContent = '内蒙古历史常起火区域（近 20 年示意统计）· 点击定位';
    box.appendChild(hint);

    state.hotspots.forEach(h => {
        const row = document.createElement('button');
        row.className = 'station-row hotspot-row';
        row.innerHTML = `
          <div class="station-main">
            <span class="hotspot-emoji">🔥</span>
            <div>
              <div class="station-name">${esc(h.name)}</div>
              <div class="station-league">${esc(h.league)} · ${esc(h.cause)}</div>
            </div>
          </div>
          <span class="badge extreme">${h.count} 次</span>`;
        row.addEventListener('click', () => {
            state.map.flyTo([h.lat, h.lng], 7, { duration: 0.8 });
            const marker = state.hotspotMarkers.get(h.id);
            if (marker) marker.openPopup();
        });
        box.appendChild(row);
    });
}

/* ================= 卫星火点（含蒙古国境外火） ================= */

async function loadFirePoints() {
    try {
        const res = await fetch('/api/fire-points');
        const data = await res.json();
        state.fires = data.fires || [];
    } catch (err) {
        console.warn('fire points load failed:', err.message);
        return;
    }
    updateFirePointMarkers();
    renderFirePointPanel();
}

function firePointPopup(f) {
    const isCross = f.kind === '境外';
    return `
      <div class="pop">
        <div class="pop-head">
          <b>${esc(f.name)}</b>
          <span class="badge ${isCross ? 'extreme' : 'high'}">${esc(f.kind)}火点</span>
        </div>
        <div class="pop-sub">${esc(f.source)} 卫星 · 过境 ${esc(f.time)}</div>
        <div class="pop-grid">
          <div><span>置信度</span><b>${esc(f.confidence)}</b></div>
          <div><span>亮温</span><b>${f.brightness.toFixed(1)} K</b></div>
          <div><span>经度</span><b>${f.lng.toFixed(2)}°E</b></div>
          <div><span>纬度</span><b>${f.lat.toFixed(2)}°N</b></div>
        </div>
        ${isCross ? '<div class="hotspot-note">境外火点（蒙古国境内，距边境 ≤150km 跨境监测区）：需关注是否蔓延入境。</div>' : ''}
        <button class="mini-btn sim-btn" data-lat="${f.lat}" data-lng="${f.lng}" data-name="${esc(f.name)}">🔥 火势蔓延模拟</button>
      </div>`;
}

function updateFirePointMarkers() {
    state.fireMarkers.forEach(m => state.map.removeLayer(m));
    state.fireMarkers.clear();

    state.fires.forEach(f => {
        const isCross = f.kind === '境外';
        const marker = L.circleMarker([f.lat, f.lng], {
            radius: isCross ? 7 : 6,
            color: '#fff',
            weight: 1.5,
            fillColor: isCross ? '#a855f7' : '#ff5a1f',
            fillOpacity: 0.95,
            className: 'fire-marker',
        }).addTo(state.map);
        marker.bindPopup(firePointPopup(f), { closeButton: true, autoPan: true });
        state.fireMarkers.set(f.id, marker);
    });
}

function renderFirePointPanel() {
    const box = $('#panelFirePoints');
    if (!box) return;
    box.innerHTML = '';

    const hint = document.createElement('div');
    hint.className = 'panel-hint';
    hint.textContent = '风云三号/四号模拟热源点 · 含蒙古国跨境境外火（紫色）· 点击定位';
    box.appendChild(hint);

    state.fires.forEach(f => {
        const isCross = f.kind === '境外';
        const row = document.createElement('button');
        row.className = 'station-row hotspot-row';
        row.innerHTML = `
          <div class="station-main">
            <span class="fire-dot ${isCross ? 'cross' : ''}"></span>
            <div>
              <div class="station-name">${esc(f.name)}</div>
              <div class="station-league">${esc(f.kind)} · ${esc(f.source)} · 置信度${esc(f.confidence)} · ${esc(f.time)}</div>
            </div>
          </div>
          <span class="badge ${isCross ? 'extreme' : 'high'}">${esc(f.kind)}</span>`;
        row.addEventListener('click', () => {
            state.map.flyTo([f.lat, f.lng], 7, { duration: 0.8 });
            const marker = state.fireMarkers.get(f.id);
            if (marker) marker.openPopup();
        });
        box.appendChild(row);
    });
}

/* ================= 登录 / 权限（⑨） ================= */

function initAuth() {
    $('#authBtn').addEventListener('click', () => {
        if (state.user) logout(); else showLogin('');
    });
    $('#loginForm').addEventListener('submit', submitLogin);
    $('#loginCancel').addEventListener('click', hideLogin);
    $('#loginModal').addEventListener('click', (e) => {
        if (e.target === e.currentTarget) hideLogin();
    });
    renderAuthUI();
}

function renderAuthUI() {
    const btn = $('#authBtn');
    if (state.user) {
        const role = state.user.role === 'admin' ? '管理员' : '只读';
        btn.textContent = `${state.user.username}（${role}）· 退出`;
        btn.classList.add('logged');
    } else {
        btn.textContent = '登录';
        btn.classList.remove('logged');
    }
}

function showLogin(message) {
    $('#loginError').textContent = message || '';
    $('#loginModal').classList.remove('hidden');
    $('#loginPass').focus();
}

function hideLogin() {
    $('#loginModal').classList.add('hidden');
}

async function submitLogin(e) {
    e.preventDefault();
    const username = $('#loginUser').value.trim();
    const password = $('#loginPass').value;
    try {
        const res = await fetch('/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '登录失败');

        state.token = data.token;
        localStorage.setItem('fire_token', data.token);
        state.user = { username: data.username, role: data.role };
        hideLogin();
        renderAuthUI();
        showToast(`欢迎，${data.username}（${data.role === 'admin' ? '管理员' : '只读'}）`);
    } catch (err) {
        $('#loginError').textContent = err.message || '登录失败';
    }
}

async function logout() {
    try { await fetch('/api/logout', { method: 'POST', headers: authHeaders() }); } catch (_) {}
    state.token = '';
    state.user = null;
    localStorage.removeItem('fire_token');
    renderAuthUI();
    showToast('已退出登录');
}

// 刷新页面后用 localStorage 里的 token 恢复登录状态
async function restoreSession() {
    if (!state.token) return;
    try {
        const res = await fetch('/api/me', { headers: authHeaders() });
        if (!res.ok) {
            state.token = '';
            localStorage.removeItem('fire_token');
            return;
        }
        const data = await res.json();
        state.user = data.user;
    } catch (_) {
        state.token = '';
    }
    renderAuthUI();
}

function requireAdminUI() {
    if (state.user && state.user.role === 'admin') return true;
    showLogin('该操作需要管理员登录（演示账号 admin / admin123）');
    return false;
}

/* ================= 站点增删改（⑥） ================= */

function initStationForm() {
    $('#stationForm').addEventListener('submit', submitStation);
    $('#stationCancel').addEventListener('click', () => $('#stationModal').classList.add('hidden'));
    $('#stationModal').addEventListener('click', (e) => {
        if (e.target === e.currentTarget) $('#stationModal').classList.add('hidden');
    });
}

function openStationModal(st) {
    if (!requireAdminUI()) return;

    $('#stationModalTitle').textContent = st ? '编辑监测站' : '新增监测站';
    $('#stationId').value = st ? st.id : '';
    $('#stName').value = st ? st.name : '';
    $('#stLeague').value = st ? st.league : '';
    $('#stLat').value = st ? st.lat : 43.0;
    $('#stLng').value = st ? st.lng : 113.0;
    $('#stationError').textContent = '';
    $('#stationModal').classList.remove('hidden');
    $('#stName').focus();
}

async function submitStation(e) {
    e.preventDefault();
    const id = $('#stationId').value;
    const body = {
        name: $('#stName').value.trim(),
        league: $('#stLeague').value.trim(),
        lat: parseFloat($('#stLat').value),
        lng: parseFloat($('#stLng').value),
    };
    try {
        if (id) {
            await api('/api/stations/' + id, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
        } else {
            await api('/api/stations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
        }
        $('#stationModal').classList.add('hidden');
        afterStationChange(id ? '站点已更新，读数已重算' : '站点已新增，读数已重算');
    } catch (err) {
        $('#stationError').textContent = err.message || '保存失败';
    }
}

async function deleteStation(st) {
    if (!requireAdminUI()) return;
    if (!confirm(`确定删除站点「${st.name}」？\n它的 24 个时次读数和相关预警会一起删除。`)) return;

    try {
        await api('/api/stations/' + st.id, { method: 'DELETE' });
        afterStationChange(`已删除站点「${st.name}」`);
    } catch (err) {
        showToast('删除失败：' + (err.message || ''));
    }
}

function afterStationChange(message) {
    state.stationCache.clear();
    state.historyCache.clear();
    loadStations();
    loadAlerts();
    showToast(message);
}

/* ================= 城市搜索（②） ================= */

function initSearch() {
    const input = $('#citySearch');
    input.addEventListener('change', () => {
        const q = input.value.trim();
        if (!q) return;

        const st = state.stations.find(s => s.name === q)
                || state.stations.find(s => s.league === q)
                || state.stations.find(s => s.name.includes(q) || s.league.includes(q));

        if (st) {
            focusStation(st);
            input.value = st.name;
        } else {
            showToast(`没有找到与「${q}」相关的站点`);
        }
    });
}

/* ================= 导出 CSV（⑦） ================= */

function initExport() {
    $('#exportBtn').addEventListener('click', () => {
        window.location.href = `/api/export/csv?t=${state.t}`;
        showToast('正在导出当前时次 CSV…');
    });
}

/* ================= 实时模拟（⑩） ================= */

function initLive() {
    const poll = async () => {
        try {
            const data = await api('/api/live', {}, true);

            if (state.liveTick === 0) {          // 首次只记下当前 tick，不触发刷新
                state.liveTick = data.tick;
                $('#liveTick').textContent = data.tick;
                return;
            }
            if (data.tick === state.liveTick) return;

            state.liveTick = data.tick;
            $('#liveTick').textContent = data.tick;

            const pill = $('#livePill');
            pill.classList.remove('pulse');
            void pill.offsetWidth;                // 重启高亮动画
            pill.classList.add('pulse');
            setTimeout(() => pill.classList.remove('pulse'), 1200);

            if (state.t === 0) {                  // 只有看最新时次时才刷新数据
                state.stationCache.delete(0);
                state.historyCache.clear();
                loadStations();
                loadAlerts();
            }
        } catch (_) { /* 服务端暂时不可用就跳过这次轮询 */ }
    };
    poll();
    setInterval(poll, 5000);
}

/* ================= 启动 ================= */

boot().catch(err => {
    console.error(err);
    document.body.insertAdjacentHTML('beforeend',
        '<div class="boot-error glass">无法连接后端服务，请先启动 backend/server.exe，再刷新页面。</div>');
});
