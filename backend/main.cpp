#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00   // 让 MinGW 暴露 CreateFile2 等 Win10 API（httplib 需要）
#endif

#include "httplib.h"
#include "json.hpp"
#include "db.h"
#include "gen.h"
#include "risk.h"

#include <cstdlib>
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
struct LayerDef {
    const char* id;
    const char* name;
    const char* unit;
    double vmin;
    double vmax;
    double opacity;      // 叠加在地图上的整体透明度
    std::vector<ColorStop> stops;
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
    return {
        {"id", l.id}, {"name", l.name}, {"unit", l.unit},
        {"min", l.vmin}, {"max", l.vmax}, {"opacity", l.opacity},
        {"stops", stops}
    };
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

static void sendJson(httplib::Response& res, const json& body, int status = 200) {
    res.status = status;
    res.set_content(body.dump(), "application/json; charset=utf-8");
}

static int paramT(const httplib::Request& req) {
    if (!req.has_param("t")) return 0;
    return std::atoi(req.get_param_value("t").c_str());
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

        Db db((dataDir / "fire.db").string());
        seedIfNeeded(db);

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

            std::string valuesJson = db.queryText(
                "SELECT data FROM grid_data WHERE time_idx=" + std::to_string(t) +
                " AND layer='" + layerId + "'", "");
            if (valuesJson.empty()) {
                sendJson(res, { {"error", "no data for this layer/time"} }, 404);
                return;
            }

            sendJson(res, {
                {"layer", layerId}, {"t", t},
                {"label", stepLabel(baseTime(db), t)},
                {"rows", GRID_ROWS}, {"cols", GRID_COLS},
                {"values", json::parse(valuesJson)}
            });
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
                "r.temp, r.humidity, r.wind, r.veg, r.rain, r.risk "
                "FROM station_readings r JOIN stations s ON s.id = r.station_id "
                "WHERE r.time_idx = " + std::to_string(t) + " ORDER BY r.risk DESC",
                [&](const std::vector<std::string>& row) {
                    double risk = std::stod(row[10]);
                    stations.push_back({
                        {"id", std::stoi(row[0])}, {"name", row[1]}, {"league", row[2]},
                        {"lat", std::stod(row[3])}, {"lng", std::stod(row[4])},
                        {"temp", std::stod(row[5])}, {"humidity", std::stod(row[6])},
                        {"wind", std::stod(row[7])}, {"veg", std::stod(row[8])},
                        {"rain", std::stod(row[9])}, {"risk", risk},
                        {"level", riskLevel(risk)}
                    });
                });

            sendJson(res, {
                {"t", t}, {"label", stepLabel(baseTime(db), t)}, {"stations", stations}
            });
        });

        // ---------- GET /api/alerts：数据库里的火险警报 ----------
        svr.Get("/api/alerts", [&](const httplib::Request&, httplib::Response& res) {
            long long base = baseTime(db);
            json alerts = json::array();
            db.query(
                "SELECT a.id, a.station_id, s.name, s.league, s.lat, s.lng, "
                "a.time_idx, a.level, a.risk, a.message, a.acked "
                "FROM alerts a JOIN stations s ON s.id = a.station_id ORDER BY a.risk DESC",
                [&](const std::vector<std::string>& row) {
                    int peakT = std::stoi(row[6]);
                    alerts.push_back({
                        {"id", std::stoi(row[0])}, {"stationId", std::stoi(row[1])},
                        {"name", row[2]}, {"league", row[3]},
                        {"lat", std::stod(row[4])}, {"lng", std::stod(row[5])},
                        {"timeIdx", peakT}, {"timeLabel", stepLabel(base, peakT)},
                        {"level", row[7]}, {"risk", std::stod(row[8])},
                        {"message", row[9]}, {"acked", row[10] == "1"}
                    });
                });
            sendJson(res, { {"alerts", alerts} });
        });

        // ---------- POST /api/alerts/{id}/ack：确认已处理（写数据库） ----------
        svr.Post(R"(/api/alerts/(\d+)/ack)", [&](const httplib::Request& req, httplib::Response& res) {
            int id = std::stoi(req.matches[1]);
            db.exec("UPDATE alerts SET acked = 1 WHERE id = " + std::to_string(id));
            sendJson(res, { {"ok", true}, {"id", id} });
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
                  << " Stop with Ctrl+C\n"
                  << "====================================================\n";

        svr.listen("0.0.0.0", port);
    } catch (const std::exception& e) {
        std::cerr << "[fatal] " << e.what() << std::endl;
        return 1;
    }
    return 0;
}
