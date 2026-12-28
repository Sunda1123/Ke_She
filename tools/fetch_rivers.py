#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
抓取河网数据（Natural Earth 1:10m rivers + lake centerlines），裁到内蒙古范围，生成 public/data/rivers.json

数据来源：Natural Earth（公有领域，https://www.naturalearthdata.com），GeoJSON 版来自
  https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_10m_rivers_lake_centerlines.geojson
  该数据集包含全球主要河流中心线，属性有 name / name_en / scalerank（1 最大 ~ 9 最小）。

处理：
  1. 全局 1455 条河 → 只保留和内蒙古边界相交的
  2. 用内蒙古外边界做折线裁剪（容差 0.18°，这样额尔古纳河 / 黑龙江这些"界河"也能保留）
  3. 英文名映射成中文（没映射到的保留原名）
  4. 坐标保留 3 位小数（约 100m），体积从 7 MB 降到几百 KB

用法：python tools/fetch_rivers.py
"""
import json
import os
import urllib.request

SOUTH, WEST, NORTH, EAST = 37.4, 97.0, 53.5, 126.1
TOL = float(os.environ.get("RIVER_TOL", "0.10"))   # 离边界多近算"界河"（单位：度）
NE_URL = ("https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/"
          "geojson/ne_10m_rivers_lake_centerlines.geojson")

CN_NAME = {
    "Huang": "黄河",
    "Argun’": "额尔古纳河",
    "Heilong Jiang": "黑龙江",
    "Hailar": "海拉尔河",
    "Xiliao": "西辽河",
    "Xar Moron": "西拉木伦河",
    "Nen": "嫩江",
    "Liao": "辽河",
    "Sanggan": "桑干河",
    "Songhua": "松花江",
    "Di’er Songhua": "第二松花江",
    "Tao’er": "洮儿河",
    "Hai": "海河",
    "Luan": "滦河",
    "Fen": "汾河",
    "Shandian": "闪电河",
    "Daling": "大凌河",
    "Yongding": "永定河",
    "Yalu": "鸭绿江",
    "Wujia": "乌加河",
    "Nanweng": "南瓮河",
    "Chaor": "绰尔河",
    "Nemor": "讷谟尔河",
    "Dali": "大理河",
    "Buh": "布赫河",
    "Wuding": "无定河",
    "Selenga": "色楞格河",
    "Orhon": "鄂尔浑河",
    "Herlen": "克鲁伦河",
    "Onon": "斡难河",
    "Shishhid Gol": "希希德河",
    "Vitim": "维季姆河",
    "Ingoda": "因戈达河",
    "Shilka": "石勒喀河",
    "Angara": "安加拉河",
    "Oka": "奥卡河",
    "Kyzyl-Khem": "克孜勒河",
}


def load_boundary():
    """内蒙古自治区外环（neimenggu.json 里的唯一外环）"""
    d = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                    "..", "public", "data", "neimenggu.json"), encoding="utf-8"))
    g = d["features"][0]["geometry"]
    polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
    return polys[0][0]          # 外环


def point_in(poly, x, y):
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i][0], poly[i][1]
        xj, yj = poly[j][0], poly[j][1]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi) + xi):
            inside = not inside
        j = i
    return inside


def near(poly, x, y, tol):
    """点到多边形边界的最短距离 < tol 就算"靠近边界"（保留界河）"""
    for i in range(len(poly) - 1):
        x1, y1 = poly[i][0], poly[i][1]
        x2, y2 = poly[i + 1][0], poly[i + 1][1]
        if x < min(x1, x2) - tol or x > max(x1, x2) + tol:
            continue
        if y < min(y1, y2) - tol or y > max(y1, y2) + tol:
            continue
        dx, dy = x2 - x1, y2 - y1
        if dx == 0 and dy == 0:
            continue
        t = ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)
        t = max(0.0, min(1.0, t))
        px, py = x1 + t * dx, y1 + t * dy
        if (px - x) ** 2 + (py - y) ** 2 < tol * tol:
            return True
    return False


def clip_line(poly, line):
    """把一条折线裁到多边形内（容差 TOL），返回若干段"""
    keep = [point_in(poly, x, y) or near(poly, x, y, TOL) for x, y in line]
    runs, cur = [], []
    for (x, y), k in zip(line, keep):
        if k:
            cur.append([round(x, 3), round(y, 3)])
        else:
            if len(cur) >= 2:
                runs.append(cur)
            cur = []
    if len(cur) >= 2:
        runs.append(cur)
    return runs


def main():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data", "rivers.json")
    if os.path.exists(path) and "--force" not in os.sys.argv:
        pass
    print("下载 Natural Earth 1:10m rivers ...")
    req = urllib.request.Request(NE_URL, headers={"User-Agent": "Ke_She2/1.0"})
    data = json.loads(urllib.request.urlopen(req, timeout=300).read().decode("utf-8"))
    print("  全球 %d 条" % len(data["features"]))

    poly = load_boundary()
    out, names = [], []
    for f in data["features"]:
        geom = f["geometry"]
        lines = []
        if geom["type"] == "LineString":
            lines = [geom["coordinates"]]
        elif geom["type"] == "MultiLineString":
            lines = geom["coordinates"]
        else:
            continue

        # 先看是否和 bbox 相交
        xs = [p[0] for ln in lines for p in ln]
        ys = [p[1] for ln in lines for p in ln]
        if not xs or max(xs) < WEST or min(xs) > EAST or max(ys) < SOUTH or min(ys) > NORTH:
            continue

        segs = []
        for ln in lines:
            segs.extend(clip_line(poly, ln))
        if not segs:
            continue

        p = f["properties"]
        raw = p.get("name") or p.get("name_en") or ""
        cn = CN_NAME.get(raw, raw)
        rank = p.get("scalerank") or 9
        out.append({
            "type": "Feature",
            "properties": {"name": cn, "name_en": p.get("name_en") or raw, "rank": rank},
            "geometry": {"type": "MultiLineString", "coordinates": segs},
        })
        names.append(cn)

    fc = {"type": "FeatureCollection", "features": out}
    with open(path, "w", encoding="utf-8") as fp:
        json.dump(fc, fp, ensure_ascii=False, separators=(",", ":"))
    print("写出 %s  %.0f KB，%d 条河" % (path, os.path.getsize(path) / 1024.0, len(out)))
    print("  ", "、".join(sorted(set(names))))


if __name__ == "__main__":
    main()
