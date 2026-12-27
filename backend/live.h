#pragma once
#include "db.h"
#include "gen.h"
#include "json.hpp"
#include "risk.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <random>
#include <string>
#include <thread>
#include <vector>

// ============ 实时模拟推进（后台线程） ============
// 服务启动后开一个后台线程，每 10 秒模拟一次「最新观测」：
//   以 t=0 的预报网格为基准值，给每个站点叠加一点随机抖动（温度 ±0.8、湿度 ±2、风速 ±0.5），
//   重算火险指数写回 station_readings（t=0 那行）；如果某站火险指数从「较高(62)」以下
//   跨到 62 以上、且没有未处理警报，就插入一条实时警报。
// 每次 tick 都会把 meta.live_tick +1；前端每 5 秒轮询 /api/live，看到 tick 变了就刷新站点/预警
// → 大屏"自己动起来"。因为每次都以网格基准值重新抖动，所以不会越漂越远。

namespace live {

inline double clampv(double v, double lo, double hi) { return v < lo ? lo : (v > hi ? hi : v); }
inline double round1(double v) { return std::round(v * 10.0) / 10.0; }

inline std::string fmt1(double v) {
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%.1f", v);
    return buf;
}

inline std::vector<double> loadGrid(Db& db, int t, const char* layer) {
    std::string s = db.queryText("SELECT data FROM grid_data WHERE time_idx=" + std::to_string(t) +
                                 " AND layer='" + layer + "'", "");
    std::vector<double> out;
    if (s.empty()) return out;
    nlohmann::json arr = nlohmann::json::parse(s, nullptr, false);
    if (arr.is_discarded() || !arr.is_array()) return out;
    out.reserve(arr.size());
    for (const auto& v : arr) out.push_back(v.get<double>());
    return out;
}

inline void tick(Db& db, std::mt19937& rng) {
    std::uniform_real_distribution<double> uni(-1.0, 1.0);

    // t=0 的预报网格作为基准
    std::vector<double> gTemp = loadGrid(db, 0, "temp");
    std::vector<double> gHum = loadGrid(db, 0, "humidity");
    std::vector<double> gWind = loadGrid(db, 0, "wind");
    std::vector<double> gVeg = loadGrid(db, 0, "veg");
    std::vector<double> gRain = loadGrid(db, 0, "rain");
    if (gTemp.empty() || gHum.empty() || gWind.empty() || gVeg.empty() || gRain.empty()) return;

    auto sample = [&](const std::vector<double>& g, double lat, double lng) {
        return sampleGrid(g, GRID_ROWS, GRID_COLS, GRID_SOUTH, GRID_WEST,
                          GRID_NORTH, GRID_EAST, lat, lng);
    };

    struct Row { int stationId; std::string name; double lat, lng, oldRisk; int landcover; };
    std::vector<Row> rows;
    db.query("SELECT r.station_id, s.name, s.lat, s.lng, r.risk, r.landcover "
             "FROM station_readings r JOIN stations s ON s.id = r.station_id "
             "WHERE r.time_idx = 0",
             [&](const std::vector<std::string>& r) {
                 rows.push_back({ std::stoi(r[0]), r[1], std::stod(r[2]), std::stod(r[3]),
                                  std::stod(r[4]), (int)std::stoi(r[5]) });
             });

    for (const Row& old : rows) {
        double baseT = sample(gTemp, old.lat, old.lng);
        double baseH = sample(gHum, old.lat, old.lng);
        double baseW = sample(gWind, old.lat, old.lng);
        double veg = round1(sample(gVeg, old.lat, old.lng));
        double rain = round1(sample(gRain, old.lat, old.lng));

        double temp = clampv(round1(baseT + uni(rng) * 0.8), -25.0, 38.0);
        double hum = clampv(round1(baseH + uni(rng) * 2.0), 8.0, 96.0);
        double wind = clampv(round1(baseW + uni(rng) * 0.5), 0.3, 14.0);
        double risk = round1(fireRisk(temp, hum, wind, veg, rain, old.landcover));

        db.execParams("UPDATE station_readings SET temp=?, humidity=?, wind=?, veg=?, rain=?, risk=? "
                      "WHERE time_idx=0 AND station_id=?",
                      { fmt1(temp), fmt1(hum), fmt1(wind), fmt1(veg), fmt1(rain), fmt1(risk),
                        std::to_string(old.stationId) });

        // 跨过「较高(62)」门槛 且 没有未处理警报 → 插一条实时警报
        if (old.oldRisk < 62.0 && risk >= 62.0) {
            std::string sid = std::to_string(old.stationId);
            if (db.queryInt("SELECT COUNT(*) FROM alerts WHERE station_id=" + sid + " AND acked=0", 0) == 0) {
                std::string level = riskLevel(risk);
                std::string signal = signalFor(risk);
                std::string msg = "实时监测：" + old.name + " 火险气象等级升至" + level + "（指数 " +
                                  fmt1(risk) + "），请加强巡防。";
                db.execParams("INSERT INTO alerts (time_idx, station_id, level, risk, message, acked, signal, status) "
                              "VALUES (0, ?, ?, ?, ?, 0, ?, ?)",
                              { sid, level, fmt1(risk), msg, signal, "待会商" });
            }
        }
    }

    long long tickVal = db.queryInt("SELECT value FROM meta WHERE key='live_tick'", 0) + 1;
    db.execParams("INSERT OR REPLACE INTO meta (key, value) VALUES ('live_tick', ?)",
                  { std::to_string(tickVal) });
}

inline void start(const std::string& dbPath, int intervalSec = 10) {
    std::thread([dbPath, intervalSec]() {
        try {
            Db db(dbPath);
            std::mt19937 rng((unsigned)std::chrono::system_clock::now().time_since_epoch().count());
            while (true) {
                std::this_thread::sleep_for(std::chrono::seconds(intervalSec));
                try {
                    db.exec("BEGIN;");
                    tick(db, rng);
                    db.exec("COMMIT;");
                } catch (const std::exception& e) {
                    try { db.exec("ROLLBACK;"); } catch (...) {}
                    std::fprintf(stderr, "[live] tick failed: %s\n", e.what());
                }
            }
        } catch (...) {
            // 线程内部异常（如数据库打不开）就安静退出，不影响主服务
        }
    }).detach();
}

}   // namespace live
