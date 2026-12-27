#pragma once
#include <algorithm>
#include <cmath>
#include <string>
#include <vector>
#include "land.h"

// ============ 火险指数（0~100）—— 精修版（对应 MODIS MCD12Q1 IGBP 17 类地表）============
// 输入：温度、相对湿度、风速、植被覆盖度、降水，以及 IGBP 地表覆盖类别（决定可燃物系数）
//
//   F = fuel(class) × ( 0.30·T + 0.26·DRY^1.15 + 0.18·W^1.15 + 0.12·DRY·W + 0.10·V ) × (1 − 0.65·R)
//       T   温度   T = clamp((t + 10) / 40)       高温加速可燃物干燥
//       DRY 干燥度 DRY = 1 − RH/100               1.15 次幂放大低湿区间
//       W   风速   W = clamp(wind / 12)            1.15 次幂放大大风影响
//       DRY·W      干 × 风 交互项                  又干又刮风最危险
//       V   植被   V = veg / 100                   燃料载量
//       R   降水   R = clamp(rain / 15)            降水抑制（0.65 强度）
//       fuel       可燃物系数，按 IGBP 17 类取值（见 land.h / landCoverFuel）：
//                  稀树草原 1.10 > 多树草原 1.05 > 草地 1.00 > 常绿针叶林 0.98 > 落叶针叶林 0.95
//                  > 郁闭灌丛 0.90 > 混交林 0.88 > 农田植被镶嵌 0.86 > 稀疏灌丛 0.80
//                  > 农田 0.78 > 常绿阔叶林 0.72 > 落叶阔叶林 0.70 > 裸地荒漠 0.58
//                  > 永久湿地 0.35 > 城市建成区 0.20 > 永久冰雪 0.10 > 水体 0.05
// 归一化：F 的常见区间约 0.16 ~ 0.76 → (F − 0.16) / 0.60 × 100
inline double fireRisk(double temp, double humidity, double wind, double veg, double rain, int landcover = LC_GRASSLAND) {
    auto clamp01 = [](double v) { return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v); };

    double tN = clamp01((temp + 10.0) / 40.0);          // -10 ~ 30 ℃ → 0~1
    double dry = clamp01(1.0 - humidity / 100.0);        // 湿度越低越干
    double dryN = std::pow(dry, 1.15);                   // 低湿区间放大
    double wN = std::pow(clamp01(wind / 12.0), 1.15);    // 0 ~ 12 m/s → 0~1
    double vN = clamp01(veg / 100.0);                    // 植被越多燃料越多
    double rainN = clamp01(rain / 15.0);                 // 0 ~ 15 mm → 0~1

    double weather = 0.30 * tN + 0.26 * dryN + 0.18 * wN + 0.12 * (dryN * wN) + 0.10 * vN;
    double raw = landCoverFuel(landcover) * weather * (1.0 - 0.65 * rainN);

    return clamp01((raw - 0.16) / 0.60) * 100.0;
}

// 火险气象等级（国标思路的五级：低 / 较低 / 较高 / 高 / 极高）
inline std::string riskLevel(double risk) {
    if (risk >= 75.0) return "极高";
    if (risk >= 62.0) return "高";
    if (risk >= 50.0) return "较高";
    if (risk >= 35.0) return "较低";
    return "低";
}

// 森林草原火险预警信号（蓝 / 黄 / 橙 / 红 四级）；未达"较高"不发布信号
inline std::string signalFor(double risk) {
    if (risk >= 85.0) return "红色";
    if (risk >= 75.0) return "橙色";
    if (risk >= 62.0) return "黄色";
    if (risk >= 50.0) return "蓝色";
    return "";
}

// 双线性采样：把 (lat, lng) 映射到网格坐标，取周围 4 个格点加权平均
inline double sampleGrid(const std::vector<double>& values, int rows, int cols,
                         double south, double west, double north, double east,
                         double lat, double lng) {
    double fr = (lat - south) / (north - south) * rows - 0.5;
    double fc = (lng - west) / (east - west) * cols - 0.5;
    if (fr < 0) fr = 0;
    if (fr > rows - 1) fr = rows - 1;
    if (fc < 0) fc = 0;
    if (fc > cols - 1) fc = cols - 1;

    int r0 = (int)std::floor(fr);
    int c0 = (int)std::floor(fc);
    int r1 = std::min(r0 + 1, rows - 1);
    int c1 = std::min(c0 + 1, cols - 1);
    double dr = fr - r0;
    double dc = fc - c0;

    double v00 = values[r0 * cols + c0];
    double v01 = values[r0 * cols + c1];
    double v10 = values[r1 * cols + c0];
    double v11 = values[r1 * cols + c1];

    double top = v00 * (1.0 - dc) + v01 * dc;
    double bot = v10 * (1.0 - dc) + v11 * dc;
    return top * (1.0 - dr) + bot * dr;
}
