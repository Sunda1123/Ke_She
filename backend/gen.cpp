#include "gen.h"
#include "risk.h"
#include "land.h"
#include "json.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <ctime>
#include <fstream>
#include <iostream>
#include <iterator>

using json = nlohmann::json;

namespace {

const double PI = 3.14159265358979323846;
const char* SCHEMA_VERSION = "9";   // 表结构/公式/数据源变更时 +1，老数据库会自动重建
                                    // 9：grid_data 新增 wind_u / wind_v 风矢量分量（风场流线动画）

double clampv(double v, double lo, double hi) { return v < lo ? lo : (v > hi ? hi : v); }
double round1(double v) { return std::round(v * 10.0) / 10.0; }
double round2(double v) { return std::round(v * 100.0) / 100.0; }

std::string fmt1(double v) {
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%.1f", v);
    return buf;
}

double cellLat(int r) { return GRID_SOUTH + (r + 0.5) * (GRID_NORTH - GRID_SOUTH) / GRID_ROWS; }
double cellLng(int c) { return GRID_WEST + (c + 0.5) * (GRID_EAST - GRID_WEST) / GRID_COLS; }

// 平滑噪声：几层正弦叠加，输出大致在 -1 ~ 1，用来模拟"自然分布"
double wave(double x, double y, int seed) {
    double v = 0.0;
    v += std::sin(x * 2.1 + seed * 0.37) * std::cos(y * 1.7 - seed * 0.21);
    v += 0.6 * std::sin(x * 4.3 - y * 3.1 + seed * 0.73);
    v += 0.4 * std::cos(x * 7.7 + y * 5.3 + seed * 1.13);
    v += 0.25 * std::sin(x * 13.1 - y * 9.7 + seed * 0.31);
    return v / 2.25;
}

// ============ 5 个气象要素的网格生成（模拟数据） ============

std::vector<double> makeTemp(int t, int baseHour) {
    std::vector<double> g(GRID_ROWS * GRID_COLS);
    int hour = (baseHour + t * STEP_HOURS) % 24;
    for (int r = 0; r < GRID_ROWS; ++r) {
        double lat = cellLat(r);
        for (int c = 0; c < GRID_COLS; ++c) {
            double x = (double)c / (GRID_COLS - 1);
            double y = (double)r / (GRID_ROWS - 1);
            double base = 18.0 - 0.85 * (lat - 40.0);                 // 南暖北冷
            double diurnal = 6.0 * std::sin((hour - 9) * PI / 12.0);  // 昼夜温差
            double fixedZone = wave(x * 0.9, y * 0.9, 11) * 8.0;      // 固定的大尺度分布
            double drift = wave(x * 1.7, y * 1.7, 101 + t) * 4.0;     // 随时间变化的小扰动
            double v = base + diurnal + fixedZone + drift;
            g[r * GRID_COLS + c] = round1(clampv(v, -25.0, 38.0));
        }
    }
    return g;
}

std::vector<double> makeHumidity(int t, const std::vector<double>& temp) {
    std::vector<double> g(temp.size());
    for (int r = 0; r < GRID_ROWS; ++r) {
        for (int c = 0; c < GRID_COLS; ++c) {
            double x = (double)c / (GRID_COLS - 1);
            double y = (double)r / (GRID_ROWS - 1);
            int i = r * GRID_COLS + c;
            // 和风速用同一个"天气带"：大风带的地方更干；温度越高也越干
            double belt = wave(x * 1.1 + 0.2, y * 1.1, 31);
            double v = 60.0 - belt * 34.0 - (temp[i] - 12.0) * 0.8;
            g[i] = round1(clampv(v, 8.0, 96.0));
        }
    }
    return g;
}

std::vector<double> makeWind(int t) {
    std::vector<double> g(GRID_ROWS * GRID_COLS);
    for (int r = 0; r < GRID_ROWS; ++r) {
        for (int c = 0; c < GRID_COLS; ++c) {
            double x = (double)c / (GRID_COLS - 1);
            double y = (double)r / (GRID_ROWS - 1);
            double belt = wave(x * 1.1 + 0.2, y * 1.1, 31);   // 固定的"大风带"
            double v = 3.8 + belt * 4.2 + 2.2 * std::sin(t * PI / 12.0);
            g[r * GRID_COLS + c] = round1(clampv(v, 0.3, 14.0));
        }
    }
    return g;
}

// 合成风矢量场（u 向东 / v 向北，单位 m/s）：风速大小用 wind 网格，方向按气象约定（风从哪来）
// 以西北风为主，叠加随空间、时间缓慢变化的扰动，形成类似真实天气图的气旋/切变弯曲
void makeWindUV(int t, const std::vector<double>& wind,
                std::vector<double>& u, std::vector<double>& v) {
    u.resize(wind.size());
    v.resize(wind.size());
    double drift = 0.25 * std::sin(t * PI / 12.0);
    for (int r = 0; r < GRID_ROWS; ++r) {
        double y = (double)r / (GRID_ROWS - 1);
        for (int c = 0; c < GRID_COLS; ++c) {
            double x = (double)c / (GRID_COLS - 1);
            double dirDeg = 295.0 + 60.0 * wave(x * 0.9 + drift, y * 0.9, 41)
                                    + 22.0 * std::cos(y * 5.2 - t * PI / 10.0);
            double rad = dirDeg * PI / 180.0;
            double sp = wind[r * GRID_COLS + c];
            u[r * GRID_COLS + c] = round2(-sp * std::sin(rad));
            v[r * GRID_COLS + c] = round2(-sp * std::cos(rad));
        }
    }
}

// 植被覆盖度：东北高（森林草原）、西部低（荒漠），随时间是稳定的
std::vector<double> makeVeg() {
    std::vector<double> g(GRID_ROWS * GRID_COLS);
    for (int r = 0; r < GRID_ROWS; ++r) {
        double lat = cellLat(r);
        for (int c = 0; c < GRID_COLS; ++c) {
            double lng = cellLng(c);
            double x = (double)c / (GRID_COLS - 1);
            double y = (double)r / (GRID_ROWS - 1);
            double base = (lng - GRID_WEST) / (GRID_EAST - GRID_WEST) * 55.0
                        + (lat - GRID_SOUTH) / (GRID_NORTH - GRID_SOUTH) * 25.0;
            double v = base + wave(x * 1.3, y * 1.3, 77) * 18.0;
            g[r * GRID_COLS + c] = round1(clampv(v, 3.0, 98.0));
        }
    }
    return g;
}

// 降水量：大部分地方是 0，t≈10 前后有一轮明显的降水过程
std::vector<double> makeRain(int t) {
    std::vector<double> g(GRID_ROWS * GRID_COLS);
    double storm = 0.5 + 0.5 * std::sin((t - 4) * PI / 12.0);
    for (int r = 0; r < GRID_ROWS; ++r) {
        for (int c = 0; c < GRID_COLS; ++c) {
            double x = (double)c / (GRID_COLS - 1);
            double y = (double)r / (GRID_ROWS - 1);
            double base = 0.5 + 0.5 * wave(x * 1.2, y * 1.2, 53 + t);
            double v = base * storm;
            double rain = 0.0;
            if (v > 0.62) {
                double k = (v - 0.62) / 0.38;
                rain = std::pow(k, 1.6) * 26.0;
            }
            g[r * GRID_COLS + c] = round1(rain);
        }
    }
    return g;
}

// ============ 真实气象要素数据（Open-Meteo ERA5 / 预报）============
// 由 tools/fetch_weather.py 抓取，落盘 public/data/weather_grid.json；
// 文件缺失或数据不完整时自动退回 makeTemp/makeHumidity/makeWind/makeRain 合成数据。
struct WeatherData {
    bool ok = false;
    bool hasWindUV = false;   // weather_grid.json 里有没有 wind_u / wind_v（老文件没有）
    std::string source;
    long long baseEpoch = 0;
    std::vector<std::vector<double>> temp, humidity, wind, windU, windV, rain;
};

std::string g_weatherDir;
WeatherData g_wx;

void loadWeather() {
    if (g_wx.ok || g_weatherDir.empty()) return;
    std::ifstream in(g_weatherDir + "/weather_grid.json", std::ios::binary);
    if (!in) {
        std::cout << "[wx] weather_grid.json not found, fallback to synthetic weather" << std::endl;
        return;
    }
    std::string text((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    json j = json::parse(text, nullptr, false);
    if (j.is_discarded()) {
        std::cerr << "[wx] weather_grid.json parse error, fallback to synthetic weather" << std::endl;
        return;
    }
    if (j.value("rows", 0) != GRID_ROWS || j.value("cols", 0) != GRID_COLS) {
        std::cerr << "[wx] weather_grid.json grid size mismatch, ignored" << std::endl;
        return;
    }
    const json& epochs = j["times_epoch"];
    auto take = [&](const char* key, std::vector<std::vector<double>>& dst) {
        const json& arr = j[key];
        dst.clear();
        for (int t = 0; t < TIME_STEPS; ++t) {
            std::vector<double> g(GRID_ROWS * GRID_COLS);
            for (size_t i = 0; i < g.size(); ++i) g[i] = arr[t][i].get<double>();
            dst.push_back(std::move(g));
        }
    };
    if ((int)epochs.size() < TIME_STEPS || !j.contains("temp") || !j.contains("humidity") ||
        !j.contains("wind") || !j.contains("rain")) {
        std::cerr << "[wx] weather_grid.json incomplete, ignored" << std::endl;
        return;
    }
    take("temp", g_wx.temp);
    take("humidity", g_wx.humidity);
    take("wind", g_wx.wind);
    take("rain", g_wx.rain);
    if (j.contains("wind_u") && j.contains("wind_v") &&
        (int)j["wind_u"].size() >= TIME_STEPS && (int)j["wind_v"].size() >= TIME_STEPS &&
        (int)j["wind_u"][0].size() == GRID_ROWS * GRID_COLS &&
        (int)j["wind_v"][0].size() == GRID_ROWS * GRID_COLS) {
        take("wind_u", g_wx.windU);
        take("wind_v", g_wx.windV);
        g_wx.hasWindUV = true;
    }
    g_wx.baseEpoch = epochs[0].get<long long>();
    g_wx.source = j.value("source", std::string("Open-Meteo"));
    g_wx.ok = true;
    std::cout << "[wx] using real weather: " << g_wx.source << " (" << epochs.size() << " steps)"
              << (g_wx.hasWindUV ? ", with wind u/v" : ", wind direction synthetic") << std::endl;
}

// ============ 真实土地覆被数据（MODIS MCD12Q1 LC_Type1，IGBP 17 类）============
// 数据由 tools/fetch_landcover.py 从 NASA GIBS 抓取，落盘在 public/data/landcover_grid.json
std::string g_geodataDir;
std::vector<int> g_lcGrid;      // LC_ROWS × LC_COLS，值 = IGBP 类别码 0~16
bool g_lcTried = false;

void loadLandcoverGrid() {
    if (g_lcTried) return;
    g_lcTried = true;
    if (g_geodataDir.empty()) return;

    std::ifstream in(g_geodataDir + "/landcover_grid.json", std::ios::binary);
    if (!in) {
        std::cerr << "[land] landcover_grid.json not found in " << g_geodataDir
                  << ", fallback to rule-based landcover" << std::endl;
        return;
    }
    std::string text((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    json j = json::parse(text, nullptr, false);
    if (j.is_discarded() || !j.contains("values")) return;
    const json& vals = j["values"];
    if ((int)vals.size() != LC_ROWS * LC_COLS) {
        std::cerr << "[land] landcover_grid.json size " << vals.size()
                  << " != " << LC_ROWS * LC_COLS << ", ignored" << std::endl;
        return;
    }
    g_lcGrid.resize(LC_ROWS * LC_COLS);
    for (size_t i = 0; i < g_lcGrid.size(); ++i) g_lcGrid[i] = vals[i].get<int>();
    std::cout << "[land] loaded MODIS MCD12Q1 IGBP landcover (" << j.value("year", std::string("?"))
              << "), " << LC_ROWS << "x" << LC_COLS << " cells" << std::endl;
}

// 土地覆被网格：直接用真实 MODIS 数据；找不到数据文件时退回规则生成
std::vector<double> makeLandcoverGrid() {
    loadLandcoverGrid();
    std::vector<double> g(LC_ROWS * LC_COLS);
    if (!g_lcGrid.empty()) {
        for (size_t i = 0; i < g.size(); ++i) g[i] = (double)g_lcGrid[i];
        return g;
    }
    for (int r = 0; r < LC_ROWS; ++r) {
        double lat = GRID_SOUTH + (r + 0.5) * (GRID_NORTH - GRID_SOUTH) / LC_ROWS;
        for (int c = 0; c < LC_COLS; ++c) {
            double lng = GRID_WEST + (c + 0.5) * (GRID_EAST - GRID_WEST) / LC_COLS;
            g[r * LC_COLS + c] = (double)landCoverAt(lat, lng);
        }
    }
    return g;
}

// 火险计算用的地表类型：每格取周边主要非城市地表（与站点 risk 用同一套 landCoverAroundGeo）
std::vector<int> makeRiskLandcoverGrid() {
    std::vector<int> g(GRID_ROWS * GRID_COLS);
    for (int r = 0; r < GRID_ROWS; ++r) {
        double lat = cellLat(r);
        for (int c = 0; c < GRID_COLS; ++c) {
            g[r * GRID_COLS + c] = landCoverAroundGeo(lat, cellLng(c));
        }
    }
    return g;
}

// ============ 历史常起火点（内蒙古典型火险区域，示意数据） ============
struct HotspotDef {
    const char* name;
    const char* league;
    double lat;
    double lng;
    int count;         // 近 20 年记录到的火情次数（示意）
    const char* cause;
    const char* note;
};

const std::vector<HotspotDef>& hotspotDefs() {
    static const std::vector<HotspotDef> defs = {
        { "大兴安岭北部林区", "呼伦贝尔市", 50.95, 121.40, 18, "雷击火", "原始针叶林区，夏季雷击火多发" },
        { "额尔古纳河谷草原", "呼伦贝尔市", 50.25, 120.15, 12, "人为用火", "林草过渡带，牧事用火集中" },
        { "阿尔山林区",       "兴安盟",     47.18, 119.94, 11, "雷击火", "火山森林带，可燃物载量大" },
        { "科尔沁沙地北缘",   "通辽市",     43.55, 121.10, 14, "农事用火", "沙地灌草交错，春季烧荒多" },
        { "赤峰北部次生林",   "赤峰市",     43.50, 118.30, 13, "雷击火/人为用火", "次生林与草原交错" },
        { "克什克腾草原",     "赤峰市",     43.25, 117.50, 9,  "祭祀/旅游用火", "典型草原，旅游季火源多" },
        { "锡林郭勒东部草原", "锡林郭勒盟", 44.60, 117.30, 15, "人为用火", "典型草原，牧事活动频繁" },
        { "浑善达克沙地",     "锡林郭勒盟", 43.10, 115.60, 10, "牧事用火", "沙地榆树疏林，易燃灌丛多" },
        { "乌兰察布中部草原", "乌兰察布市", 41.60, 113.30, 8,  "农事用火", "农牧交错带" },
        { "阴山北麓草原",     "包头市",     41.35, 110.40, 7,  "人为用火", "荒漠草原，风大草干" },
        { "乌拉特草原",       "巴彦淖尔市", 41.60, 108.50, 8,  "人为用火", "荒漠草原，可燃物稀疏" },
        { "库布其沙漠北缘",   "鄂尔多斯市", 40.10, 108.30, 6,  "人为用火", "沙地灌丛带" },
        { "额济纳胡杨林区",   "阿拉善盟",   41.95, 101.05, 7,  "雷击火/人为用火", "荒漠河岸林，胡杨林保护区" },
        { "贺兰山西麓",       "阿拉善盟",   38.70, 105.80, 6,  "人为用火", "山地灌丛，靠近保护区" },
    };
    return defs;
}

void seedHotspots(Db& db) {
    if (db.queryInt("SELECT COUNT(*) FROM fire_hotspots", 0) > 0) return;
    for (const HotspotDef& h : hotspotDefs()) {
        db.execParams("INSERT INTO fire_hotspots (name, league, lat, lng, count, cause, note) "
                      "VALUES (?,?,?,?,?,?,?)",
                      { h.name, h.league, std::to_string(h.lat), std::to_string(h.lng),
                        std::to_string(h.count), h.cause, h.note });
    }
}

// ============ 卫星火点（模拟风云三号/四号热源点，含蒙古国境外火） ============
struct SatFireDef {
    const char* name;       // 区域名
    const char* kind;       // 境内 / 境外
    const char* source;     // 卫星
    const char* confidence; // 置信度 高/中/低
    double lat;
    double lng;
    double brightness;      // 亮温 K（示意）
    const char* timeLabel;  // 过境时间（示意）
};

const std::vector<SatFireDef>& satFireDefs() {
    static const std::vector<SatFireDef> defs = {
        // ---- 境内热源点（内蒙古重点林区/草原） ----
        { "大兴安岭北部林区", "境内", "FY-3D", "高", 50.92, 121.35, 342.0, "14:05" },
        { "阿尔山火山林区",   "境内", "FY-4B", "高", 47.20, 119.90, 336.5, "14:02" },
        { "额尔古纳河谷",     "境内", "FY-3D", "中", 50.30, 120.10, 331.0, "14:05" },
        { "赤峰北部次生林",   "境内", "FY-4B", "高", 43.52, 118.32, 339.0, "14:02" },
        { "科尔沁沙地北缘",   "境内", "FY-3D", "中", 43.58, 121.05, 329.5, "14:05" },
        { "锡林郭勒东部草原", "境内", "FY-4B", "高", 44.62, 117.30, 341.5, "14:02" },
        { "浑善达克沙地",     "境内", "FY-3D", "中", 43.10, 115.60, 328.0, "14:05" },
        { "乌兰察布中部草原", "境内", "FY-4B", "中", 41.60, 113.30, 326.5, "14:02" },
        { "阴山北麓草原",     "境内", "FY-3D", "低", 41.35, 110.40, 322.0, "14:05" },
        // ---- 蒙古国境内（距边境 ≤150km 的境外跨境监测区） ----
        { "蒙古国东戈壁省",   "境外", "FY-4B", "高", 44.95, 108.55, 344.0, "14:02" },
        { "蒙古国苏赫巴托尔省", "境外", "FY-3D", "中", 45.35, 113.60, 335.0, "14:05" },
        { "蒙古国东方省",     "境外", "FY-4B", "高", 47.55, 118.05, 343.5, "14:02" },
        { "蒙古国肯特省",     "境外", "FY-3D", "中", 48.30, 110.90, 332.5, "14:05" },
        { "蒙古国南戈壁省",   "境外", "FY-4B", "低", 42.70, 104.60, 325.0, "14:02" },
    };
    return defs;
}

void seedSatelliteFires(Db& db) {
    if (db.queryInt("SELECT COUNT(*) FROM satellite_fires", 0) > 0) return;
    for (const SatFireDef& f : satFireDefs()) {
        db.execParams("INSERT INTO satellite_fires (name, kind, source, confidence, lat, lng, brightness, time_label) "
                      "VALUES (?,?,?,?,?,?,?,?)",
                      { f.name, f.kind, f.source, f.confidence, std::to_string(f.lat),
                        std::to_string(f.lng), std::to_string(f.brightness), f.timeLabel });
    }
}

}   // namespace

void setGeodataDir(const std::string& dir) {
    g_geodataDir = dir;
}

void setWeatherDir(const std::string& dir) {
    g_weatherDir = dir;
}

int landCoverGeo(double lat, double lng) {
    loadLandcoverGrid();
    if (!g_lcGrid.empty()) {
        int r = (int)((lat - GRID_SOUTH) / (GRID_NORTH - GRID_SOUTH) * LC_ROWS);
        int c = (int)((lng - GRID_WEST) / (GRID_EAST - GRID_WEST) * LC_COLS);
        if (r < 0) r = 0;
        if (r >= LC_ROWS) r = LC_ROWS - 1;
        if (c < 0) c = 0;
        if (c >= LC_COLS) c = LC_COLS - 1;
        return g_lcGrid[r * LC_COLS + c];
    }
    return landCoverAt(lat, lng);      // 没有 MODIS 数据时的兜底规则
}

// 站点 / 火险网格用的地表类型：自身格 3 票 + 周边 8 方向 60km 各 1 票，
// 水体 / 建成区 / 冰雪不参与投票（站点多建在城区，防火要看周边可燃物）
int landCoverAroundGeo(double lat, double lng) {
    int counts[17] = { 0 };
    auto vote = [&](double plat, double plng, int w) {
        int lc = landCoverGeo(plat, plng);
        if (lc >= 0 && lc < 17 && landCoverIsFuel(lc)) counts[lc] += w;
    };
    vote(lat, lng, 3);
    const double R = 0.6;
    static const double dirs[8][2] = {
        { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 },
        { 0.7071, 0.7071 }, { 0.7071, -0.7071 }, { -0.7071, 0.7071 }, { -0.7071, -0.7071 }
    };
    for (int i = 0; i < 8; ++i) {
        vote(lat + dirs[i][0] * R, lng + dirs[i][1] * R * 1.3, 1);
    }
    int best = LC_GRASSLAND;
    for (int k = 0; k < 17; ++k) {
        if (counts[k] > counts[best]) best = k;
    }
    return best;
}

const std::vector<StationDef>& stationDefs() {
    static const std::vector<StationDef> defs = {
        {  1, "呼和浩特", "呼和浩特市", 40.84, 111.75 },
        {  2, "包头",     "包头市",     40.66, 109.84 },
        {  3, "乌海",     "乌海市",     39.67, 106.83 },
        {  4, "赤峰",     "赤峰市",     42.26, 118.89 },
        {  5, "通辽",     "通辽市",     43.65, 122.24 },
        {  6, "鄂尔多斯", "鄂尔多斯市", 39.61, 109.78 },
        {  7, "呼伦贝尔", "呼伦贝尔市", 49.22, 119.77 },
        {  8, "巴彦淖尔", "巴彦淖尔市", 40.75, 107.39 },
        {  9, "乌兰察布", "乌兰察布市", 40.99, 113.13 },
        { 10, "乌兰浩特", "兴安盟",     46.08, 122.07 },
        { 11, "锡林浩特", "锡林郭勒盟", 43.93, 116.09 },
        { 12, "巴彦浩特", "阿拉善盟",   38.83, 105.67 },
        { 13, "阿尔山",   "兴安盟",     47.18, 119.94 },
        { 14, "根河",     "呼伦贝尔市", 50.78, 121.53 },
        { 15, "满洲里",   "呼伦贝尔市", 49.60, 117.38 },
        { 16, "二连浩特", "锡林郭勒盟", 43.65, 111.98 },
    };
    return defs;
}

long long baseTime(Db& db) {
    return db.queryInt("SELECT value FROM meta WHERE key='base_time'", 0);
}

std::string stepLabel(long long baseEpoch, int t) {
    std::time_t tt = (std::time_t)(baseEpoch + (long long)t * STEP_HOURS * 3600);
    std::tm tm = *std::localtime(&tt);
    char buf[32];
    std::strftime(buf, sizeof(buf), "%m-%d %H:%M", &tm);
    return buf;
}

void seedIfNeeded(Db& db) {
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);");
    db.exec("CREATE TABLE IF NOT EXISTS grid_data (time_idx INTEGER, layer TEXT, data TEXT, "
            "PRIMARY KEY (time_idx, layer));");
    db.exec("CREATE TABLE IF NOT EXISTS stations (id INTEGER PRIMARY KEY, name TEXT, league TEXT, "
            "lat REAL, lng REAL);");
    db.exec("CREATE TABLE IF NOT EXISTS alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, time_idx INTEGER, "
            "station_id INTEGER, level TEXT, risk REAL, message TEXT, acked INTEGER DEFAULT 0, "
            "signal TEXT DEFAULT '', status TEXT DEFAULT '待会商');");
    db.exec("CREATE TABLE IF NOT EXISTS fire_hotspots (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, "
            "league TEXT, lat REAL, lng REAL, count INTEGER, cause TEXT, note TEXT);");
    db.exec("CREATE TABLE IF NOT EXISTS satellite_fires (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, "
            "kind TEXT, source TEXT, confidence TEXT, lat REAL, lng REAL, brightness REAL, time_label TEXT);");

    // 老数据库升级：station_readings 没有 landcover 列 → 删表重建
    bool hasLandcover = false;
    db.query("PRAGMA table_info(station_readings)", [&](const std::vector<std::string>& row) {
        if (row.size() >= 2 && row[1] == "landcover") hasLandcover = true;
    });
    if (!hasLandcover) db.exec("DROP TABLE IF EXISTS station_readings;");
    db.exec("CREATE TABLE IF NOT EXISTS station_readings (time_idx INTEGER, station_id INTEGER, "
            "temp REAL, humidity REAL, wind REAL, veg REAL, rain REAL, risk REAL, "
            "landcover INTEGER DEFAULT 2, PRIMARY KEY (time_idx, station_id));");

    // 老数据库升级：alerts 没有 signal 列 → 删表重建（预警数据由 seed 重新生成）
    bool hasSignal = false;
    db.query("PRAGMA table_info(alerts)", [&](const std::vector<std::string>& row) {
        if (row.size() >= 2 && row[1] == "signal") hasSignal = true;
    });
    if (!hasSignal) db.exec("DROP TABLE IF EXISTS alerts;");
    db.exec("CREATE TABLE IF NOT EXISTS alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, time_idx INTEGER, "
            "station_id INTEGER, level TEXT, risk REAL, message TEXT, acked INTEGER DEFAULT 0, "
            "signal TEXT DEFAULT '', status TEXT DEFAULT '待会商');");

    seedHotspots(db);
    seedSatelliteFires(db);

    std::time_t now = std::time(nullptr);
    std::tm tmNow = *std::localtime(&now);
    char today[16];
    std::strftime(today, sizeof(today), "%Y-%m-%d", &tmNow);

    // 今天已经生成过 且 表结构版本一致 → 直接用数据库里的数据
    std::string seedDate = db.queryText("SELECT value FROM meta WHERE key='seed_date'", "");
    std::string schemaVer = db.queryText("SELECT value FROM meta WHERE key='schema_version'", "");
    if (seedDate == today && schemaVer == SCHEMA_VERSION &&
        db.queryInt("SELECT COUNT(*) FROM grid_data", 0) > 0) {
        return;
    }

    std::cout << "[seed] generating synthetic dataset for " << today << " ..." << std::endl;

    db.exec("BEGIN;");
    try {
        db.exec("DELETE FROM grid_data; DELETE FROM station_readings; DELETE FROM alerts; "
                "DELETE FROM stations; DELETE FROM meta; DELETE FROM fire_hotspots; "
                "DELETE FROM satellite_fires;");

        // 基础时间 = 当前时间向下取整到 3 小时
        std::tm baseTm = tmNow;
        baseTm.tm_hour = (baseTm.tm_hour / STEP_HOURS) * STEP_HOURS;
        baseTm.tm_min = 0;
        baseTm.tm_sec = 0;
        long long baseEpoch = (long long)std::mktime(&baseTm);
        int baseHour = baseTm.tm_hour;

        // 有真实气象数据（weather_grid.json）就用它的时间轴和要素，否则用合成数据
        loadWeather();
        if (g_wx.ok) baseEpoch = g_wx.baseEpoch;

        for (const StationDef& s : stationDefs()) {
            db.execParams("INSERT INTO stations (id, name, league, lat, lng) VALUES (?,?,?,?,?)",
                          { std::to_string(s.id), s.name, s.league,
                            std::to_string(s.lat), std::to_string(s.lng) });
        }

        std::vector<double> landcoverGrid = makeLandcoverGrid();     // 土地覆被（城市/农田/草原/森林/荒漠）
        std::vector<int> riskLc = makeRiskLandcoverGrid();           // 火险用的地表类型（周边主要非城市类型）

        std::vector<std::vector<double>> stationRisk(stationDefs().size(),
                                                     std::vector<double>(TIME_STEPS, 0.0));

        for (int t = 0; t < TIME_STEPS; ++t) {
            std::vector<double> temp, humidity, wind, rain;
            if (g_wx.ok) {
                temp = g_wx.temp[t];
                humidity = g_wx.humidity[t];
                wind = g_wx.wind[t];
                rain = g_wx.rain[t];
            } else {
                temp = makeTemp(t, baseHour);
                humidity = makeHumidity(t, temp);
                wind = makeWind(t);
                rain = makeRain(t);
            }
            std::vector<double> veg = makeVeg();

            // 风矢量（u/v）：真实数据带风向就用真实分量，否则按风速合成方向场
            std::vector<double> windU, windV;
            if (g_wx.ok && g_wx.hasWindUV) {
                windU = g_wx.windU[t];
                windV = g_wx.windV[t];
            } else {
                makeWindUV(t, wind, windU, windV);
            }

            std::vector<double> fire(temp.size());
            for (size_t i = 0; i < fire.size(); ++i) {
                fire[i] = round1(fireRisk(temp[i], humidity[i], wind[i], veg[i], rain[i], riskLc[i]));
            }

            auto insertGrid = [&](const char* layer, const std::vector<double>& g) {
                json arr = json::array();
                for (double v : g) arr.push_back(v);
                db.execParams("INSERT INTO grid_data (time_idx, layer, data) VALUES (?,?,?)",
                              { std::to_string(t), layer, arr.dump() });
            };
            insertGrid("temp", temp);
            insertGrid("humidity", humidity);
            insertGrid("wind", wind);
            insertGrid("wind_u", windU);
            insertGrid("wind_v", windV);
            insertGrid("veg", veg);
            insertGrid("rain", rain);
            insertGrid("fire", fire);
            if (t == 0) insertGrid("landcover", landcoverGrid);   // 土地覆被不随时间变，只存一份

            // 站点读数 = 从同一张网格上按经纬度采样（双线性插值）
            for (size_t s = 0; s < stationDefs().size(); ++s) {
                const StationDef& st = stationDefs()[s];
                int lc = landCoverAroundGeo(st.lat, st.lng);
                double tv = round1(sampleGrid(temp, GRID_ROWS, GRID_COLS, GRID_SOUTH, GRID_WEST,
                                              GRID_NORTH, GRID_EAST, st.lat, st.lng));
                double hv = round1(sampleGrid(humidity, GRID_ROWS, GRID_COLS, GRID_SOUTH, GRID_WEST,
                                              GRID_NORTH, GRID_EAST, st.lat, st.lng));
                double wv = round1(sampleGrid(wind, GRID_ROWS, GRID_COLS, GRID_SOUTH, GRID_WEST,
                                              GRID_NORTH, GRID_EAST, st.lat, st.lng));
                double vv = round1(sampleGrid(veg, GRID_ROWS, GRID_COLS, GRID_SOUTH, GRID_WEST,
                                              GRID_NORTH, GRID_EAST, st.lat, st.lng));
                double rv = round1(sampleGrid(rain, GRID_ROWS, GRID_COLS, GRID_SOUTH, GRID_WEST,
                                              GRID_NORTH, GRID_EAST, st.lat, st.lng));
                double risk = round1(fireRisk(tv, hv, wv, vv, rv, lc));
                stationRisk[s][t] = risk;

                db.execParams("INSERT INTO station_readings "
                              "(time_idx, station_id, temp, humidity, wind, veg, rain, risk, landcover) "
                              "VALUES (?,?,?,?,?,?,?,?,?)",
                              { std::to_string(t), std::to_string(st.id),
                                fmt1(tv), fmt1(hv), fmt1(wv), fmt1(vv), fmt1(rv), fmt1(risk),
                                std::to_string(lc) });
            }
        }

        // 警报：每个站点取未来 72 小时的火险峰值，达到"关注"及以上就记一条
        for (size_t s = 0; s < stationDefs().size(); ++s) {
            int peakT = 0;
            double peak = -1.0;
            for (int t = 0; t < TIME_STEPS; ++t) {
                if (stationRisk[s][t] > peak) {
                    peak = stationRisk[s][t];
                    peakT = t;
                }
            }
            std::string level = riskLevel(peak);
            if (level == "低" || level == "较低") continue;   // 达到「较高」及以上才发预警

            std::string signal = signalFor(peak);
            std::string advice;
            if (level == "极高") advice = "严禁一切野外用火，加密巡护并做好应急准备。";
            else if (level == "高") advice = "严格管控野外用火，加强巡护瞭望。";
            else advice = "注意天气变化，做好防火巡查。";

            const StationDef& st = stationDefs()[s];
            std::string message = std::string(st.name) + "：未来 72 小时火险气象等级最高 " + level
                                + "（指数 " + fmt1(peak) + "，预计出现在 " + stepLabel(baseEpoch, peakT)
                                + "），" + advice;

            db.execParams("INSERT INTO alerts (time_idx, station_id, level, risk, message, acked, signal, status) "
                          "VALUES (?,?,?,?,?,0,?,?)",
                          { std::to_string(peakT), std::to_string(st.id), level, fmt1(peak), message,
                            signal, "待会商" });
        }

        // 历史常起火点（随种子数据一起写入）
        for (const HotspotDef& h : hotspotDefs()) {
            db.execParams("INSERT INTO fire_hotspots (name, league, lat, lng, count, cause, note) "
                          "VALUES (?,?,?,?,?,?,?)",
                          { h.name, h.league, std::to_string(h.lat), std::to_string(h.lng),
                            std::to_string(h.count), h.cause, h.note });
        }

        // 卫星火点（模拟风云三号/四号热源点，含蒙古国境外火）
        for (const SatFireDef& f : satFireDefs()) {
            db.execParams("INSERT INTO satellite_fires (name, kind, source, confidence, lat, lng, brightness, time_label) "
                          "VALUES (?,?,?,?,?,?,?,?)",
                          { f.name, f.kind, f.source, f.confidence, std::to_string(f.lat),
                            std::to_string(f.lng), std::to_string(f.brightness), f.timeLabel });
        }

        db.execParams("INSERT INTO meta (key, value) VALUES ('base_time', ?)",
                      { std::to_string(baseEpoch) });
        {
            std::string src = g_wx.ok ? g_wx.source : std::string("模拟数据（合成）");
            db.execParams("INSERT INTO meta (key, value) VALUES ('data_source', ?)", { src });
        }
        db.execParams("INSERT INTO meta (key, value) VALUES ('seed_date', ?)", { today });
        db.execParams("INSERT INTO meta (key, value) VALUES ('schema_version', ?)", { SCHEMA_VERSION });
        db.exec("COMMIT;");
    } catch (...) {
        db.exec("ROLLBACK;");
        throw;
    }

    std::cout << "[seed] done. alerts: " << db.queryInt("SELECT COUNT(*) FROM alerts", 0)
              << ", hotspots: " << db.queryInt("SELECT COUNT(*) FROM fire_hotspots", 0) << std::endl;
}
