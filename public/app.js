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

    fieldOverlay: null,
    fieldSeq: 0,
    gridCache: new Map(),       // "layer:t" -> 网格 JSON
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

        // 视野对准内蒙古自治区（不再显示其他省份）；并限制不要拖太远
        if (state.clipRings.length) {
            const b = ringsBounds(state.clipRings);
            // 自治区以外压暗：外圈是一张大矩形，内蒙古的环当作"洞"（evenodd 填充规则）
            const pad = 12;
            const outer = [
                [b[0][0] - pad, b[0][1] - pad], [b[1][0] + pad, b[0][1] - pad],
                [b[1][0] + pad, b[1][1] + pad], [b[0][0] - pad, b[1][1] + pad],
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

// 把一张网格渲染成带透明度的 PNG（dataURL），并裁剪到内蒙古行政区内
function fieldDataUrl(grid, layerDef, stops) {
    const { rows, cols, values } = grid;
    const categorical = !!layerDef.categorical;
    // 土地覆被网格本身是 4 倍精细网格（132×236），再放大 2 倍就够平滑；其他图层照旧 4 倍
    const scale = categorical ? 2 : FIELD_SCALE;
    const w = cols * scale;
    const h = rows * scale;
    const [south, west, north, east] = state.meta.bbox;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(w, h);
    const data = img.data;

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
                const code = Math.round(values[rr * cols + cc]);
                const idx = Math.max(0, Math.min(catColors.length - 1, code));
                [r, g, b] = catColors[idx] || [128, 128, 128];
            } else {
                const v = sampleGrid(values, rows, cols, fr, fc);
                const t = Math.max(0, Math.min(1, (v - min) / (max - min)));
                [r, g, b] = colorAt(stops, t);
                if (layerDef.id === 'rain') {
                    // 降水：0mm 的地方几乎透明，越下越大越显眼
                    a = Math.round(baseAlpha * Math.min(1, 0.08 + t * 1.15));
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
    return canvas.toDataURL('image/png');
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

async function loadField() {
    const layerId = state.layerId;
    const t = state.t;
    const key = layerId + ':' + t;
    const seq = ++state.fieldSeq;

    let url;
    if (layerId === RAW_LAYER_ID) {
        try {
            url = await rawLandcoverDataUrl();
        } catch (err) {
            console.error('load raw landcover failed:', err.message);
            return;
        }
    } else {
        let grid = state.gridCache.get(key);
        if (!grid) {
            const res = await fetch(`/api/layers/${layerId}?t=${t}`);
            if (!res.ok) {
                console.error('load field failed:', layerId, t, res.status);
                return;
            }
            grid = await res.json();
            state.gridCache.set(key, grid);
        }
        if (seq !== state.fieldSeq) return;   // 期间又切了图层/时间 → 丢弃旧结果

        const layerDef = state.layerDefs.get(layerId);
        const stops = state.colorStops.get(layerId);
        url = fieldDataUrl(grid, layerDef, stops);
    }
    if (seq !== state.fieldSeq) return;

    if (state.fieldOverlay) {
        state.fieldOverlay.setUrl(url);
    } else {
        state.fieldOverlay = L.imageOverlay(url, fieldBounds(), {
            pane: 'fieldPane',
            opacity: 1,
            interactive: false,
        }).addTo(state.map);
    }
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
            }).addTo(state.map);
            marker.on('popupopen', () => loadStationChart(st.id));
            state.markers.set(st.id, marker);
        } else {
            marker.setLatLng([st.lat, st.lng]);   // 站点被编辑后坐标可能变了
        }
        marker.setStyle({ fillColor: RISK_COLOR[st.level] || '#22c55e' });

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
    drawRiskChart(canvas, hist.series.risk, hist.times, state.t);
}

// 用 canvas 画 24 个时次的火险指数折线（不依赖图表库）
function drawRiskChart(canvas, values, times, currentT) {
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

    // 当前时次的点
    if (currentT >= 0 && currentT < n) {
        ctx.beginPath();
        ctx.arc(x(currentT), y(values[currentT]), 3.5, 0, Math.PI * 2);
        ctx.fillStyle = '#facc15';
        ctx.fill();
        ctx.strokeStyle = '#0b1220';
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }

    // 峰值标注
    let peak = 0;
    for (let i = 1; i < n; i++) if (values[i] > values[peak]) peak = i;
    ctx.fillStyle = '#fca5a5';
    ctx.font = '10px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(`峰值 ${values[peak].toFixed(0)} @ ${times[peak].slice(6)}`,
                 Math.min(W - 30, Math.max(30, x(peak))), Math.max(10, y(values[peak]) - 6));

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
