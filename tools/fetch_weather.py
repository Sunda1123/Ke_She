#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
抓取真实的 72 小时气象数据（温度 / 相对湿度 / 风速 / 风向 / 降水量），生成 public/data/weather_grid.json
风速 + 风向会换算成风矢量分量 wind_u（向东）/ wind_v（向北），供前端风场流线动画使用。

两种模式：
  python tools/fetch_weather.py                  → Open-Meteo 实时预报（best_match：ECMWF/ICON/GFS）
  python tools/fetch_weather.py 2026-04-20       → ERA5 再分析历史数据（火险高发期的真实天气，答辩演示用）

数据来源（都免密钥）：
  · 预报：https://api.open-meteo.com/v1/forecast
  · 历史：https://archive-api.open-meteo.com/v1/archive?models=era5

做法：
  1. 项目计算网格是 33×59，逐点请求太慢 → 先取 9×16 的粗网格（约 0.9° 间隔，共 144 点，分块请求）
  2. 双线性插值摊回 33×59（气象要素是连续场，不影响火险计算）
  3. 每隔 3 小时取一个时次，存 24 个以上（多存几个用于时间对齐）

后端行为：seed 时若 weather_grid.json 存在且时次够用就用真实数据；文件不存在 / 损坏 → 自动退回合成数据。
本机时钟在 2026 年，Open-Meteo 证书链校验可能报「certificate has expired」，脚本会自动退回不校验证书并提示。
"""
import json
import math
import os
import ssl
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

SOUTH, WEST, NORTH, EAST = 37.5, 97.0, 53.5, 126.0
ROWS, COLS = 33, 59
STEP_HOURS = 3
MIN_STEPS = 24          # 至少要够 72 小时
TZ = "Asia/Shanghai"
TZ_OFF = 8 * 3600
HOURLY = "temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,precipitation"


def urlopen(url, timeout=120):
    req = urllib.request.Request(url, headers={"User-Agent": "Ke_She2/1.0"})
    try:
        return urllib.request.urlopen(req, timeout=timeout).read()
    except Exception as e:
        if "CERTIFICATE_VERIFY_FAILED" in str(e):
            print("  ! 证书校验失败（本机时钟 %s），改用不校验方式请求" % datetime.now().year)
            ctx = ssl._create_unverified_context()
            return urllib.request.urlopen(req, timeout=timeout, context=ctx).read()
        raise


def grid_axis(n):
    idx = list(range(0, n, 4))
    if idx[-1] != n - 1:
        idx.append(n - 1)
    return idx


def lat_of_row(r):
    return SOUTH + (r + 0.5) * (NORTH - SOUTH) / ROWS


def lng_of_col(c):
    return WEST + (c + 0.5) * (EAST - WEST) / COLS


def fetch_points(lats, lngs, archive_date=None):
    if archive_date:
        end = (datetime.strptime(archive_date, "%Y-%m-%d") + timedelta(days=3)).strftime("%Y-%m-%d")
        url = ("https://archive-api.open-meteo.com/v1/archive?latitude=%s&longitude=%s"
               "&start_date=%s&end_date=%s&hourly=%s&wind_speed_unit=ms&timezone=%s&models=era5") % (
            ",".join("%.3f" % v for v in lats), ",".join("%.3f" % v for v in lngs),
            archive_date, end, HOURLY, TZ.replace("/", "%2F"))
    else:
        url = ("https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s"
               "&hourly=%s&wind_speed_unit=ms&timezone=%s&forecast_days=4&models=best_match") % (
            ",".join("%.3f" % v for v in lats), ",".join("%.3f" % v for v in lngs),
            HOURLY, TZ.replace("/", "%2F"))
    data = json.loads(urlopen(url).decode("utf-8"))
    if isinstance(data, dict):
        data = [data]
    return data


def main():
    archive_date = sys.argv[1] if len(sys.argv) > 1 else None
    if archive_date and len(archive_date) != 10:
        raise SystemExit("日期格式应为 YYYY-MM-DD")

    rows_idx, cols_idx = grid_axis(ROWS), grid_axis(COLS)
    pts = [(r, c) for r in rows_idx for c in cols_idx]
    lats = [lat_of_row(r) for r, _ in pts]
    lngs = [lng_of_col(c) for _, c in pts]

    mode = ("ERA5 历史 " + archive_date) if archive_date else "实时预报 (best_match)"
    print("采样点 %d 个（粗网格 %d×%d），数据源：%s" % (len(pts), len(rows_idx), len(cols_idx), mode))
    CHUNK = 40
    raw = []
    for i in range(0, len(pts), CHUNK):
        raw.extend(fetch_points(lats[i:i + CHUNK], lngs[i:i + CHUNK], archive_date))
        sys.stdout.write("  已取 %d/%d\r" % (min(i + CHUNK, len(pts)), len(pts)))
        sys.stdout.flush()
    print()
    if len(raw) != len(pts):
        raise SystemExit("返回点数不对：%d != %d" % (len(raw), len(pts)))

    times = raw[0]["hourly"]["time"]
    tz_off = raw[0].get("utc_offset_seconds", TZ_OFF)

    def epoch_of(i):
        dt = datetime.strptime(times[i], "%Y-%m-%dT%H:%M").replace(tzinfo=timezone.utc)
        return int(dt.timestamp()) - tz_off

    if archive_date:
        start_idx = 12      # 当天 12:00 起报
    else:
        now_local = datetime.now(timezone.utc) + timedelta(seconds=tz_off)
        floor_hour = (now_local.hour // STEP_HOURS) * STEP_HOURS
        target = now_local.strftime("%Y-%m-%dT") + "%02d:00" % floor_hour
        start_idx = times.index(target) if target in times else 0
    picked = list(range(start_idx, len(times), STEP_HOURS))
    if len(picked) < MIN_STEPS:
        raise SystemExit("时次不够：%d 个（需要 %d 个）" % (len(picked), MIN_STEPS))
    epochs = [epoch_of(i) for i in picked]

    key = {"temp": "temperature_2m", "humidity": "relative_humidity_2m",
           "wind": "wind_speed_10m", "rain": "precipitation"}

    def interp(coarse, name):
        nr, nc = len(rows_idx), len(cols_idx)
        out = [0.0] * (ROWS * COLS)
        for r in range(ROWS):
            ir = max([i for i, v in enumerate(rows_idx) if v <= r] or [0])
            ir = min(ir, nr - 2)
            r0, r1 = rows_idx[ir], rows_idx[ir + 1]
            tr = 0.0 if r1 == r0 else (r - r0) / (r1 - r0)
            for c in range(COLS):
                ic = max([i for i, v in enumerate(cols_idx) if v <= c] or [0])
                ic = min(ic, nc - 2)
                c0, c1 = cols_idx[ic], cols_idx[ic + 1]
                tc = 0.0 if c1 == c0 else (c - c0) / (c1 - c0)
                v00 = coarse[ir * nc + ic]
                v01 = coarse[ir * nc + ic + 1]
                v10 = coarse[(ir + 1) * nc + ic]
                v11 = coarse[(ir + 1) * nc + ic + 1]
                top = v00 + (v01 - v00) * tc
                bot = v10 + (v11 - v10) * tc
                v = top + (bot - top) * tr
                if name == "wind":
                    v = max(0.3, v)
                elif name == "humidity":
                    v = min(100.0, max(1.0, v))
                elif name == "rain":
                    v = max(0.0, v)
                out[r * COLS + c] = round(v, 2 if name in ("wind_u", "wind_v") else 1)
        return out

    grid = {}
    for name, hk in key.items():
        grid[name] = []
        for i in picked:
            coarse = [float(pt["hourly"][hk][i] or 0.0) for pt in raw]
            grid[name].append(interp(coarse, name))

    # 风矢量：风向是"风从哪来"（气象约定，度，正北为 0 顺时针），换算成 u（向东）/ v（向北）
    grid["wind_u"], grid["wind_v"] = [], []
    for i in picked:
        cu, cv = [], []
        for pt in raw:
            sp = float(pt["hourly"]["wind_speed_10m"][i] or 0.0)
            deg = float(pt["hourly"]["wind_direction_10m"][i] or 0.0)
            rad = math.radians(deg)
            cu.append(-sp * math.sin(rad))
            cv.append(-sp * math.cos(rad))
        grid["wind_u"].append(interp(cu, "wind_u"))
        grid["wind_v"].append(interp(cv, "wind_v"))

    out = {
        "source": "Open-Meteo " + ("ERA5 再分析" if archive_date else "预报(ECMWF/ICON/GFS)"),
        "mode": "era5" if archive_date else "forecast",
        "fetched": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "bbox": [SOUTH, WEST, NORTH, EAST],
        "rows": ROWS, "cols": COLS, "step_hours": STEP_HOURS,
        "times_epoch": epochs,
        "temp": grid["temp"], "humidity": grid["humidity"],
        "wind": grid["wind"], "wind_u": grid["wind_u"], "wind_v": grid["wind_v"],
        "rain": grid["rain"],
    }
    path = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                         "..", "public", "data", "weather_grid.json"))
    with open(path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print("wrote %s  %.0f KB" % (path, os.path.getsize(path) / 1024.0))
    t0 = datetime.fromtimestamp(epochs[0], timezone.utc) + timedelta(seconds=tz_off)
    t1 = datetime.fromtimestamp(epochs[-1], timezone.utc) + timedelta(seconds=tz_off)
    print("时次 %d 个：%s → %s（本地时间）" % (len(epochs), t0.strftime("%m-%d %H:%M"), t1.strftime("%m-%d %H:%M")))
    for name in ("temp", "humidity", "wind", "wind_u", "wind_v", "rain"):
        vals = grid[name][0]
        print("  %-9s t=0  min %.1f  max %.1f  mean %.1f" % (name, min(vals), max(vals), sum(vals) / len(vals)))


if __name__ == "__main__":
    main()
