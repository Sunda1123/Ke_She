#pragma once
#include <algorithm>
#include <cmath>
#include <string>
#include <vector>

// ============ 火险指数（0~100） ============
// 高温、干燥、大风、植被多（燃料多）→ 火险高；降水 → 火险降低。
// 教学用的简化模型（真实业务会用 FWI 等气象火险指数），但输入的 5 个气象要素都是同一套数据。
inline double fireRisk(double temp, double humidity, double wind, double veg, double rain) {
    auto clamp01 = [](double v) { return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v); };

    double tN = clamp01((temp + 10.0) / 40.0);    // -10 ~ 30 ℃ → 0~1
    double dry = clamp01(1.0 - humidity / 100.0); // 湿度越低越干
    double wN = clamp01(wind / 12.0);             // 0 ~ 12 m/s → 0~1
    double vN = clamp01(veg / 100.0);             // 植被越多燃料越多
    double rainN = clamp01(rain / 20.0);          // 0 ~ 20 mm → 0~1

    double raw = 0.25 * tN + 0.22 * dry + 0.18 * wN + 0.15 * vN + 0.20 * (dry * wN);
    raw *= (1.0 - 0.55 * rainN);
    // 把 raw 的常见区间 0.25~0.80 拉伸到 0~100，让高低火险的对比更明显
    return clamp01((raw - 0.25) / 0.55) * 100.0;
}

// 火险等级（阈值同时用于站点列表、警报和前端徽章）
inline std::string riskLevel(double risk) {
    if (risk >= 75.0) return "极高";
    if (risk >= 62.0) return "较高";
    if (risk >= 50.0) return "关注";
    return "正常";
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
