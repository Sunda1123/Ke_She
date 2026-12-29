# 内蒙古森林草原火灾气象预警平台

> WebGIS 数字孪生课设：**C++ 后端 + SQLite 数据库 + 原生 JS 前端 + Leaflet 地图**，界面风格参考 Ventusky（时间轴、图层切换、色带图例）。

![tech](https://img.shields.io/badge/C%2B%2B17-httplib%20%2B%20SQLite-blue) ![front](https://img.shields.io/badge/Frontend-Vanilla%20JS%20%2B%20Leaflet-green)

---

## 一、它是什么

一张全屏的内蒙古地图，上面叠着 6 层气象/火险色斑图和 1 层土地覆被（共 7 个可切换图层），可以：

- **只显示内蒙古自治区**：只画内蒙古边界与 12 个盟市中文地名，不再显示其他省份边界/省名；视野自动对准内蒙古
- **色斑裁剪到内蒙古边界**：温度等 6 层色斑只画在内蒙古行政区内（边界外透明），不再是一个矩形
- **切换 7 个图层**：温度、相对湿度、风速、植被覆盖度、降水量（3 小时）、火险指数、**土地覆被**
- **河网叠加（独立开关）**：左侧栏最下方「河网」按钮（虚线边框，和 7 个格点图层的单选互相独立）叠加 Natural Earth 1:10m 河流中心线
  （`public/data/rivers.json`，21 条 / 34 KB）：黄河、额尔古纳河、黑龙江、海拉尔河、嫩江、西辽河、西拉木伦河、辽河、洮儿河、绰尔河、克鲁伦河、桑干河等。
  线宽按 Natural Earth 的 `scalerank` 分级（1~4 → 2.6px，5~6 → 2.0，7~8 → 1.5，9 → 1.1），鼠标悬停显示河名；
  画在 `riverPane`（z-index 360，色斑之上、省界之下）
  - 为什么 MODIS 上看不到河：MCD12Q1 是 500 m 分类产品，大河宽度几十米到一两百米，进不了像元 → 只能识别湖泊（呼伦湖、达里诺尔、乌梁素海等）；河流必须靠矢量图层叠
- **土地覆被 = 真实 MODIS 卫星分类影像**：**MODIS MCD12Q1 LC_Type1（IGBP 17 类分类，年度，500 m）**，由 `tools/fetch_landcover.py` 从 NASA GIBS 抓取（免登录），产出两份文件：
  - `public/data/modis_landcover_raw.png`（2832×1584，**NASA 原图、原生 500 m 细节、不做任何聚合**）—— 图层显示用的就是这张原图，前端按墨卡托逐行重采样 + 裁剪到内蒙古行政区内，图例配色也和 NASA 官方 IGBP 配色一致
  - `public/data/landcover_grid.json`（198×354 网格 = 每个格子一个 0~16 的**类别码**）—— 给火险计算与站点地表类型用（公式要的是类别码不是颜色）
  17 类分别是 水体 / 常绿针叶林 / 常绿阔叶林 / 落叶针叶林 / 落叶阔叶林 / 混交林 / 郁闭灌丛 / 稀疏灌丛 / 多树草原 / 稀树草原 / 草地 / 永久湿地 / 农田 / 城市建成区 / 农田植被镶嵌 / 永久冰雪 / 裸地荒漠，**每一类都有自己的可燃物系数**（见「七、火险指数怎么算的」）
- **历史常起火点**：地图上标出 14 个历史常起火区域（🔥 标记），侧栏「历史火点」可看清单/成因/次数并点击定位
- **火险指数精修**：引入 地表覆盖可燃物系数 + 非线性干湿/风速项 + 降水抑制，见「七、火险指数怎么算的」
- **拖动 / 播放时间轴**：24 个时次（每 3 小时一帧，共 72 小时预报）
- **Ventusky 风格动效（左侧「动效」按钮可一键开关）**：
  - **风场流线**（风速图层）：1500 个流线粒子按 `wind_u / wind_v` 风向矢量场流动，拖尾渐隐，颜色跟随风速色带
  - **火势蔓延**（火险指数图层）：卫星火点 / 历史火点向外扩散小波纹；少量火星从火点及 ≥68 极高火险格点冒出，顺着风向轻轻飘散（幅度已调小，不抢色斑）
  - **等值线流动动画**（温度 / 相对湿度 / 植被覆盖度 / 火险指数）：用 marching squares 从网格生成等值线，沿内蒙古边界裁剪后用流动虚线绘制（虚线偏移随时间推进）
  - **降水粒子**（降水量图层）：只在有降水的区域落稀疏雨丝（500 条，雨区光晕/扫描/闪电已调淡，随风倾斜），且只要该格有降水色斑就明显显色，一眼能看出雨区
  - **时次平滑过渡**：切换 / 播放时间轴时，色斑在两个时次的网格之间做 560 ms 线性插值过渡（不再硬切帧）
  - **标记呼吸动画**：极高火险站点白色描边脉冲、卫星火点白圈闪烁、历史火点 🔥 光晕呼吸
  - 图例下方会显示当前图层正在播放的动效说明；关闭「动效」后立即回到静态渲染
- **看站点**：16 个盟市监测站，圆点颜色 = 五级火险气象等级（低/较低/较高/高/极高）；点击站点弹出 5 项要素 + 火险指数 + 地表类型 + **未来 72 小时火险折线图**
- **火险气象等级（五级）**：低 / 较低 / 较高 / 高 / 极高，站点、KPI、预警、CSV 统一使用
- **预警信号（蓝/黄/橙/红）与流程**：达到较高及以上自动生成预警信号；状态流转 待会商 → 已签发 → 已发布 → 已确认（管理员逐级操作，写数据库）
- **卫星火点监测（模拟）**：14 个风云三号/四号热源点（含置信度、亮温、过境时间），其中 5 个为**蒙古国境内境外火**（紫色标记，距边境 ≤150km 跨境监测区）
- **城市搜索**：顶部搜索框输入盟市 / 站点名，回车定位并打开弹窗
- **点地图找最近站点**：点击地图任意位置，后端按球面距离找最近站点，弹出其信息并提示距离
- **顶部 KPI 统计条**：当前时次各等级站点数、最高火险（站点）、平均火险、平均温度
- **看预警**：右侧列出未来 72 小时火险峰值达到「关注」及以上的站点，可按等级筛选（全部 / 极高 / 较高 / 关注）
- **站点管理**：监测站点可新增 / 编辑 / 删除（写入 SQLite，自动按网格重算 24 个时次读数与预警）
- **导出火险日报**：一键下载当前时次的站点数据 CSV（Excel 打开中文不乱码）
- **管理员登录**：确认预警、增删改站点需要管理员账号（`admin / admin123`），只读账号 `viewer / viewer123`
- **实时模拟**：后端后台线程每 10 秒模拟一次「最新观测」小幅波动，前端自动刷新（实时模拟 ↑ 计数跳动）
- **图例**：左下角实时显示当前图层的色带/分类、单位和数值范围

> ⚠️ **真实数据 + 合成数据混合**：土地覆被（MODIS MCD12Q1）、气象要素（Open-Meteo ERA5）、河网（Natural Earth）来自真实开放数据，有本地文件时自动使用、缺失自动退回合成；站点、预警、历史火点、卫星火点、植被覆盖度为合成示意数据，用于演示系统流程与可视化效果。详见第四节。

---

## 二、怎么运行

**一键启动（推荐）**：双击 `Ke_She2\run.bat`（或 `Ke_She2\backend\run.bat`）。
它会依次：停掉占用 8080 端口的旧服务 → 源文件有改动才重新编译 → 自动打开浏览器 → 在前台运行后端（`Ctrl+C` 停止）。

命令行里也行：

```bat
cd E:\VSCODE\Ke_She2
run.bat            :: 一键：停旧服务 + 按需编译 + 启动 + 开浏览器
```

手动分步（等价）：

```bat
cd E:\VSCODE\Ke_She2\backend
build.bat          :: 编译（第一次会先编译 sqlite3.c，约 1 分钟；之后很快）
server.exe         :: 启动后端（控制台保持打开）
```

> ⚠️ **PowerShell 里要加 `.\`**：`build.bat` 直接敲会报「无法将 build.bat 项识别为 cmdlet」，
> 因为 PowerShell 不会执行当前目录的命令。写成 `.\build.bat`、`.\run.bat`、`.\server.exe` 即可；
> 或者干脆用 cmd 窗口（或者在资源管理器里双击 .bat）。

然后浏览器打开 **http://localhost:8080**（用 `run.bat` 会自动打开）。

- 数据库文件自动生成在 `data/fire.db`；每天第一次启动会自动重新生成当天数据
- 关闭服务：在控制台按 `Ctrl+C` 或直接关掉窗口
- 想重置数据：停掉服务，删掉 `data\fire.db`，再启动（`run.bat` 或 `server.exe`）
- 想更新真实数据：`python tools\fetch_weather.py`（气象）/ `python tools\fetch_landcover.py`（土地覆被），再重启后端

---

## 三、目录结构

```
Ke_She2/
├── backend/                 C++ 后端
│   ├── main.cpp             路由（/api/* 共 18 个）+ 静态文件托管 + 图层/色谱/分类定义
│   ├── gen.h / gen.cpp      模拟数据生成：网格 / 地面覆被 / 站点读数 / 警报 / 历史火点 → 写入 SQLite
│   ├── risk.h               火险指数公式（精修版）+ 等级阈值 + 网格双线性采样
│   ├── land.h               土地覆被 IGBP 17 类：中文名 / 图例配色 / 可燃物系数 / 兜底规则
│   ├── db.h / db.cpp        SQLite 的薄封装（exec / execParams / query / lastInsertRowId）
│   ├── auth.h               登录 / 会话：密码哈希（FNV-1a）、随机 token、users/sessions 表
│   ├── live.h               后台线程：每 10 秒模拟实时观测波动、必要时生成实时警报
│   ├── httplib.h            cpp-httplib（单头文件 HTTP 库）
│   ├── json.hpp             nlohmann/json
│   ├── sqlite3.c / sqlite3.h  SQLite 源码
│   ├── build.bat            编译（build.bat nopause = 结尾不暂停）
│   └── run.bat              一键运行：停旧服务 + 按需编译 + 启动 + 开浏览器
├── public/                  前端（由 server.exe 直接托管）
│   ├── index.html           页面骨架
│   ├── style.css            深色毛玻璃大屏样式
│   ├── app.js               全部前端逻辑（地图 / 色斑 / 站点 / 预警 / 时间轴）
│   ├── data/neimenggu.json  内蒙古自治区边界 GeoJSON（画边界 + 裁剪色斑用）
│   ├── data/landcover_grid.json  MODIS MCD12Q1 土地覆被网格（IGBP 17 类，198×354）
│   ├── data/modis_landcover_raw.png  MODIS 原图（NASA GIBS 渲染，2832×1584，土地覆被图层显示用）
│   ├── data/weather_grid.json    真实气象要素（Open-Meteo ERA5/预报，33×59×24 时次，含 wind_u/wind_v）
│   ├── data/rivers.json     河网（Natural Earth 1:10m 河流中心线，裁到内蒙古，21 条）
│   ├── data/china_provinces.json  全国省级边界（已不使用，保留备用）
│   ├── data/neimenggu_cities.json 内蒙古 12 盟市中文名标注
│   ├── icon/                图层图标（温度/湿度/风/降水 + leaf/terrain/fire.svg）
│   └── vendor/leaflet/      Leaflet 1.9.4 本地库
├── tools/
│   ├── fetch_landcover.py   抓取 MODIS MCD12Q1 土地覆被（NASA GIBS）→ landcover_grid.json + 原图 PNG
│   ├── fetch_weather.py     抓取真实气象要素 + 风向（Open-Meteo ERA5/预报，换算 u/v）→ weather_grid.json
│   └── fetch_rivers.py      抓取河网（Natural Earth 1:10m，英文名转中文、裁到内蒙古）→ rivers.json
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

**数据从哪来**：首次启动（或跨天 / 表结构版本变化）时 `seedIfNeeded()` 生成：

| 数据 | 来源 | 文件 |
|---|---|---|
| 土地覆被（IGBP 17 类） | **真实**：MODIS MCD12Q1 via NASA GIBS | `public/data/landcover_grid.json` |
| 温度 / 相对湿度 / 风速 / 风向 / 降水 | **真实**（有文件时）：Open-Meteo ERA5 或预报（风速+风向换算成 `wind_u`/`wind_v`） | `public/data/weather_grid.json` |
| 植被覆盖度 | 合成（`wave()` 噪声，空间固定不随时间变） | 代码内生成 |
| 火险指数 | 由上面 5 个要素 + 地表覆被按公式算出 | — |
| 站点 / 警报 / 历史火点 / 卫星火点 | 合成（示意数据） | — |

- **真实气象数据怎么来**：`python tools\fetch_weather.py`（实时预报）或 `python tools\fetch_weather.py 2026-04-20`（ERA5 历史，火险高发期演示用），
  脚本抓 9×16 粗网格（含 `wind_direction_10m` 风向）→ 双线性插值到 33×59 → 每 3 小时一个时次存 24+ 个时次，
  并把风速 + 风向换算成风矢量分量 `wind_u`（向东）/ `wind_v`（向北，m/s）一起写进 JSON（供风场流线动画用）。
  **断网 / 没有这个文件 → 后端自动退回 `makeTemp/makeHumidity/makeWind/makeRain` 合成的日内变化数据，接口不变；
  老版本 `weather_grid.json` 没有 `wind_u/wind_v` 时，后端用 `makeWindUV()` 按风速合成风向场兜底。**
  界面右上角副标题会显示当前数据来源（`Open-Meteo ERA5 再分析` 或 `模拟数据`）。
- 7 个图层（温度/湿度/风/植被/降水/火险/土地覆被）× 24 时次 × 33×59 格点 → 存进 `grid_data`（每张网格是一个 JSON 数组文本）；
  另外每个时次还存 `wind_u` / `wind_v` 两张风矢量网格（只给动效用，不在图层面板里显示）
- 16 个站点 × 24 时次读数（从网格按经纬度双线性采样，地表类型取周边主要可燃物类型）→ `station_readings`
- 每站 72 小时火险峰值 ≥ 50 → 一条警报进 `alerts`
- 14 个历史常起火点 → `fire_hotspots`
- `meta.schema_version` 用来判断老数据库要不要自动重建；`meta.data_source` 记录本次用的气象数据来源

---

## 五、API 一览（接口表）

| 方法 | URL | 作用 | 权限 | 返回示例 |
|---|---|---|---|---|
| GET | `/api/meta` | 图层配置（名称/单位/范围/色带）、时间轴 | - | `{title, bbox, steps, times[], layers[]}` |
| GET | `/api/layers/{layer}?t=0` | 某图层某时次的 33×59 网格（`wind` 额外带 `u[]`/`v[]` 风矢量分量） | - | `{layer, t, rows, cols, values[], u?, v?}` |
| GET | `/api/stations?t=0` | 某时次全部站点读数（按火险降序，含 `landcover`/`landcoverName`） | - | `{t, label, stations[]}` |
| GET | `/api/stations/{id}/history` | 某站 24 个时次的 5 要素 + 火险序列 | - | `{stationId, name, times[], series:{temp,humidity,wind,veg,rain,risk}}` |
| GET | `/api/nearest?lat=&lng=` | 离经纬度最近的站点 + 距离（km） | - | `{station:{id,name,lat,lng,distanceKm}}` |
| POST | `/api/stations` | 新增站点（body `{name, league, lat, lng}`），自动重算读数 | **管理员** | `{ok:true, id}` |
| PUT | `/api/stations/{id}` | 修改站点（改名 / 移动，移动后重算读数） | **管理员** | `{ok:true, id}` |
| DELETE | `/api/stations/{id}` | 删除站点（连同读数和预警） | **管理员** | `{ok:true, id}` |
| GET | `/api/alerts` | 数据库中的火险警报 | - | `{alerts[]}` |
| POST | `/api/alerts/{id}/ack` | 确认已处理（写库） | **管理员** | `{ok:true, id}` |
| GET | `/api/export/csv?t=0` | 下载当前时次火险日报 CSV（UTF-8 BOM） | - | `text/csv`（附件） |
| POST | `/api/login` | 登录（body `{username, password}`）→ 返回 token | - | `{ok:true, token, username, role}` |
| POST | `/api/logout` | 注销当前 token | 登录 | `{ok:true}` |
| GET | `/api/me` | 当前登录用户 | 登录 | `{user:{id,username,role}}` |
| GET | `/api/live` | 实时模拟心跳（tick / 服务器时间） | - | `{tick, time, intervalSec}` |
| GET | `/api/hotspots` | 历史常起火点（14 条，含次数/成因/说明） | - | `{hotspots[]}` |
| GET | `/api/fire-points` | 卫星火点（境内 + 蒙古国境外，含卫星/置信度/亮温） | - | `{fires[]}` |
| POST | `/api/alerts/{id}/advance` | 预警状态流转：待会商→已签发→已发布→已确认 | **管理员** | `{ok, id, status}` |

`layer` 取值：`temp` / `humidity` / `wind` / `veg` / `rain` / `fire` / `landcover`；`t` 取值 0~23。
`landcover` 是**分类图层**，值为 MODIS MCD12Q1 的 **IGBP 17 类编码 0~16**（编码与可燃物系数对照见第七节），`/api/meta` 里带 `categorical: true` 和 `categories[]`（名称+颜色）。
需要登录的接口带请求头 `Authorization: Bearer <token>`；未登录返回 `401`，角色不对返回 `403`。

---

## 六、SQLite 表结构

| 表 | 字段 | 说明 |
|---|---|---|
| `meta` | key, value | `base_time`（第 0 时次的时间戳）、`seed_date`（第几天生成的数据） |
| `grid_data` | time_idx, layer, data | 每个时次每个图层一张网格（`data` 是 JSON 数组，33×59 共 1947 个数） |
| `stations` | id, name, league, lat, lng | 16 个监测站点（呼和浩特 / 包头 / 赤峰 …） |
| `station_readings` | time_idx, station_id, temp, humidity, wind, veg, rain, risk, landcover | 站点在某个时次的 5 项要素 + 火险指数 + 周边地表类型（0~4） |
| `alerts` | id, time_idx, station_id, level, risk, message, acked, signal, status | 预警：等级(五级) + 信号(蓝/黄/橙/红) + 状态(待会商/已签发/已发布/已确认) |
| `fire_hotspots` | id, name, league, lat, lng, count, cause, note | 历史常起火点（示意数据）：近 20 年次数、主要成因、说明 |
| `satellite_fires` | id, name, kind, source, confidence, lat, lng, brightness, time_label | 模拟卫星火点：境内/境外、卫星、置信度、亮温、过境时间 |
| `users` | id, username, password_hash, role | 用户：默认 `admin`（管理员）/ `viewer`（只读）；密码存哈希不存明文 |
| `sessions` | token, user_id, created_at | 登录会话：登录成功后发 token，前端存 localStorage，后续请求带 `Authorization: Bearer` |

> 看看数据：`SELECT * FROM alerts;` —— 用任意 SQLite 工具（如 DB Browser for SQLite）打开 `data/fire.db` 就能翻。

---

## 七、火险指数怎么算的（risk.h · 精修版）

```
tN    = (温度 + 10) / 40            （-10~30℃ 归一化）
dry   = 1 - 湿度/100
dryN  = dry ^ 1.15                  （低湿区间放大）
wN    = (风速/12) ^ 1.15            （大风区间放大）
vN    = 植被覆盖度 / 100
rainN = 降水 / 15                   （0~15mm 归一化）

raw = 0.30*tN + 0.26*dryN + 0.18*wN + 0.12*(dryN*wN) + 0.10*vN
raw = raw × 地表可燃物系数
raw = raw × (1 - 0.65 * rainN)      （降水抑制）

risk = clamp((raw - 0.16) / 0.60, 0, 1) * 100
```

**地表可燃物系数**（land.h `landCoverFuel`，按 **MODIS MCD12Q1 的 IGBP 17 类**分别取值）：

| IGBP 类别 | 编码 | 可燃物系数 | 说明 |
|---|---|---|---|
| Savannas 稀树草原 | 9 | 1.10 | 草 + 稀疏乔木，最易燃 |
| Woody Savannas 多树草原 | 8 | 1.05 | 林草过渡带 |
| Grasslands 草地 | 10 | 1.00 | 基准 |
| Evergreen Needleleaf Forests 常绿针叶林 | 1 | 0.98 | 含油脂 |
| Deciduous Needleleaf Forests 落叶针叶林 | 3 | 0.95 | 兴安落叶松，春季枯落物多 |
| Closed Shrublands 郁闭灌丛 | 6 | 0.90 | |
| Mixed Forests 混交林 | 5 | 0.88 | |
| Cropland/Natural Vegetation Mosaics 农田植被镶嵌 | 14 | 0.86 | |
| Open Shrublands 稀疏灌丛 | 7 | 0.80 | |
| Croplands 农田 | 12 | 0.78 | 秸秆 |
| Evergreen Broadleaf Forests 常绿阔叶林 | 2 | 0.72 | 含水率高 |
| Deciduous Broadleaf Forests 落叶阔叶林 | 4 | 0.70 | |
| Barren 裸地荒漠 | 16 | 0.58 | 燃料不连续 |
| Permanent Wetlands 永久湿地 | 11 | 0.35 | |
| Urban and Built-up 城市建成区 | 13 | 0.20 | |
| Permanent Snow and Ice 永久冰雪 | 15 | 0.10 | |
| Water Bodies 水体 | 0 | 0.05 | |

- **地表覆盖数据来源**：**MODIS MCD12Q1 LC_Type1（IGBP 17 类分类，年度合成，500 m）**
  - 由 `tools/fetch_landcover.py` 从 **NASA GIBS**（`gibs.earthdata.nasa.gov`，免登录）的
    `MODIS_Combined_L3_IGBP_Land_Cover_Type_Annual` 图层抓取：WMS GetMap 按 4 倍过采样渲染 PNG
    （分类图层用最近邻 + 官方调色板，像素色 = 类别色、无抗锯齿），再 4×4 逐格取众数落到项目的 198×354 网格，
    结果落盘成 `public/data/landcover_grid.json`（约 190 KB，含 source / year / stats）。
  - 为什么不用 LP DAAC 直接下 HDF4：需要 Earthdata 账号登录 + 正弦投影(SIN) 重投影工具链；
    GIBS 是 NASA 对同一产品的官方在线渲染服务，类别值一致且无需登录。
  - 后端 `gen.cpp` 的 `loadLandcoverGrid()` 读这个 JSON 直接当土地覆被图层；
    文件缺失时自动退回 `land.h` 里的经纬度规则（`landCoverAt`），不会崩。
  - 抓取脚本用纯 Python 写的 PNG 解码（项目环境装不上 pillow/numpy），重新跑一遍就能更新到最新年份。
- 站点位于城区中心，**站点/火险用的地表类型 = 自身格 3 票 + 周边 8 方向 60km 各 1 票，只统计可燃物类型**
  （`landCoverAroundGeo`；水体 / 建成区 / 冰雪不参与投票），所以站点弹窗里显示的是周边真正的燃料类型
- **五级火险气象等级**：`≥75 极高` / `≥62 高` / `≥50 较高` / `≥35 较低` / 其余 `低`；达到「较高」及以上才生成预警
- **四级预警信号**（`signalFor(risk)`）：`≥85 红色` / `≥75 橙色` / `≥62 黄色` / `≥50 蓝色`
- 这是**教学用简化模型**（参考 FWI 思路）；真实业务会用完整 FWI，但 5 个输入要素是一样的

---

## 八、代码阅读路线（建议按顺序看）

1. `backend/risk.h` —— 火险公式、等级、双线性采样（最短最核心，先看这个）
2. `backend/gen.cpp` —— 数据怎么来：`loadWeather()` 读真实气象（含风矢量 `wind_u`/`wind_v`）/ `loadLandcoverGrid()` 读真实覆被 / `wave()` 合成兜底（`makeWindUV()` 合成风向场）→ `fireRisk()` → 写 SQLite
3. `backend/db.h` / `db.cpp` —— SQLite 封装（RAII + `?` 占位符绑定）
4. `backend/auth.h` —— 登录：密码哈希（FNV-1a）、随机 token、`currentUser()` 从 `Authorization: Bearer` 查会话
5. `backend/live.h` —— 后台线程：每 10 秒以 t=0 网格为基准抖动站点读数、跨阈值插实时警报、`live_tick +1`
6. `backend/main.cpp` —— 18 个 API 路由（其中 `requireAdmin()` 守 5 个写接口）、`rebuildStationData()` 新增/移动站点时按网格重算读数
7. `public/app.js`：
   - `state` 全局状态 → `boot()` 启动流程 → `api()` 统一 fetch（自动带 `Authorization: Bearer`，401/403 弹登录框）
   - `BboxCanvasLayer` + `renderFieldCanvas()`：色斑 canvas 图层（定位方式和 ImageOverlay 一致，支持逐帧重画）；
     网格 → 双线性插值 → 查色带 → ImageData → 裁剪到内蒙古边界（**Ventusky 色斑的简化版**）
   - 动效引擎：`ensureAnimLoop()` / `animFrame()`（帧间插值 + 粒子 rAF 主循环）、`updateWindFx()`（风场流线）、
     `updateFireFx()`（火势蔓延：扩散波纹 + 火星）、`updateRainFx()`（降水粒子）、`updateContours()`（等值线流动）、`toggleAnim()`（动效开关）
   - `loadField()` / `loadStations()` / `loadAlerts()`：取数据并更新地图与侧栏
   - `renderKpi()` 顶部统计 / `renderAlertPanel()` 筛选 / `drawRiskChart()` canvas 折线 / `onMapClick()` 最近站点
   - `openStationModal()` / `submitStation()` / `deleteStation()` 站点增删改 / `initLive()` 轮询心跳
   - 时间轴 `startPlay/stopPlay/setTime`，图层切换 `setLayer`、图例 `updateLegend`
8. `public/style.css` —— 深色毛玻璃大屏样式（`--glass`、`backdrop-filter`、固定定位）
9. `public/index.html` —— 页面骨架（按 id 对应 app.js 里的 `$('...')`）

---

## 九、演示账号 / 权限

| 账号 | 密码 | 角色 | 能干什么 |
|---|---|---|---|
| `admin` | `admin123` | 管理员 | 查看 + 确认预警 + 站点增删改 |
| `viewer` | `viewer123` | 只读 | 只能看，写操作会被后端 `403` 拒绝 |

- 登录后 token 存在浏览器 `localStorage`（key `fire_token`），刷新页面保持登录；退出即删除
- 密码不存明文：`users.password_hash` 存的是 `hashPassword(密码)`（FNV-1a + salt，教学用；真实项目请换 bcrypt/argon2）
- 没登录点「确认已处理」或「新增/编辑/删除站点」→ 后端 `401` → 前端自动弹登录框

---

## 十、实时模拟（live.h）

- 服务启动后开一个**后台线程**（`std::thread(...).detach()`），每 **10 秒**跑一次 `live::tick()`
- 基准：读 `grid_data` 的 t=0 网格 → 用双线性采样得到每个站点的「预报基准值」
- 每次在基准上叠加小抖动（温度 ±0.8℃、湿度 ±2%、风速 ±0.5 m/s）→ 按精修公式（含地表可燃物系数）重算火险 → 写回 `station_readings (time_idx=0)`
- 若某站火险从 <62 跨到 ≥62 且没有未处理警报 → 插入一条「实时监测：xxx 火险指数升至 xx」警报
- `meta.live_tick` 每次 +1；前端每 5 秒轮询 `GET /api/live`，发现 tick 变化就刷新站点 + 预警，并让「实时模拟」徽章闪一下
- 因为每次都从网格基准重新抖动，**不会越漂越远**（不是随机游走）

---

## 十一、配色 / 底图说明

- 底图：Esri **World Imagery** 卫星影像（**无文字标注**，免密钥，需要联网），用 CSS `filter` 压暗成深色大屏风格（`.basemap-sat`）
- **只展示内蒙古**：只画 `public/data/neimenggu.json` 的内蒙古轮廓，不再画其他省份边界/省名；初始视野用 `fitBounds` 对准内蒙古（并限制拖动范围）
- **边界数据里的"那一块缺口"**：标准行政区划数据（DataV / 高德来源）把**黑龙江省大兴安岭地区加格达奇区**（约 123.8–124.4°E、50.2–50.6°N，1351 km²，行政上属黑龙江、地理上嵌在呼伦贝尔市鄂伦春自治旗境内）当作「洞」挖掉了。
  对本平台来说那是大兴安岭林区（防火重点关注区），留个洞既难看也没意义 → 已把 `neimenggu.json` / `neimenggu_cities.json` 里的内环删掉（只保留外环），边界线与色斑裁剪现在是完整的一块
- 中文地名：拉远显示「内蒙古自治区」，放大（zoom ≥ 5.75）换成 `neimenggu_cities.json` 里的 12 个盟市名
- **色斑裁剪**：`renderFieldCanvas()` 渲染完网格后用 `globalCompositeOperation='destination-in'` 沿内蒙古边界 `fill('evenodd')` 裁掉行政区外像素，所以色斑和边界完全重合
- **动效图层**：`fieldPane`（z-index 350，色斑 canvas）→ `contourPane`（352，等值线 canvas）→ `fxPane`（355，粒子特效 canvas）→ `riverPane`（360）。三块 canvas 都按 bbox 的墨卡托范围定位（`BboxCanvasLayer`），随缩放动画一起变换；
  粒子用「每帧半透明擦除（`destination-out`）+ `lighter` 叠加」做拖尾，内部坐标系 1000×H 像素（墨卡托等角，所以 u/v 方向直接就是屏幕方向）；
  等值线用 `buildContourPath()` 建一次 `Path2D` 并缓存在网格对象上（WeakMap），逐帧只改 `lineDashOffset` 做流动效果，开销很小
- **行政区以外压暗**：`maskPane`（z-index 300，夹在底图与色斑之间）放一张多边形：外圈是一张大矩形、内蒙古的环当作"洞"（Leaflet 默认 `fill-rule: evenodd`），`fillOpacity: 0.62` 把邻国/邻省压暗。
  这样既保留地理参照（境外火、沙源、上游天气系统），又把视觉重点留在自治区内。想彻底隐藏外部就把 `fillOpacity` 改成 `1`，想完全不加遮罩就删掉那次 `L.polygon(...)` 调用
- 即使断网：色斑场、站点圆点、省界、中文地名、历史火点、侧栏、时间轴照样能跑，只是底图瓦片变灰

---

## 十二、可以继续加的东西

- 接入真实数据源（替换 `gen.cpp` 里的生成函数即可，接口不用变）
- 历史 / 实况对比（多时次曲线叠加）
- 风险图层的 WebGL 着色器版本（更丝滑的 Ventusky 效果）
- 预警推送（WebSocket 实时推送替代轮询）
- 多用户注册 / 权限细粒度控制
