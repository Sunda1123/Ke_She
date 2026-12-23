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
