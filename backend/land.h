#pragma once
#include <cmath>

// ============ 土地覆被类型：MODIS MCD12Q1 LC_Type1（IGBP 17 类分类）============
// 数据来自 NASA GIBS 的 MCD12Q1 年度产品（见 tools/fetch_landcover.py），
// 编码直接沿用 IGBP 类别码 0~16，和 /api/meta 里 landcover 图层的 categories 一一对应。
enum LandCover : int {
    LC_WATER = 0,        // 水体
    LC_ENF = 1,          // 常绿针叶林
    LC_EBF = 2,          // 常绿阔叶林
    LC_DNF = 3,          // 落叶针叶林（大兴安岭的兴安落叶松）
    LC_DBF = 4,          // 落叶阔叶林
    LC_MIXED = 5,        // 混交林
    LC_CSHRUB = 6,       // 郁闭灌丛
    LC_OSHRUB = 7,       // 稀疏灌丛
    LC_WSAV = 8,         // 多树草原（林地草原）
    LC_SAV = 9,          // 稀树草原
    LC_GRASSLAND = 10,   // 草地（默认）
    LC_WETLAND = 11,     // 永久湿地
    LC_CROPLAND = 12,    // 农田
    LC_URBAN = 13,       // 城市与建成区
    LC_MOSAIC = 14,      // 农田与自然植被镶嵌体
    LC_SNOW = 15,        // 永久冰雪
    LC_BARREN = 16,      // 裸地 / 荒漠戈壁
};

inline const char* landCoverName(int code) {
    switch (code) {
        case LC_WATER: return "水体";
        case LC_ENF: return "常绿针叶林";
        case LC_EBF: return "常绿阔叶林";
        case LC_DNF: return "落叶针叶林";
        case LC_DBF: return "落叶阔叶林";
        case LC_MIXED: return "混交林";
        case LC_CSHRUB: return "郁闭灌丛";
        case LC_OSHRUB: return "稀疏灌丛";
        case LC_WSAV: return "多树草原";
        case LC_SAV: return "稀树草原";
        case LC_GRASSLAND: return "草地";
        case LC_WETLAND: return "永久湿地";
        case LC_CROPLAND: return "农田";
        case LC_URBAN: return "城市建成区";
        case LC_MOSAIC: return "农田植被镶嵌";
        case LC_SNOW: return "永久冰雪";
        case LC_BARREN: return "裸地荒漠";
        default: return "草地";
    }
}

// 可燃物系数（火险公式里的燃料项，参考 FWI 对燃料类型的处理，按 IGBP 17 类分别取值）
// 规律：草本 + 稀疏乔木（稀树草原 / 多树草原 / 草地）最易燃 → 系数最高；
//       针叶林含油脂、落叶针叶林（兴安落叶松）春季枯枝落叶多 → 次高；
//       阔叶林含水率高 → 中等；湿地 / 水体 / 冰雪 / 建成区几乎没有可燃物 → 很低。
inline double landCoverFuel(int code) {
    switch (code) {
        case LC_WATER: return 0.05;
        case LC_ENF: return 0.98;
        case LC_EBF: return 0.72;
        case LC_DNF: return 0.95;
        case LC_DBF: return 0.70;
        case LC_MIXED: return 0.88;
        case LC_CSHRUB: return 0.90;
        case LC_OSHRUB: return 0.80;
        case LC_WSAV: return 1.05;
        case LC_SAV: return 1.10;
        case LC_GRASSLAND: return 1.00;
        case LC_WETLAND: return 0.35;
        case LC_CROPLAND: return 0.78;
        case LC_URBAN: return 0.20;
        case LC_MOSAIC: return 0.86;
        case LC_SNOW: return 0.10;
        case LC_BARREN: return 0.58;
        default: return 1.00;
    }
}

// 图例配色 = NASA GIBS 官方 IGBP 配色（和 MODIS 原图的颜色完全一致，图例不会和原图打架）
inline const char* landCoverColor(int code) {
    switch (code) {
        case LC_WATER: return "#86cae3";
        case LC_ENF: return "#218a21";
        case LC_EBF: return "#31cc31";
        case LC_DNF: return "#98cc31";
        case LC_DBF: return "#96fa96";
        case LC_MIXED: return "#8dba8d";
        case LC_CSHRUB: return "#ba8d8d";
        case LC_OSHRUB: return "#f5deb3";
        case LC_WSAV: return "#daeb9d";
        case LC_SAV: return "#ffd500";
        case LC_GRASSLAND: return "#f0b967";
        case LC_WETLAND: return "#4783b5";
        case LC_CROPLAND: return "#faef73";
        case LC_URBAN: return "#ff0000";
        case LC_MOSAIC: return "#999356";
        case LC_SNOW: return "#ffffff";
        case LC_BARREN: return "#bfbfbd";
        default: return "#f0b967";
    }
}

// 这些类别不参与"站点周边主要地表"的投票：站点建在城区 / 水边，防火看的是周边燃料
inline bool landCoverIsFuel(int code) {
    return code != LC_WATER && code != LC_URBAN && code != LC_SNOW;
}

// ============ 兜底规则（拿不到 MODIS 数据文件时用） ============
struct CityCenter { double lat; double lng; double r; };

inline const CityCenter* cityCenters(int& n) {
    static const CityCenter cs[] = {
        { 40.84, 111.75, 0.30 },   // 呼和浩特
        { 40.66, 109.84, 0.30 },   // 包头
        { 39.67, 106.83, 0.26 },   // 乌海
        { 42.26, 118.89, 0.28 },   // 赤峰
        { 43.65, 122.24, 0.28 },   // 通辽
        { 39.61, 109.78, 0.30 },   // 鄂尔多斯（东胜）
        { 49.22, 119.77, 0.28 },   // 海拉尔（呼伦贝尔）
        { 40.75, 107.39, 0.28 },   // 临河（巴彦淖尔）
        { 40.99, 113.13, 0.26 },   // 集宁（乌兰察布）
        { 46.08, 122.07, 0.26 },   // 乌兰浩特
        { 43.93, 116.09, 0.26 },   // 锡林浩特
        { 38.83, 105.67, 0.26 },   // 巴彦浩特
        { 49.60, 117.38, 0.24 },   // 满洲里
        { 43.65, 111.98, 0.22 },   // 二连浩特
    };
    n = (int)(sizeof(cs) / sizeof(cs[0]));
    return cs;
}

// 粗略地理分区规则（只在 landcover_grid.json 缺失时兜底）
inline int landCoverAt(double lat, double lng) {
    const double PI = 3.14159265358979323846;

    int n = 0;
    const CityCenter* cs = cityCenters(n);
    for (int i = 0; i < n; ++i) {
        double dLat = lat - cs[i].lat;
        double dLng = (lng - cs[i].lng) * std::cos(lat * PI / 180.0);
        if (dLat * dLat + dLng * dLng <= cs[i].r * cs[i].r) return LC_URBAN;
    }

    // 森林：大兴安岭林区（以兴安落叶松为主）、赤峰北部次生林、阴山山地
    if (lat > 47.0 && lng > 119.2) return LC_DNF;
    if (lat >= 42.6 && lat <= 45.3 && lng >= 116.8 && lng <= 120.3) return LC_MIXED;
    if (lat >= 40.75 && lat <= 41.35 && lng >= 110.2 && lng <= 112.4) return LC_MIXED;

    // 荒漠：阿拉善西部、库布其/毛乌素、浑善达克沙地
    if (lng < 106.6 && lat < 42.6) return LC_BARREN;
    if (lat < 40.3 && lng >= 106.6 && lng < 110.6) return LC_BARREN;
    if (lat >= 42.2 && lat <= 43.5 && lng >= 112.8 && lng <= 116.8) return LC_BARREN;

    // 农田：河套—土默川平原、西辽河平原
    if (lat >= 40.2 && lat <= 41.25 && lng >= 106.4 && lng <= 112.2) return LC_CROPLAND;
    if (lat >= 42.3 && lat <= 44.2 && lng >= 120.0 && lng <= 124.2) return LC_CROPLAND;

    return LC_GRASSLAND;
}

// 兜底版：取 (lat,lng) 周围（约 60km）主要可燃物类型
inline int landCoverAround(double lat, double lng) {
    int counts[17] = { 0 };
    const double R = 0.6;
    static const double dirs[8][2] = {
        { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 },
        { 0.7071, 0.7071 }, { 0.7071, -0.7071 }, { -0.7071, 0.7071 }, { -0.7071, -0.7071 }
    };
    for (int i = 0; i < 8; ++i) {
        int lc = landCoverAt(lat + dirs[i][0] * R, lng + dirs[i][1] * R * 1.3);
        if (lc >= 0 && lc < 17 && landCoverIsFuel(lc)) counts[lc]++;
    }
    int best = LC_GRASSLAND;
    for (int k = 0; k < 17; ++k) {
        if (counts[k] > counts[best]) best = k;
    }
    return best;
}
