#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
抓取真实的 MODIS 土地覆被数据（MCD12Q1 LC_Type1，IGBP 17 类分类），生成 public/data/landcover_grid.json

数据来源：NASA GIBS（https://gibs.earthdata.nasa.gov，免登录）
 图层：MODIS_Combined_L3_IGBP_Land_Cover_Type_Annual（MCD12Q1 Terra+Aqua 合成，年度，500 m，IGBP 17 类）
 方式：WMS GetMap 按 4 倍过采样渲染成 PNG（GIBS 对分类图层用最近邻 + 官方调色板，像素色 = 类别色，无抗锯齿），
      再把 4×4 像素逐格取众数，落到项目自己的 198×354 网格上。

为什么不用 LP DAAC 直接下 HDF4：需要 Earthdata 账号登录 + 正弦投影(HDF4/SIN) 重投影工具链；
GIBS 是 NASA 官方同一产品的在线渲染服务，取到的类别值一致，且无需登录。

用法：python tools/fetch_landcover.py
"""
import json
import os
import struct
import urllib.request
import zlib
from collections import Counter

SOUTH, WEST, NORTH, EAST = 37.5, 97.0, 53.5, 126.0
ROWS, COLS = 198, 354          # = backend/gen.h 里的 LC_ROWS / LC_COLS
SUPERSAMPLE = 8                # 每个网格取 8×8 个 GIBS 像素投票（同时也把原图存下来）
YEAR = "2023-01-01"            # 年度图层，选一个已定版的年份

# GIBS 官方调色板（与 legends/MODIS_IGBP_Land_Cover_Type_H.png 一致）→ IGBP 类别编码
PALETTE = {
    (134, 202, 227): 0,    # Water Bodies 水体
    (33, 138, 33): 1,      # Evergreen Needleleaf Forests 常绿针叶林
    (49, 204, 49): 2,      # Evergreen Broadleaf Forests 常绿阔叶林
    (152, 204, 49): 3,     # Deciduous Needleleaf Forests 落叶针叶林
    (150, 250, 150): 4,    # Deciduous Broadleaf Forests 落叶阔叶林
    (141, 186, 141): 5,    # Mixed Forests 混交林
    (186, 141, 141): 6,    # Closed Shrublands 郁闭灌丛
    (245, 222, 179): 7,    # Open Shrublands 稀疏灌丛
    (218, 235, 157): 8,    # Woody Savannas 多树草原
    (255, 213, 0): 9,      # Savannas 稀树草原
    (240, 185, 103): 10,   # Grasslands 草地
    (71, 131, 181): 11,    # Permanent Wetlands 永久湿地
    (250, 239, 115): 12,   # Croplands 农田
    (255, 0, 0): 13,       # Urban and Built-up Lands 城市与建成区
    (153, 147, 86): 14,    # Cropland/Natural Vegetation Mosaics 农田与自然植被镶嵌体
    (255, 255, 255): 15,   # Permanent Snow and Ice 永久冰雪（GIBS 用白色画）
    (191, 191, 189): 16,   # Barren 裸地/荒漠
}


# ---------- 纯 Python PNG 解码（项目环境装不了 pillow/numpy） ----------
def load_png(data):
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "不是 PNG"
    pos, idat, plte = 8, b"", None
    w = h = bitd = ctype = None
    while pos < len(data):
        ln, typ = struct.unpack(">I4s", data[pos:pos + 8])
        chunk = data[pos + 8:pos + 8 + ln]
        pos += 12 + ln
        if typ == b"IHDR":
            w, h, bitd, ctype = struct.unpack(">IIBB", chunk[:10])
        elif typ == b"PLTE":
            plte = [tuple(chunk[i:i + 3]) for i in range(0, len(chunk), 3)]
        elif typ == b"IDAT":
            idat += chunk
        elif typ == b"IEND":
            break
    raw = zlib.decompress(idat)
    ch = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ctype]
    bpp = max(1, ch * bitd // 8)
    stride = (w * ch * bitd + 7) // 8
    rows, prev, p = [], bytearray(stride), 0
    for _ in range(h):
        f, p = raw[p], p + 1
        line = bytearray(raw[p:p + stride])
        p += stride
        if f == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 255
        elif f == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 255
        elif f == 3:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 255
        elif f == 4:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 255
        rows.append(bytes(line))
        prev = line
    return dict(w=w, h=h, ctype=ctype, channels=ch, plte=plte, rows=rows)


def rgb_at(img, x, y):
    ct, ch, plte = img["ctype"], img["channels"], img["plte"]
    row = img["rows"][y]
    if ct == 3:
        return plte[row[x]] if plte else (row[x],) * 3
    if ch <= 2:
        v = row[x * ch]
        return (v, v, v)
    o = x * ch
    return (row[o], row[o + 1], row[o + 2])


def fetch_map():
    w, h = COLS * SUPERSAMPLE, ROWS * SUPERSAMPLE
    url = (
        "https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi"
        "?SERVICE=WMS&REQUEST=GetMap&VERSION=1.1.1"
        "&LAYERS=MODIS_Combined_L3_IGBP_Land_Cover_Type_Annual&STYLES="
        "&FORMAT=image/png&SRS=EPSG:4326"
        "&BBOX={w},{s},{e},{n}&WIDTH={wpx}&HEIGHT={hpx}&TIME={t}".format(
            w=WEST, s=SOUTH, e=EAST, n=NORTH, wpx=w, hpx=h, t=YEAR
        )
    )
    print("GET", url)
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    return urllib.request.urlopen(req, timeout=300).read()


def main():
    png = fetch_map()
    raw_path = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                            "..", "public", "data", "modis_landcover_raw.png"))
    with open(raw_path, "wb") as f:
        f.write(png)
    print("wrote", raw_path, len(png), "bytes")

    img = load_png(png)
    w, h = img["w"], img["h"]
    print("image", w, h)

    codes, unknown = [], Counter()
    for y in range(h):
        row = []
        for x in range(w):
            c = rgb_at(img, x, y)
            if c in PALETTE:
                row.append(PALETTE[c])
            else:
                unknown[c] += 1
                row.append(10)
        codes.append(row)
    if unknown:
        print("未识别颜色（兜底为草地）:", unknown.most_common(5))

    values, stat = [], Counter()
    for r in range(ROWS):
        # 图片第 0 行是北边，项目网格第 0 行是南边 → 行序翻转
        png_r = ROWS - 1 - r
        for c in range(COLS):
            vote = Counter(
                codes[png_r * SUPERSAMPLE + dy][c * SUPERSAMPLE + dx]
                for dy in range(SUPERSAMPLE) for dx in range(SUPERSAMPLE)
            )
            code, _ = vote.most_common(1)[0]
            values.append(code)
            stat[code] += 1

    out = {
        "source": "MODIS MCD12Q1 LC_Type1 (IGBP, 17 类) via NASA GIBS",
        "year": YEAR,
        "bbox": [SOUTH, WEST, NORTH, EAST],
        "rows": ROWS,
        "cols": COLS,
        "units": "IGBP class code 0-16",
        "stats": {str(k): v for k, v in sorted(stat.items())},
        "values": values,
    }
    path = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                         "..", "public", "data", "landcover_grid.json"))
    with open(path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print("wrote", path, os.path.getsize(path), "bytes")
    print("每格统计（IGBP 编码: 格数）:", dict(sorted(stat.items())))


if __name__ == "__main__":
    main()
