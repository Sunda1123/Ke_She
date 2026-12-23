# 内蒙古森林草原火灾气象预警平台

> WebGIS 数字孪生课设：**C++ 后端 + SQLite 数据库 + 原生 JS 前端 + Leaflet 地图**，界面风格参考 Ventusky（时间轴、图层切换、色带图例）。

![tech](https://img.shields.io/badge/C%2B%2B17-httplib%20%2B%20SQLite-blue) ![front](https://img.shields.io/badge/Frontend-Vanilla%20JS%20%2B%20Leaflet-green)

---

## 一、它是什么

一张全屏的内蒙古地图，上面叠着 6 层气象/火险色斑图，可以：

- **切换 6 个图层**：温度、相对湿度、风速、植被覆盖度、降水量（3 小时）、火险指数
- **拖动 / 播放时间轴**：24 个时次（每 3 小时一帧，共 72 小时预报）
- **看站点**：16 个盟市监测站，圆点颜色 = 火险等级；点击站点弹出 5 项要素 + 火险指数
- **看预警**：右侧列出未来 72 小时火险峰值达到「关注」及以上的站点；点「确认已处理」会把状态**写进 SQLite 数据库**
- **图例**：左下角实时显示当前图层的色带、单位和数值范围

> ⚠️ 数据是后端**模拟生成**的合成数据（不接真实气象台），用于演示系统流程与可视化效果。

---

## 二、怎么运行

```bat
cd E:\VSCODE\Ke_She2\backend
build.bat          :: 第一次会先编译 sqlite3.c（约 1 分钟），之后很快
server.exe         :: 启动后端（控制台保持打开）
```

然后浏览器打开 **http://localhost:8080** 即可。

- 数据库文件自动生成在 `data/fire.db`；每天第一次启动会自动重新生成当天数据
- 关闭服务：在控制台按 `Ctrl+C` 或直接关掉窗口
- 想重置数据：停掉服务，删掉 `data\fire.db`，再启动 `server.exe`

---

## 三、目录结构

```
Ke_She2/
├── backend/                 C++ 后端
│   ├── main.cpp             路由（/api/*）+ 静态文件托管 + 图层/色谱定义
│   ├── gen.h / gen.cpp      模拟数据生成：网格 / 站点读数 / 警报 → 写入 SQLite
│   ├── risk.h               火险指数公式 + 等级阈值 + 网格双线性采样
│   ├── db.h / db.cpp        SQLite 的薄封装（exec / execParams / query）
│   ├── httplib.h            cpp-httplib（单头文件 HTTP 库）
│   ├── json.hpp             nlohmann/json
│   ├── sqlite3.c / sqlite3.h  SQLite 源码
│   └── build.bat            一键编译
├── public/                  前端（由 server.exe 直接托管）
│   ├── index.html           页面骨架
│   ├── style.css            深色毛玻璃大屏样式
│   ├── app.js               全部前端逻辑（地图 / 色斑 / 站点 / 预警 / 时间轴）
│   ├── data/neimenggu.json  内蒙古自治区边界 GeoJSON（本地，离线可用）
│   ├── data/china_provinces.json  全国省级边界 + 中文省名标注
│   ├── data/neimenggu_cities.json 内蒙古 12 盟市边界 + 中文市名标注
│   ├── icon/                图层图标（温度/湿度/风/降水 + leaf.svg / fire.svg）
│   └── vendor/leaflet/      Leaflet 1.9.4 本地库
├── data/fire.db             SQLite 数据库（运行时生成）
└── README.md
```

---

## 四、数据流

```
               浏览器（public/）
 ┌──────────────────────────────────────────────┐
 │ app.js                                       │
 │  ① fetch('/api/meta')    → 图层配置 + 时间轴  │
 │  ② fetch('/api/layers/fire?t=9') → 网格数值   │
 │       └→ canvas 逐像素：双线性插值 + 查色带    │
 │          → toDataURL() → Leaflet imageOverlay │
 │  ③ fetch('/api/stations?t=9') → 16 个站点读数 │
 │       └→ circleMarker 上色 + 弹窗 + 侧栏列表   │
 │  ④ fetch('/api/alerts') / POST .../ack → 预警 │
 └──────────────────────┬───────────────────────┘
                        │ HTTP + JSON
 ┌──────────────────────▼───────────────────────┐
 │ C++（cpp-httplib）                           │
 │   路由 → 拼接 SQL → SQLite 查询/更新 → 返回 JSON │
 └──────────────────────┬───────────────────────┘
                        │
                   data/fire.db
```

**数据从哪来**：首次启动（或跨天）时 `seedIfNeeded()` 生成：
- 6 个图层 × 24 时次 × 33×59 格点 → 存进 `grid_data`（每张网格是一个 JSON 数组文本）
- 16 个站点 × 24 时次读数（从网格按经纬度双线性采样）→ `station_readings`
- 每站 72 小时火险峰值 ≥ 50 → 一条警报进 `alerts`

---

## 五、API 一览（接口表）

| 方法 | URL | 作用 | 返回示例 |
|---|---|---|---|
| GET | `/api/meta` | 图层配置（名称/单位/范围/色带）、时间轴 | `{title, bbox, steps, times[], layers[]}` |
| GET | `/api/layers/{layer}?t=0` | 某图层某时次的 33×59 网格 | `{layer, t, rows, cols, values[]}` |
| GET | `/api/stations?t=0` | 某时次 16 个站点读数（按火险降序） | `{t, label, stations[]}` |
| GET | `/api/alerts` | 数据库中的火险警报 | `{alerts[]}` |
| POST | `/api/alerts/{id}/ack` | 确认已处理（写库） | `{ok:true, id}` |

`layer` 取值：`temp` / `humidity` / `wind` / `veg` / `rain` / `fire`；`t` 取值 0~23。

---

## 六、SQLite 表结构

| 表 | 字段 | 说明 |
|---|---|---|
| `meta` | key, value | `base_time`（第 0 时次的时间戳）、`seed_date`（第几天生成的数据） |
| `grid_data` | time_idx, layer, data | 每个时次每个图层一张网格（`data` 是 JSON 数组，33×59 共 1947 个数） |
| `stations` | id, name, league, lat, lng | 16 个监测站点（呼和浩特 / 包头 / 赤峰 …） |
| `station_readings` | time_idx, station_id, temp, humidity, wind, veg, rain, risk | 站点在某个时次的 5 项要素 + 火险指数 |
| `alerts` | id, time_idx, station_id, level, risk, message, acked | 警报；`acked` 由前端「确认已处理」按钮 UPDATE 成 1 |

> 看看数据：`SELECT * FROM alerts;` —— 用任意 SQLite 工具（如 DB Browser for SQLite）打开 `data/fire.db` 就能翻。

---

## 七、火险指数怎么算的（risk.h）

```
tN    = (温度 + 10) / 40        （-10~30℃ 归一化）
dry   = 1 - 湿度/100            （越干越高）
wN    = 风速 / 12               （0~12m/s 归一化）
vN    = 植被覆盖度 / 100         （燃料越多越高）

raw   = 0.25*tN + 0.22*dry + 0.18*wN + 0.15*vN + 0.20*(dry*wN)   // 干+风 有交互项
risk  = clamp((raw - 0.25) / 0.55, 0, 1) * 100
```

- 降水会给 `raw` 乘上 `(1 - 0.55 * 降水/20)`，所以下雨时火险明显下降
- 等级阈值：`≥75 极高` / `≥62 较高` / `≥50 关注` / 其余 `正常`
- 这是**教学用简化模型**；真实业务会用 FWI 等气象火险指数，但 5 个输入要素是一样的

---

## 八、代码阅读路线（建议按顺序看）

1. `backend/risk.h` —— 火险公式、等级、双线性采样（最短最核心，先看这个）
2. `backend/gen.cpp` —— 模拟数据怎么生成：`wave()` 平滑噪声 → 5 个要素 → `fire`；怎么写进 SQLite
3. `backend/db.h` / `db.cpp` —— SQLite 封装（RAII + `?` 占位符绑定）
4. `backend/main.cpp` —— 5 个 API 路由、`/api/meta` 里的图层与色谱定义、静态文件托管
5. `public/app.js`：
   - `state` 全局状态 → `boot()` 启动流程
   - `fieldDataUrl()`：把网格 → 双线性插值 → 查色带 → PNG（**这就是 Ventusky 色斑的简化版**）
   - `loadField()` / `loadStations()` / `loadAlerts()`：取数据并更新地图与侧栏
   - 时间轴 `startPlay/stopPlay/setTime`，图层切换 `setLayer`、图例 `updateLegend`
6. `public/style.css` —— 深色毛玻璃大屏样式（`--glass`、`backdrop-filter`、固定定位）
7. `public/index.html` —— 页面骨架（按 id 对应 app.js 里的 `$('...')`）

---

## 九、配色 / 底图说明

- 底图：Esri **World Imagery** 卫星影像（**无文字标注**，免密钥，需要联网），用 CSS `filter` 压暗成深色大屏风格（`.basemap-sat`）
- 中文地名：本地 GeoJSON 自己画（`china_provinces.json` 全国省级 + `neimenggu_cities.json` 内蒙古 12 盟市），视野拉远显示省名、放大到内蒙古后自动换成盟市名；原来的英文参考层已去掉
- 边界：本地 `public/data/neimenggu.json` 内蒙古轮廓（亮青色）；`china_provinces.json` 同时提供全国省级细线边框（不依赖网络）
- 即使断网：色斑场、站点圆点、省界、中文地名、侧栏、时间轴照样能跑，只是底图瓦片变灰

---

## 十、可以继续加的东西

- 接入真实数据源（替换 `gen.cpp` 里的生成函数即可，接口不用变）
- 站点详情加历史曲线（新增 `GET /api/stations/{id}/history`）
- 多用户登录 / 角色权限
- 导出预警报告（按当前时次导出 JSON/CSV）
- 风险图层的 WebGL 着色器版本（更丝滑的 Ventusky 效果）
