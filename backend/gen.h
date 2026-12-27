#pragma once
#include <string>
#include <vector>
#include "db.h"

// 网格覆盖范围（覆盖内蒙古自治区全境 + 周边）
constexpr double GRID_SOUTH = 37.5;
constexpr double GRID_NORTH = 53.5;
constexpr double GRID_WEST  = 97.0;
constexpr double GRID_EAST  = 126.0;
constexpr int    GRID_ROWS  = 33;   // 纬度方向格数
constexpr int    GRID_COLS  = 59;   // 经度方向格数
// 土地覆被图层单独用 6 倍精细网格（约 5×8km 一格），对应 MODIS MCD12Q1 的数据文件
constexpr int    LC_SCALE   = 6;
constexpr int    LC_ROWS    = GRID_ROWS * LC_SCALE;
constexpr int    LC_COLS    = GRID_COLS * LC_SCALE;
constexpr int    TIME_STEPS = 24;   // 每 3 小时一个时次，共 72 小时
constexpr int    STEP_HOURS = 3;

struct StationDef {
    int id;
    const char* name;
    const char* league;
    double lat;
    double lng;
};

const std::vector<StationDef>& stationDefs();

// 数据库里没有"今天"的数据时，重新生成并写入（网格 / 站点读数 / 警报）
void seedIfNeeded(Db& db);

long long baseTime(Db& db);                         // 第 0 个时次的时间戳（秒）
std::string stepLabel(long long baseEpoch, int t);  // 例如 "12-23 12:00"

// 土地覆被：读取真实 MODIS MCD12Q1(IGBP 17 类) 数据文件 landcover_grid.json
void setGeodataDir(const std::string& dir);
int landCoverGeo(double lat, double lng);           // 该点土地覆被（IGBP 编码 0~16）
int landCoverAroundGeo(double lat, double lng);     // 周边 60km 主要可燃物类型（火险计算用）

// 气象要素：读取 tools/fetch_weather.py 抓的真实数据 weather_grid.json
// 文件不存在 / 时次不够 → seed 时自动退回合成数据
void setWeatherDir(const std::string& dir);
