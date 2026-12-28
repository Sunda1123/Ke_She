#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00   // 让 MinGW 暴露 CreateFile2 等 Win10 API（httplib 需要）
#endif

#include "httplib.h"
#include "json.hpp"
#include "db.h"
#include "gen.h"
#include "risk.h"
#include "land.h"
#include "auth.h"
#include "live.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <filesystem>
#include <iostream>
#include <string>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#endif

using json = nlohmann::json;
namespace fs = std::filesystem;

// ============ 图层定义（图例 / 色谱 / 数值范围） ============
struct ColorStop { double t; const char* color; };
struct Category { int value; const char* name; const char* color; };

// 土地覆被图例：MCD12Q1 IGBP 17 类（名字 / 配色都来自 land.h，前后端只有这一份定义）
static std::vector<Category> landcoverCategories() {
    std::vector<Category> cats;
    for (int c = 0; c <= 16; ++c) {
        cats.push_back({ c, landCoverName(c), landCoverColor(c) });
    }
    return cats;
}
struct LayerDef {
    const char* id;
    const char* name;
    const char* unit;
    double vmin;
    double vmax;
    double opacity;      // 叠加在地图上的整体透明度
    std::vector<ColorStop> stops;
    bool categorical = false;              // 分类图层（土地覆被）：值直接是类别编码
    std::vector<Category> categories;
};

static const std::vector<LayerDef>& layerDefs() {
    static const std::vector<LayerDef> layers = {
        { "temp", "温度", "℃", -25, 38, 0.62,
          { {0, "#3b4cc0"}, {0.25, "#21a0f6"}, {0.5, "#3ee07a"}, {0.72, "#ffd24a"}, {0.88, "#ff8a3d"}, {1, "#ff3b30"} } },
        { "humidity", "相对湿度", "%", 8, 96, 0.58,
          { {0, "#b45309"}, {0.3, "#f2c14e"}, {0.55, "#86d96b"}, {0.78, "#38bdf8"}, {1, "#1d4ed8"} } },
        { "wind", "风速", "m/s", 0, 14, 0.56,
          { {0, "#1e3a8a"}, {0.3, "#0ea5e9"}, {0.55, "#22c55e"}, {0.75, "#facc15"}, {0.9, "#f97316"}, {1, "#dc2626"} } },
        { "veg", "植被覆盖度", "%", 3, 98, 0.55,
          { {0, "#c9b27c"}, {0.35, "#a3c45a"}, {0.7, "#3d9a3a"}, {1, "#14532d"} } },
        { "rain", "降水量(3小时)", "mm", 0, 26, 0.72,
          { {0, "#bae6fd"}, {0.25, "#38bdf8"}, {0.5, "#2563eb"}, {0.75, "#7c3aed"}, {1, "#c026d3"} } },
        { "fire", "火险指数", "", 0, 100, 0.62,
          { {0, "#22c55e"}, {0.3, "#a3e635"}, {0.5, "#facc15"}, {0.7, "#f97316"}, {0.85, "#ef4444"}, {1, "#7f1d1d"} } },
        // 土地覆被：前端直接显示 MODIS 原图（NASA GIBS 渲染的 500 m 分类影像），
        // 后端这张 198×354 的分类网格用于火险计算与站点地表类型
        { "landcover", "土地覆被", "", 0, 16, 0.82, {},
          true, landcoverCategories() },
    };
    return layers;
}

static const LayerDef* findLayer(const std::string& id) {
    for (const auto& l : layerDefs()) {
        if (id == l.id) return &l;
    }
    return nullptr;
}

static json layerJson(const LayerDef& l) {
    json stops = json::array();
    for (const auto& s : l.stops) stops.push_back({ {"t", s.t}, {"color", s.color} });

    json out = {
        {"id", l.id}, {"name", l.name}, {"unit", l.unit},
        {"min", l.vmin}, {"max", l.vmax}, {"opacity", l.opacity},
        {"stops", stops},
        {"categorical", l.categorical}
    };
    if (l.categorical) {
        json cats = json::array();
        for (const auto& c : l.categories) {
            cats.push_back({ {"value", c.value}, {"name", c.name}, {"color", c.color} });
        }
        out["categories"] = cats;
    }
    return out;
}

// ============ 路径：以 server.exe 为坐标找项目根目录 ============
static fs::path exeDir() {
#ifdef _WIN32
    char buf[MAX_PATH];
    DWORD n = GetModuleFileNameA(nullptr, buf, MAX_PATH);
    return fs::path(std::string(buf, n)).parent_path();
#else
    return fs::current_path();
#endif
}

static fs::path projectRoot() {
    fs::path d = exeDir();
    if (d.filename() == "backend") return d.parent_path();   // backend/server.exe → Ke_She2/
    return d;
}

// ============ 小工具 ============
static void sendJson(httplib::Response& res, const json& body, int status = 200) {
    res.status = status;
    res.set_content(body.dump(), "application/json; charset=utf-8");
}

static int paramT(const httplib::Request& req) {
    if (!req.has_param("t")) return 0;
    return std::atoi(req.get_param_value("t").c_str());
}

static bool parseBody(const httplib::Request& req, json& out) {
    out = json::parse(req.body, nullptr, false);
    return !out.is_discarded() && out.is_object();
}

static double round1(double v) { return std::round(v * 10.0) / 10.0; }

static std::string fmt1(double v) {
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%.1f", v);
    return buf;
}

// 需要管理员身份：没登录 401、角色不对 403。返回 true 表示放行
static bool requireAdmin(Db& db, const httplib::Request& req, httplib::Response& res) {
    json user = auth::currentUser(db, req);
    if (user.is_null()) {
        sendJson(res, { {"error", "未登录，请先登录管理员账号"} }, 401);
        return false;
    }
    if (user.value("role", "") != "admin") {
        sendJson(res, { {"error", "需要管理员权限"} }, 403);
        return false;
    }
    return true;
}

// ============ 站点工具 ============
static std::string adviceFor(const std::string& level) {
    if (level == "极高") return "严禁一切野外用火，加密巡护并做好应急准备。";
    if (level == "高") return "严格管控野外用火，加强巡护瞭望。";
    if (level == "较高") return "注意天气变化，做好防火巡查。";
    return "保持常规监测。";
}

// 从 grid_data 取某时次某图层的网格数值
static std::vector<double> loadGrid(Db& db, int t, const char* layer) {
    std::string s = db.queryText("SELECT data FROM grid_data WHERE time_idx=" + std::to_string(t) +
                                 " AND layer='" + layer + "'", "");
    std::vector<double> out;
    if (s.empty()) return out;
    json arr = json::parse(s, nullptr, false);
    if (arr.is_discarded() || !arr.is_array()) return out;
    out.reserve(arr.size());
    for (const auto& v : arr) out.push_back(v.get<double>());
    return out;
}

// 按站点经纬度从网格采样，重算该站点全部时次的读数；顺带重建它的警报
static void rebuildStationData(Db& db, int stationId, const std::string& name, double lat, double lng) {
    std::string sid = std::to_string(stationId);
    db.exec("DELETE FROM station_readings WHERE station_id=" + sid + ";");
    db.exec("DELETE FROM alerts WHERE station_id=" + sid + ";");

    int lc = landCoverAroundGeo(lat, lng);   // 周边主要非城市地表类型（决定可燃物系数）

    double peak = -1.0;
    int peakT = 0;

    db.exec("BEGIN;");
    try {
        for (int t = 0; t < TIME_STEPS; ++t) {
            std::vector<double> temp = loadGrid(db, t, "temp");
            std::vector<double> hum = loadGrid(db, t, "humidity");
            std::vector<double> wind = loadGrid(db, t, "wind");
            std::vector<double> veg = loadGrid(db, t, "veg");
            std::vector<double> rain = loadGrid(db, t, "rain");
            if (temp.empty() || hum.empty() || wind.empty() || veg.empty() || rain.empty()) continue;

            auto sample = [&](const std::vector<double>& g) {
                return round1(sampleGrid(g, GRID_ROWS, GRID_COLS, GRID_SOUTH, GRID_WEST,
                                         GRID_NORTH, GRID_EAST, lat, lng));
            };
            double tv = sample(temp), hv = sample(hum), wv = sample(wind),
                   vv = sample(veg), rv = sample(rain);
            double risk = round1(fireRisk(tv, hv, wv, vv, rv, lc));

            db.execParams("INSERT INTO station_readings "
                          "(time_idx, station_id, temp, humidity, wind, veg, rain, risk, landcover) "
                          "VALUES (?,?,?,?,?,?,?,?,?)",
                          { std::to_string(t), sid, fmt1(tv), fmt1(hv), fmt1(wv),
                            fmt1(vv), fmt1(rv), fmt1(risk), std::to_string(lc) });

            if (risk > peak) { peak = risk; peakT = t; }
        }

        if (peak >= 0) {
            std::string level = riskLevel(peak);
            if (level != "低" && level != "较低") {
                std::string signal = signalFor(peak);
                std::string msg = name + "：未来 72 小时火险气象等级最高 " + level +
                                  "（指数 " + fmt1(peak) + "，预计出现在 " + stepLabel(baseTime(db), peakT) +
                                  "），" + adviceFor(level);
                db.execParams("INSERT INTO alerts (time_idx, station_id, level, risk, message, acked, signal, status) "
                              "VALUES (?,?,?,?,?,0,?,?)",
                              { std::to_string(peakT), sid, level, fmt1(peak), msg, signal, "待会商" });
            }
        }
        db.exec("COMMIT;");
    } catch (...) {
        db.exec("ROLLBACK;");
        throw;
    }
}

// 两点球面距离（km），用于「点击地图找最近站点」
static double haversineKm(double lat1, double lng1, double lat2, double lng2) {
    const double PI = 3.14159265358979323846;
    const double R = 6371.0;
    double dLat = (lat2 - lat1) * PI / 180.0;
    double dLng = (lng2 - lng1) * PI / 180.0;
    double a = std::sin(dLat / 2) * std::sin(dLat / 2) +
               std::cos(lat1 * PI / 180.0) * std::cos(lat2 * PI / 180.0) *
               std::sin(dLng / 2) * std::sin(dLng / 2);
    return 2.0 * R * std::asin(std::min(1.0, std::sqrt(a)));
}

int main() {
    try {
        fs::path root = projectRoot();
        fs::path dataDir = root / "data";
        fs::path publicDir = root / "public";
        fs::create_directories(dataDir);

        if (!fs::exists(publicDir / "index.html")) {
            std::cerr << "[error] public/index.html not found under: " << root.string() << std::endl;
            return 1;
        }

        std::string dbPath = (dataDir / "fire.db").string();
        setGeodataDir((publicDir / "data").string());   // 土地覆被 / 气象数据文件目录
        setWeatherDir((publicDir / "data").string());
        Db db(dbPath);
        seedIfNeeded(db);
        auth::initTables(db);
        db.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('live_tick','0');");

        // 启动后台「实时模拟」线程（每 10 秒轻微扰动 t=0 的站点读数）
        live::start(dbPath);

        httplib::Server svr;

        // ---------- GET /api/meta：图层配置 + 时间轴 ----------
        svr.Get("/api/meta", [&](const httplib::Request&, httplib::Response& res) {
            long long base = baseTime(db);
            json times = json::array();
            for (int t = 0; t < TIME_STEPS; ++t) times.push_back(stepLabel(base, t));

            json layers = json::array();
            for (const auto& l : layerDefs()) layers.push_back(layerJson(l));

            sendJson(res, {
                {"title", "内蒙古森林草原火灾气象预警"},
                {"bbox", {GRID_SOUTH, GRID_WEST, GRID_NORTH, GRID_EAST}},
                {"rows", GRID_ROWS}, {"cols", GRID_COLS},
                {"steps", TIME_STEPS}, {"stepHours", STEP_HOURS},
                {"baseTime", base},
                {"times", times},
                {"dataSource", db.queryText("SELECT value FROM meta WHERE key='data_source'", "模拟数据")},
                {"layers", layers}
            });
        });

        // ---------- GET /api/layers/{layer}?t=0：某个时次的一张网格 ----------
        svr.Get(R"(/api/layers/([a-z]+))", [&](const httplib::Request& req, httplib::Response& res) {
            std::string layerId = req.matches[1];
            if (!findLayer(layerId)) {
                sendJson(res, { {"error", "unknown layer: " + layerId} }, 400);
                return;
            }
            int t = paramT(req);
            if (t < 0 || t >= TIME_STEPS) {
                sendJson(res, { {"error", "invalid t"} }, 400);
                return;
            }

            bool isLandcover = (layerId == "landcover");
            std::string valuesJson;
            if (isLandcover) {
                // 土地覆被不随时间变：只存了一份（t=0），用 4 倍精细网格 LC_ROWS × LC_COLS
                valuesJson = db.queryText("SELECT data FROM grid_data WHERE layer='landcover' "
                                          "ORDER BY time_idx LIMIT 1", "");
            } else {
                valuesJson = db.queryText(
                    "SELECT data FROM grid_data WHERE time_idx=" + std::to_string(t) +
                    " AND layer='" + layerId + "'", "");
            }
            if (valuesJson.empty()) {
                sendJson(res, { {"error", "no data for this layer/time"} }, 404);
                return;
            }

            json body = {
                {"layer", layerId}, {"t", t},
                {"label", stepLabel(baseTime(db), t)},
                {"rows", isLandcover ? LC_ROWS : GRID_ROWS},
                {"cols", isLandcover ? LC_COLS : GRID_COLS},
                {"values", json::parse(valuesJson)}
            };
            // 风速图层额外附带风向矢量分量 u（向东）/ v（向北，m/s），前端画风场流线动画
            if (layerId == "wind") {
                std::string uJson = db.queryText(
                    "SELECT data FROM grid_data WHERE time_idx=" + std::to_string(t) +
                    " AND layer='wind_u'", "");
                std::string vJson = db.queryText(
                    "SELECT data FROM grid_data WHERE time_idx=" + std::to_string(t) +
                    " AND layer='wind_v'", "");
                if (!uJson.empty() && !vJson.empty()) {
                    body["u"] = json::parse(uJson);
                    body["v"] = json::parse(vJson);
                }
            }
            sendJson(res, body);
        });

        // ---------- GET /api/stations?t=0：某时次全部站点读数（按火险降序） ----------
        svr.Get("/api/stations", [&](const httplib::Request& req, httplib::Response& res) {
            int t = paramT(req);
            if (t < 0 || t >= TIME_STEPS) {
                sendJson(res, { {"error", "invalid t"} }, 400);
                return;
            }

            json stations = json::array();
            db.query(
                "SELECT s.id, s.name, s.league, s.lat, s.lng, "
                "r.temp, r.humidity, r.wind, r.veg, r.rain, r.risk, r.landcover "
                "FROM station_readings r JOIN stations s ON s.id = r.station_id "
                "WHERE r.time_idx = " + std::to_string(t) + " ORDER BY r.risk DESC",
                [&](const std::vector<std::string>& row) {
                    double risk = std::stod(row[10]);
                    int lc = (int)std::stoi(row[11]);
                    stations.push_back({
                        {"id", std::stoi(row[0])}, {"name", row[1]}, {"league", row[2]},
                        {"lat", std::stod(row[3])}, {"lng", std::stod(row[4])},
                        {"temp", std::stod(row[5])}, {"humidity", std::stod(row[6])},
                        {"wind", std::stod(row[7])}, {"veg", std::stod(row[8])},
                        {"rain", std::stod(row[9])}, {"risk", risk},
                        {"level", riskLevel(risk)},
                        {"landcover", lc}, {"landcoverName", landCoverName(lc)}
                    });
                });

            sendJson(res, {
                {"t", t}, {"label", stepLabel(baseTime(db), t)}, {"stations", stations}
            });
        });

        // ---------- GET /api/stations/{id}/history：某站 24 个时次的完整序列（画折线图用） ----------
        svr.Get(R"(/api/stations/(\d+)/history)", [&](const httplib::Request& req, httplib::Response& res) {
            int id = std::stoi(req.matches[1]);
            std::string sid = std::to_string(id);

            std::string name = db.queryText("SELECT name FROM stations WHERE id=" + sid, "");
            if (name.empty()) {
                sendJson(res, { {"error", "station not found"} }, 404);
                return;
            }

            long long base = baseTime(db);
            json times = json::array();
            for (int t = 0; t < TIME_STEPS; ++t) times.push_back(stepLabel(base, t));

            json temp = json::array(), humidity = json::array(), wind = json::array(),
                 veg = json::array(), rain = json::array(), risk = json::array();

            db.query("SELECT time_idx, temp, humidity, wind, veg, rain, risk FROM station_readings "
                     "WHERE station_id=" + sid + " ORDER BY time_idx",
                     [&](const std::vector<std::string>& row) {
                         temp.push_back(std::stod(row[1]));
                         humidity.push_back(std::stod(row[2]));
                         wind.push_back(std::stod(row[3]));
                         veg.push_back(std::stod(row[4]));
                         rain.push_back(std::stod(row[5]));
                         risk.push_back(std::stod(row[6]));
                     });

            sendJson(res, {
                {"stationId", id}, {"name", name}, {"times", times},
                {"series", {
                    {"temp", temp}, {"humidity", humidity}, {"wind", wind},
                    {"veg", veg}, {"rain", rain}, {"risk", risk}
                }}
            });
        });

        // ---------- GET /api/nearest?lat=&lng=：离点击点最近的站点 ----------
        svr.Get("/api/nearest", [&](const httplib::Request& req, httplib::Response& res) {
            if (!req.has_param("lat") || !req.has_param("lng")) {
                sendJson(res, { {"error", "lat and lng are required"} }, 400);
                return;
            }
            double lat = std::atof(req.get_param_value("lat").c_str());
            double lng = std::atof(req.get_param_value("lng").c_str());

            json best = nullptr;
            double bestDist = 1e18;
            db.query("SELECT id, name, league, lat, lng FROM stations",
                     [&](const std::vector<std::string>& row) {
                         double slat = std::stod(row[3]);
                         double slng = std::stod(row[4]);
                         double d = haversineKm(lat, lng, slat, slng);
                         if (d < bestDist) {
                             bestDist = d;
                             best = { {"id", std::stoi(row[0])}, {"name", row[1]}, {"league", row[2]},
                                      {"lat", slat}, {"lng", slng} };
                         }
                     });

            if (best.is_null()) {
                sendJson(res, { {"error", "no stations"} }, 404);
                return;
            }
            best["distanceKm"] = std::round(bestDist * 10.0) / 10.0;
            sendJson(res, { {"station", best} });
        });

        // ---------- POST /api/stations：新增监测站（管理员） ----------
        svr.Post("/api/stations", [&](const httplib::Request& req, httplib::Response& res) {
            if (!requireAdmin(db, req, res)) return;

            json body;
            if (!parseBody(req, body)) {
                sendJson(res, { {"error", "请求体必须是 JSON"} }, 400);
                return;
            }
            std::string name = body.value("name", "");
            std::string league = body.value("league", "");
            double lat = body.value("lat", 0.0);
            double lng = body.value("lng", 0.0);

            if (name.empty()) { sendJson(res, { {"error", "站点名称不能为空"} }, 400); return; }
            if (lat < GRID_SOUTH || lat > GRID_NORTH || lng < GRID_WEST || lng > GRID_EAST) {
                sendJson(res, { {"error", "站点需位于模型范围内（纬度 37.5~53.5，经度 97~126）"} }, 400);
                return;
            }

            db.execParams("INSERT INTO stations (name, league, lat, lng) VALUES (?,?,?,?)",
                          { name, league, fmt1(lat), fmt1(lng) });
            long long newId = db.lastInsertRowId();
            rebuildStationData(db, (int)newId, name, lat, lng);

            sendJson(res, { {"ok", true}, {"id", newId} });
        });

        // ---------- PUT /api/stations/{id}：修改站点（管理员） ----------
        svr.Put(R"(/api/stations/(\d+))", [&](const httplib::Request& req, httplib::Response& res) {
            if (!requireAdmin(db, req, res)) return;

            int id = std::stoi(req.matches[1]);
            std::string sid = std::to_string(id);

            json oldRow = nullptr;
            db.query("SELECT name, league, lat, lng FROM stations WHERE id=" + sid,
                     [&](const std::vector<std::string>& row) {
                         oldRow = { {"name", row[0]}, {"league", row[1]},
                                    {"lat", std::stod(row[2])}, {"lng", std::stod(row[3])} };
                     });
            if (oldRow.is_null()) { sendJson(res, { {"error", "站点不存在"} }, 404); return; }

            json body;
            if (!parseBody(req, body)) {
                sendJson(res, { {"error", "请求体必须是 JSON"} }, 400);
                return;
            }

            std::string name = body.value("name", oldRow["name"].get<std::string>());
            std::string league = body.value("league", oldRow["league"].get<std::string>());
            double lat = body.value("lat", oldRow["lat"].get<double>());
            double lng = body.value("lng", oldRow["lng"].get<double>());

            if (name.empty()) { sendJson(res, { {"error", "站点名称不能为空"} }, 400); return; }
            if (lat < GRID_SOUTH || lat > GRID_NORTH || lng < GRID_WEST || lng > GRID_EAST) {
                sendJson(res, { {"error", "站点需位于模型范围内（纬度 37.5~53.5，经度 97~126）"} }, 400);
                return;
            }

            bool moved = std::fabs(lat - oldRow["lat"].get<double>()) > 1e-6 ||
                         std::fabs(lng - oldRow["lng"].get<double>()) > 1e-6;

            db.execParams("UPDATE stations SET name=?, league=?, lat=?, lng=? WHERE id=?",
                          { name, league, fmt1(lat), fmt1(lng), sid });
            if (moved) rebuildStationData(db, id, name, lat, lng);

            sendJson(res, { {"ok", true}, {"id", id} });
        });

        // ---------- DELETE /api/stations/{id}：删除站点（管理员） ----------
        svr.Delete(R"(/api/stations/(\d+))", [&](const httplib::Request& req, httplib::Response& res) {
            if (!requireAdmin(db, req, res)) return;

            int id = std::stoi(req.matches[1]);
            std::string sid = std::to_string(id);
            if (db.queryInt("SELECT COUNT(*) FROM stations WHERE id=" + sid, 0) == 0) {
                sendJson(res, { {"error", "站点不存在"} }, 404);
                return;
            }

            db.exec("DELETE FROM station_readings WHERE station_id=" + sid + ";");
            db.exec("DELETE FROM alerts WHERE station_id=" + sid + ";");
            db.exec("DELETE FROM stations WHERE id=" + sid + ";");
            sendJson(res, { {"ok", true}, {"id", id} });
        });

        // ---------- GET /api/hotspots：历史常起火点 ----------
        svr.Get("/api/hotspots", [&](const httplib::Request&, httplib::Response& res) {
            json hotspots = json::array();
            db.query(
                "SELECT id, name, league, lat, lng, count, cause, note FROM fire_hotspots "
                "ORDER BY count DESC, id ASC",
                [&](const std::vector<std::string>& row) {
                    hotspots.push_back({
                        {"id", std::stoi(row[0])}, {"name", row[1]}, {"league", row[2]},
                        {"lat", std::stod(row[3])}, {"lng", std::stod(row[4])},
                        {"count", std::stoi(row[5])}, {"cause", row[6]}, {"note", row[7]}
                    });
                });
            sendJson(res, { {"hotspots", hotspots} });
        });

        // ---------- GET /api/fire-points：卫星火点（模拟风云三号/四号，含蒙古国境外火） ----------
        svr.Get("/api/fire-points", [&](const httplib::Request&, httplib::Response& res) {
            json fires = json::array();
            db.query(
                "SELECT id, name, kind, source, confidence, lat, lng, brightness, time_label "
                "FROM satellite_fires ORDER BY (kind='境外') DESC, id ASC",
                [&](const std::vector<std::string>& row) {
                    fires.push_back({
                        {"id", std::stoi(row[0])}, {"name", row[1]}, {"kind", row[2]},
                        {"source", row[3]}, {"confidence", row[4]},
                        {"lat", std::stod(row[5])}, {"lng", std::stod(row[6])},
                        {"brightness", std::stod(row[7])}, {"time", row[8]}
                    });
                });
            sendJson(res, { {"fires", fires} });
        });

        // ---------- GET /api/alerts：数据库里的火险警报 ----------
        svr.Get("/api/alerts", [&](const httplib::Request&, httplib::Response& res) {
            long long base = baseTime(db);
            json alerts = json::array();
            db.query(
                "SELECT a.id, a.station_id, s.name, s.league, s.lat, s.lng, "
                "a.time_idx, a.level, a.risk, a.message, a.acked, a.signal, a.status "
                "FROM alerts a JOIN stations s ON s.id = a.station_id ORDER BY a.risk DESC",
                [&](const std::vector<std::string>& row) {
                    int peakT = std::stoi(row[6]);
                    alerts.push_back({
                        {"id", std::stoi(row[0])}, {"stationId", std::stoi(row[1])},
                        {"name", row[2]}, {"league", row[3]},
                        {"lat", std::stod(row[4])}, {"lng", std::stod(row[5])},
                        {"timeIdx", peakT}, {"timeLabel", stepLabel(base, peakT)},
                        {"level", row[7]}, {"risk", std::stod(row[8])},
                        {"message", row[9]}, {"acked", row[10] == "1"},
                        {"signal", row[11]}, {"status", row[12]}
                    });
                });
            sendJson(res, { {"alerts", alerts} });
        });

        // ---------- POST /api/alerts/{id}/advance：预警状态流转（待会商→已签发→已发布→已确认） ----------
        svr.Post(R"(/api/alerts/(\d+)/advance)", [&](const httplib::Request& req, httplib::Response& res) {
            if (!requireAdmin(db, req, res)) return;

            int id = std::stoi(req.matches[1]);
            std::string status = db.queryText("SELECT status FROM alerts WHERE id=" + std::to_string(id), "");
            if (status.empty()) { sendJson(res, { {"error", "预警不存在"} }, 404); return; }

            std::string next;
            if (status == "待会商") next = "已签发";
            else if (status == "已签发") next = "已发布";
            else if (status == "已发布") next = "已确认";
            else { sendJson(res, { {"error", "已是最终状态"} }, 400); return; }

            if (next == "已确认") {
                db.exec("UPDATE alerts SET status='已确认', acked=1 WHERE id=" + std::to_string(id));
            } else {
                db.exec("UPDATE alerts SET status='" + next + "' WHERE id=" + std::to_string(id));
            }
            sendJson(res, { {"ok", true}, {"id", id}, {"status", next} });
        });

        // ---------- POST /api/alerts/{id}/ack：确认已处理（管理员，写数据库） ----------
        svr.Post(R"(/api/alerts/(\d+)/ack)", [&](const httplib::Request& req, httplib::Response& res) {
            if (!requireAdmin(db, req, res)) return;

            int id = std::stoi(req.matches[1]);
            db.exec("UPDATE alerts SET acked = 1, status='已确认' WHERE id = " + std::to_string(id));
            sendJson(res, { {"ok", true}, {"id", id} });
        });

        // ---------- GET /api/export/csv?t=0：导出该时次的站点火险日报 ----------
        svr.Get("/api/export/csv", [&](const httplib::Request& req, httplib::Response& res) {
            int t = paramT(req);
            if (t < 0 || t >= TIME_STEPS) {
                sendJson(res, { {"error", "invalid t"} }, 400);
                return;
            }

            std::string csv = "\xEF\xBB\xBF";   // UTF-8 BOM：Excel 打开中文不乱码
            csv += "站点,盟市,经度,纬度,温度(℃),相对湿度(%),风速(m/s),植被覆盖度(%),3小时降水(mm),火险指数,等级\r\n";

            db.query(
                "SELECT s.name, s.league, s.lng, s.lat, r.temp, r.humidity, r.wind, r.veg, r.rain, r.risk "
                "FROM station_readings r JOIN stations s ON s.id = r.station_id "
                "WHERE r.time_idx = " + std::to_string(t) + " ORDER BY r.risk DESC",
                [&](const std::vector<std::string>& row) {
                    double risk = std::stod(row[9]);
                    csv += row[0] + "," + row[1] + "," + row[2] + "," + row[3] + "," +
                           row[4] + "," + row[5] + "," + row[6] + "," + row[7] + "," +
                           row[8] + "," + fmt1(risk) + "," + riskLevel(risk) + "\r\n";
                });

            std::string fname = "fire_report_" + std::to_string(t) + ".csv";
            res.set_header("Content-Disposition", "attachment; filename=\"" + fname + "\"");
            res.set_content(csv, "text/csv; charset=utf-8");
        });

        // ---------- 登录 / 登出 / 当前用户 ----------
        svr.Post("/api/login", [&](const httplib::Request& req, httplib::Response& res) {
            json body;
            if (!parseBody(req, body)) {
                sendJson(res, { {"error", "请求体必须是 JSON"} }, 400);
                return;
            }
            std::string username = body.value("username", "");
            std::string password = body.value("password", "");
            std::string hash = auth::hashPassword(password);

            json user = nullptr;
            db.query("SELECT id, username, role FROM users WHERE username='" + username +
                     "' AND password_hash='" + hash + "'",
                     [&](const std::vector<std::string>& row) {
                         user = { {"id", std::stoi(row[0])}, {"username", row[1]}, {"role", row[2]} };
                     });

            if (user.is_null()) {
                sendJson(res, { {"error", "用户名或密码错误"} }, 401);
                return;
            }

            std::string token = auth::makeToken();
            db.execParams("INSERT INTO sessions (token, user_id, created_at) VALUES (?,?,?)",
                          { token, std::to_string(user["id"].get<int>()),
                            std::to_string((long long)std::time(nullptr)) });

            sendJson(res, {
                {"ok", true}, {"token", token},
                {"username", user["username"]}, {"role", user["role"]}
            });
        });

        svr.Post("/api/logout", [&](const httplib::Request& req, httplib::Response& res) {
            std::string token = auth::tokenFrom(req);
            if (!token.empty()) {
                db.exec("DELETE FROM sessions WHERE token='" + token + "';");
            }
            sendJson(res, { {"ok", true} });
        });

        svr.Get("/api/me", [&](const httplib::Request& req, httplib::Response& res) {
            json user = auth::currentUser(db, req);
            if (user.is_null()) {
                sendJson(res, { {"error", "未登录"} }, 401);
                return;
            }
            sendJson(res, { {"user", user} });
        });

        // ---------- GET /api/live：实时模拟心跳 ----------
        svr.Get("/api/live", [&](const httplib::Request&, httplib::Response& res) {
            long long tick = db.queryInt("SELECT value FROM meta WHERE key='live_tick'", 0);
            std::time_t now = std::time(nullptr);
            std::tm tm = *std::localtime(&now);
            char buf[16];
            std::strftime(buf, sizeof(buf), "%H:%M:%S", &tm);
            sendJson(res, { {"tick", tick}, {"time", buf}, {"intervalSec", 10} });
        });

        // ---------- 静态文件：public/ 下的页面、CSS、JS、图标 ----------
        svr.set_mount_point("/", publicDir.string());

        svr.set_logger([](const httplib::Request& req, const httplib::Response& res) {
            std::cout << req.method << " " << req.path << " -> " << res.status << std::endl;
        });

        int port = 8080;
        std::cout << "====================================================\n"
                  << " Fire weather server: http://localhost:" << port << "\n"
                  << " Project root: " << root.string() << "\n"
                  << " Login: admin / admin123 (write ops), viewer / viewer123 (read only)\n"
                  << " Stop with Ctrl+C\n"
                  << "====================================================\n";

        svr.listen("0.0.0.0", port);
    } catch (const std::exception& e) {
        std::cerr << "[fatal] " << e.what() << std::endl;
        return 1;
    }
    return 0;
}
