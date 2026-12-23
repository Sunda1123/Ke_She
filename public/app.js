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

    layerDefs: new Map(),       // id -> 图层定义（来自 /api/meta）
    colorStops: new Map(),      // id -> [[t, [r,g,b]], ...]
};

const $ = (sel) => document.querySelector(sel);

// 后端返回中文等级，这里映射成 CSS class 和标记颜色
const LEVEL_CLASS = { '极高': 'extreme', '较高': 'high', '关注': 'watch', '正常': 'normal' };
const RISK_COLOR  = { '极高': '#ef4444', '较高': '#fb923c', '关注': '#facc15', '正常': '#22c55e' };

const LAYER_ICON = {
    temp: 'icon/ico-temperature-white.png',
    humidity: 'icon/ico-humidity-white.png',
    wind: 'icon/ico-wind-white.png',
    rain: 'icon/ico-rain-white.png',
    veg: 'icon/leaf.svg',
    fire: 'icon/fire.svg',
};

const esc = (s) => String(s)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

/* ================= 启动 ================= */

async function boot() {
    const res = await fetch('/api/meta');
    if (!res.ok) throw new Error('GET /api/meta -> ' + res.status);
    const meta = await res.json();
    state.meta = meta;

    initLayerDefs(meta);
    initMap(meta);
    initLayerBar(meta);
    initTimeline(meta);
    initTabs();

    updateLegend();
    applyTimeLabel(0);

    await Promise.all([loadField(), loadStations(), loadAlerts()]);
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

function initMap(meta) {
    const [south, west, north, east] = meta.bbox;

    const map = L.map('map', {
        zoomControl: false,
        minZoom: 4,
        maxZoom: 10,
        zoomSnap: 0.25,
    }).setView([43.3, 111.5], 5);
    state.map = map;

    L.control.zoom({ position: 'bottomright' }).addTo(map);

    // 卫星底图（Esri World Imagery，无任何文字标注）。
    // 原来的深灰底图自带英文地名（MONGOLIA / Yellow Sea…），中文地名改为本地 GeoJSON 自己画（见 initChineseLabels）
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 16,
        className: 'basemap-sat',
        attribution: 'Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics'
    }).addTo(map);

    // 图层夹层（从下到上）：底图 tilePane(200) → 数据色斑 fieldPane(350) → 省界 borderPane(370) → 中文地名 labelPane(380) → 站点 overlayPane(400)
    map.createPane('fieldPane');
    map.getPane('fieldPane').style.zIndex = 350;
    map.getPane('fieldPane').style.pointerEvents = 'none';

    map.createPane('borderPane');
    map.getPane('borderPane').style.zIndex = 370;
    map.getPane('borderPane').style.pointerEvents = 'none';

    map.createPane('labelPane');
    map.getPane('labelPane').style.zIndex = 380;
    map.getPane('labelPane').style.pointerEvents = 'none';

    initChineseLabels(map);

    // 内蒙古自治区边界（本地 GeoJSON，不依赖网络）
    fetch('data/neimenggu.json')
        .then(r => r.json())
        .then(geo => {
            L.geoJSON(geo, {
                pane: 'borderPane',
                interactive: false,
                style: {
                    color: '#7dd3fc',
                    weight: 1.5,
                    opacity: 0.85,
                    fill: false
                }
            }).addTo(map);
        })
        .catch(err => console.warn('boundary load failed:', err));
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

// 省名用 china_provinces.json（全国省级边界），市名用 neimenggu_cities.json（内蒙古 12 盟市）
// 视野拉远时显示省名，放大到内蒙古里面后换成盟市名
async function initChineseLabels(map) {
    const provinceLabels = [];
    const cityLabels = [];

    const pickPoint = (props) => {
        if (Array.isArray(props.centroid) && props.centroid.length === 2) return props.centroid;
        if (Array.isArray(props.center) && props.center.length === 2) return props.center;
        return null;
    };

    try {
        const geo = await fetch('data/china_provinces.json').then(r => r.json());
        // 全国省级边框（细线，给内蒙古一个地理参照）
        L.geoJSON(geo, {
            pane: 'borderPane',
            interactive: false,
            style: {
                color: '#8fb8e0',
                weight: 1,
                opacity: 0.28,
                fill: false
            }
        }).addTo(map);

        geo.features.forEach(f => {
            const p = f.properties || {};
            const pt = pickPoint(p);
            if (!p.name || !pt) return;
            provinceLabels.push(addMapLabel(map, [pt[1], pt[0]], shortPlaceName(p.name), 'province'));
        });
    } catch (err) {
        console.warn('province labels load failed:', err);
    }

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
        provinceLabels.forEach(t => {
            const el = t.getElement();
            if (el) el.style.display = showCity ? 'none' : '';
        });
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

// 把一张网格渲染成带透明度的 PNG（dataURL）
function fieldDataUrl(grid, layerDef, stops) {
    const { rows, cols, values } = grid;
    const w = cols * FIELD_SCALE;
    const h = rows * FIELD_SCALE;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(w, h);
    const data = img.data;

    const min = layerDef.min;
    const max = layerDef.max;
    const baseAlpha = Math.round(layerDef.opacity * 255);

    for (let y = 0; y < h; y++) {
        // 图片顶边 = 北边，所以网格行号要上下翻转（网格第 0 行在最南）
        const gy = (rows - 1) - ((y + 0.5) / FIELD_SCALE - 0.5);
        const fr = Math.max(0, Math.min(rows - 1, gy));

        for (let x = 0; x < w; x++) {
            const fc = Math.max(0, Math.min(cols - 1, (x + 0.5) / FIELD_SCALE - 0.5));
            const v = sampleGrid(values, rows, cols, fr, fc);
            const t = Math.max(0, Math.min(1, (v - min) / (max - min)));
            const [r, g, b] = colorAt(stops, t);

            let a = baseAlpha;
            if (layerDef.id === 'rain') {
                // 降水：0mm 的地方几乎透明，越下越大越显眼
                a = Math.round(baseAlpha * Math.min(1, 0.08 + t * 1.15));
            }

            const o = (y * w + x) * 4;
            data[o] = r;
            data[o + 1] = g;
            data[o + 2] = b;
            data[o + 3] = a;
        }
    }

    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL('image/png');
}

async function loadField() {
    const layerId = state.layerId;
    const t = state.t;
    const key = layerId + ':' + t;
    const seq = ++state.fieldSeq;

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
    const url = fieldDataUrl(grid, layerDef, stops);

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
        </div>
      </div>`;
}

function updateMarkers() {
    state.stations.forEach(st => {
        let marker = state.markers.get(st.id);
        if (!marker) {
            marker = L.circleMarker([st.lat, st.lng], {
                radius: 7,
                color: '#ffffff',
                weight: 1.5,
                fillOpacity: 0.95,
            }).addTo(state.map);
            state.markers.set(st.id, marker);
        }
        marker.setStyle({ fillColor: RISK_COLOR[st.level] || '#22c55e' });
        marker.bindPopup(stationPopup(st), { closeButton: true, autoPan: true });
    });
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
}

function renderStationPanel() {
    const box = $('#panelStations');
    box.innerHTML = '';

    const hint = document.createElement('div');
    hint.className = 'panel-hint';
    hint.textContent = '按当前时次火险指数从高到低排序 · 点击定位';
    box.appendChild(hint);

    state.stations.forEach((st, idx) => {
        const cls = LEVEL_CLASS[st.level] || 'normal';
        const row = document.createElement('button');
        row.className = 'station-row';
        row.innerHTML = `
          <div class="station-main">
            <span class="rank">${idx + 1}</span>
            <div>
              <div class="station-name">${esc(st.name)}</div>
              <div class="station-league">${esc(st.league)} · ${st.temp.toFixed(1)}℃</div>
            </div>
          </div>
          <span class="badge ${cls}">${esc(st.level)} ${st.risk.toFixed(0)}</span>`;
        row.addEventListener('click', () => focusStation(st));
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

    if (!state.alerts.length) {
        box.innerHTML = '<p class="empty">当前没有火险警报</p>';
        return;
    }

    state.alerts.forEach(a => {
        const cls = LEVEL_CLASS[a.level] || 'normal';
        const card = document.createElement('div');
        card.className = `alert-card ${cls}${a.acked ? ' acked' : ''}`;
        card.innerHTML = `
          <div class="alert-head">
            <div>
              <span class="alert-name">${esc(a.name)}</span>
              <span class="alert-league">${esc(a.league)}</span>
            </div>
            <span class="badge ${cls}">${esc(a.level)}</span>
          </div>
          <div class="alert-meta">最高火险指数 <b>${a.risk.toFixed(1)}</b> · 峰值 ${esc(a.timeLabel)}</div>
          <div class="alert-msg">${esc(a.message)}</div>
          <div class="alert-actions">
            <button class="mini-btn locate">地图定位</button>
            <button class="mini-btn ack" ${a.acked ? 'disabled' : ''}>${a.acked ? '已确认处理' : '确认已处理'}</button>
          </div>`;

        card.querySelector('.locate').addEventListener('click', () => {
            focusStation({ id: a.stationId, lat: a.lat, lng: a.lng });
        });
        card.querySelector('.ack').addEventListener('click', () => ackAlert(a));
        box.appendChild(card);
    });
}

async function ackAlert(alert) {
    try {
        const res = await fetch(`/api/alerts/${alert.id}/ack`, { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
            alert.acked = true;         // 只改本地对象，再重画一遍面板
            renderAlertPanel();
        }
    } catch (err) {
        console.error('ack failed:', err);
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
}

function setLayer(layerId) {
    if (layerId === state.layerId) return;
    state.layerId = layerId;
    document.querySelectorAll('.layer-btn').forEach(b => {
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
    document.querySelectorAll('.tab').forEach(tab => {
        tab.addEventListener('click', () => {
            const name = tab.dataset.tab;
            document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
            $('#panelAlerts').classList.toggle('hidden', name !== 'alerts');
            $('#panelStations').classList.toggle('hidden', name !== 'stations');
        });
    });
}

/* ================= 启动 ================= */

boot().catch(err => {
    console.error(err);
    document.body.insertAdjacentHTML('beforeend',
        '<div class="boot-error glass">无法连接后端服务，请先启动 backend/server.exe，再刷新页面。</div>');
});
