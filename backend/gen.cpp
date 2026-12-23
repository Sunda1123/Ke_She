#include "gen.h"
#include "risk.h"
#include "json.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <ctime>
#include <iostream>

using json = nlohmann::json;

namespace {

const double PI = 3.14159265358979323846;

double clampv(double v, double lo, double hi) { return v < lo ? lo : (v > hi ? hi : v); }
double round1(double v) { return std::round(v * 10.0) / 10.0; }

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

}   // namespace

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
    db.exec("CREATE TABLE IF NOT EXISTS station_readings (time_idx INTEGER, station_id INTEGER, "
            "temp REAL, humidity REAL, wind REAL, veg REAL, rain REAL, risk REAL, "
            "PRIMARY KEY (time_idx, station_id));");
    db.exec("CREATE TABLE IF NOT EXISTS alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, time_idx INTEGER, "
            "station_id INTEGER, level TEXT, risk REAL, message TEXT, acked INTEGER DEFAULT 0);");

    std::time_t now = std::time(nullptr);
    std::tm tmNow = *std::localtime(&now);
    char today[16];
    std::strftime(today, sizeof(today), "%Y-%m-%d", &tmNow);

    // 今天已经生成过 → 直接用数据库里的数据（数据持久化在 data/fire.db）
    std::string seedDate = db.queryText("SELECT value FROM meta WHERE key='seed_date'", "");
    if (seedDate == today && db.queryInt("SELECT COUNT(*) FROM grid_data", 0) > 0) {
        return;
    }

    std::cout << "[seed] generating synthetic dataset for " << today << " ..." << std::endl;

    db.exec("BEGIN;");
    try {
        db.exec("DELETE FROM grid_data; DELETE FROM station_readings; DELETE FROM alerts; "
                "DELETE FROM stations; DELETE FROM meta;");

        // 基础时间 = 当前时间向下取整到 3 小时
        std::tm baseTm = tmNow;
        baseTm.tm_hour = (baseTm.tm_hour / STEP_HOURS) * STEP_HOURS;
        baseTm.tm_min = 0;
        baseTm.tm_sec = 0;
        long long baseEpoch = (long long)std::mktime(&baseTm);
        int baseHour = baseTm.tm_hour;

        for (const StationDef& s : stationDefs()) {
            db.execParams("INSERT INTO stations (id, name, league, lat, lng) VALUES (?,?,?,?,?)",
                          { std::to_string(s.id), s.name, s.league,
                            std::to_string(s.lat), std::to_string(s.lng) });
        }

        std::vector<std::vector<double>> stationRisk(stationDefs().size(),
                                                     std::vector<double>(TIME_STEPS, 0.0));

        for (int t = 0; t < TIME_STEPS; ++t) {
            std::vector<double> temp = makeTemp(t, baseHour);
            std::vector<double> humidity = makeHumidity(t, temp);
            std::vector<double> wind = makeWind(t);
            std::vector<double> veg = makeVeg();
            std::vector<double> rain = makeRain(t);

            std::vector<double> fire(temp.size());
            for (size_t i = 0; i < fire.size(); ++i) {
                fire[i] = round1(fireRisk(temp[i], humidity[i], wind[i], veg[i], rain[i]));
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
            insertGrid("veg", veg);
            insertGrid("rain", rain);
            insertGrid("fire", fire);

            // 站点读数 = 从同一张网格上按经纬度采样（双线性插值）
            for (size_t s = 0; s < stationDefs().size(); ++s) {
                const StationDef& st = stationDefs()[s];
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
                double risk = round1(fireRisk(tv, hv, wv, vv, rv));
                stationRisk[s][t] = risk;

                db.execParams("INSERT INTO station_readings "
                              "(time_idx, station_id, temp, humidity, wind, veg, rain, risk) "
                              "VALUES (?,?,?,?,?,?,?,?)",
                              { std::to_string(t), std::to_string(st.id),
                                fmt1(tv), fmt1(hv), fmt1(wv), fmt1(vv), fmt1(rv), fmt1(risk) });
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
            if (level == "正常") continue;

            std::string advice;
            if (level == "极高") advice = "严禁一切野外用火，加密巡护并做好应急准备。";
            else if (level == "较高") advice = "严格管控野外用火，加强巡护瞭望。";
            else advice = "注意天气变化，做好防火巡查。";

            const StationDef& st = stationDefs()[s];
            std::string message = std::string(st.name) + "：未来 72 小时火险指数最高 " + fmt1(peak)
                                + "（预计出现在 " + stepLabel(baseEpoch, peakT) + "），" + advice;

            db.execParams("INSERT INTO alerts (time_idx, station_id, level, risk, message, acked) "
                          "VALUES (?,?,?,?,?,0)",
                          { std::to_string(peakT), std::to_string(st.id), level, fmt1(peak), message });
        }

        db.execParams("INSERT INTO meta (key, value) VALUES ('base_time', ?)",
                      { std::to_string(baseEpoch) });
        db.execParams("INSERT INTO meta (key, value) VALUES ('seed_date', ?)", { today });
        db.exec("COMMIT;");
    } catch (...) {
        db.exec("ROLLBACK;");
        throw;
    }

    std::cout << "[seed] done. alerts: " << db.queryInt("SELECT COUNT(*) FROM alerts", 0) << std::endl;
}
