#!/usr/bin/env python3
"""ディズニー（ランド／シー）「今日」の時間別待ち時間を取得して
today-land.json / today-sea.json を出力する。

データ源: disneyreal.asumirai.info のリアルタイムページ
  https://disneyreal.asumirai.info/realtime/disneyland-wait-YYYY-M-D.html
  https://disneyreal.asumirai.info/realtime/disneysea-wait-YYYY-M-D.html
待ち時間はグラフ画像（4枚/パーク）で描かれているため、既存の抽出パイプライン
（~/workspace/disney/data/extract.py）の当日分だけを自己完結化したもの:
  ページHTML → 画像URL → グリッド検出 → 列レイアウト（固定表）→
  セル二値化 → 数字テンプレート照合（digit_templates.npz）。
注意: 当日分の日付ページ（disneyland-wait-YYYY-M-D.html）は当日は 404 で
翌日公開だが、表画像（realtime/images/lan-wait-YYYYMMDD-1-670.png 等）だけは
当日中も同URLで生成・更新されている（2026-12-01 夜に実測確認）。
そのため画像がページから見つからない場合はURLを直接組み立てて取得する。
ただし画像の生成タイミングはサイト側依存で、2026-12-01 は最終生成が
17:16 JST（データは17:15の行まで）だった。日中はもっと新しい行まで
入っている想定だが、鮮度はサイト側の生成 cadence に左右される。
最終確定版（全30行）は翌日に日付ページとともに公開される。
ヘッダーOCRには依存しない（列数が固定レイアウトと一致する場合のみ採用し、
一致しない画像は警告してその画像分を欠落させる）。

出力形式は静的版の月別JSON（assets/data/disney-{land,sea}-YYYY-MM.json）の
1日分形式に合わせる:
  { "YYYY-MM-DD": { "times": [...], "rows": {アトラクション: {時刻: 値|null}},
                    "open": bool, "fetched_at": iso,
                    "stats": {"avg","max","n"} | null } }
stats はスペース版 day-stats と同じ定義（人気機種 ランド8 / シー10 の
数値セルの平均・最大・件数）。app.js は chips 表示に使う。
あわせて同じ内容をパーク別に live-land-YYYY-MM-DD.json /
live-sea-YYYY-MM-DD.json にも書き出す（速報アーカイブ。毎晩の再生成
build_data.py が、確定データの無い日の仮埋めに使う）。

依存: opencv-python-headless, numpy（+ 同梱の digit_templates.npz）
使い方:
  python3 fetch_today.py [--outdir DIR] [--force] [--date YYYY-MM-DD]
  JST 7:00〜22:00 以外はスキップする（--force で無効化）。
配置想定: リポジトリの tools/fetch_today.py + tools/digit_templates.npz
（出力は ../assets/data/today-{land,sea}.json）。
"""
import argparse, json, os, re, subprocess, sys, tempfile, time
import urllib.request
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np

JST = timezone(timedelta(hours=9))
BASE = "https://disneyreal.asumirai.info"
UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
      "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")
HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_OUTDIR = os.path.normpath(os.path.join(HERE, "..", "assets", "data"))
TPL_PATH = os.path.join(HERE, "digit_templates.npz")

PARK_JP = {"land": "disneyland", "sea": "disneysea"}
IMG_PREFIX = {"land": "lan", "sea": "sea"}

# Column layouts per (park, image index) — extract.py から複製（2026-11-22 実画像で確認済み）。
LAYOUTS = {
    ("land", 1): ["ビッグサンダー・マウンテン","スプラッシュ・マウンテン","美女と野獣“魔法のものがたり”","プーさんのハニーハント","ホーンテッドマンション","ベイマックスのハッピーライド","モンスターズ・インク“ライド＆ゴーシーク！”","スター・ツアーズ：ザ・アドベンチャーズ・コンティニュー"],
    ("land", 2): ["カリブの海賊","ジャングルクルーズ：ワイルドライフ・エクスペディション","ウエスタンリバー鉄道","スイスファミリー・ツリーハウス","魅惑のチキルーム：スティッチ・プレゼンツ“アロハ・エ・コモ・マイ！”","カントリーベア・シアター","蒸気船マークトウェイン号","トムソーヤ島いかだ","ウエスタンランド・シューティングギャラリー"],
    ("land", 3): ["ビーバーブラザーズのカヌー探険","イッツ・ア・スモールワールド","ピーターパン空の旅","白雪姫と七人のこびと","シンデレラのフェアリーテイル・ホール","ミッキーのフィルハーマジック","ピノキオの冒険旅行","空飛ぶダンボ","キャッスルカルーセル","アリスのティーパーティー"],
    ("land", 4): ["ロジャーラビットのカートゥーンスピン","ミニーの家","チップとデールのツリーハウス","ガジェットのゴーコースター","ドナルドのボート","グーフィーのペイント＆プレイハウス","スティッチ・エンカウンター"],
    ("sea", 1): ["アナとエルサのフローズンジャーニー","ラプンツェルのランタンフェスティバル","ピーターパンのネバーランドアドベンチャー","フェアリー・ティンカーベルのビジーバギー","ソアリン：ファンタスティック・フライト","タワー・オブ・テラー","トイ・ストーリー・マニア！","インディ・ジョーンズ・アドベンチャー：クリスタルスカルの魔宮","レイジングスピリッツ","センター・オブ・ジ・アース"],
    ("sea", 2): ["トランジットスチーマーライン（メディテレーニアンハーバー）","ヴェネツィアン・ゴンドラ","フォートレス・エクスプロレーション","タートル・トーク","ビッグシティ・ヴィークル","トランジットスチーマーライン（アメリカンウォーターフロント）","ディズニーシー・エレクトリックレールウェイ（アメリカンウォーターフロント）"],
    ("sea", 3): ["ニモ＆フレンズ・シーライダー","アクアトピア","ディズニーシー・エレクトリックレールウェイ（ポートディスカバリー）","トランジットスチーマーライン（ロストリバーデルタ）","マジックランプシアター","ジャスミンのフライングカーペット","シンドバッド・ストーリーブック・ヴォヤッジ","キャラバンカルーセル"],
    ("sea", 4): ["マーメイドラグーンシアター","アリエルのプレイグラウンド","フランダーのフライングフィッシュコースター","スカットルのスクーター","ジャンピン・ジェリーフィッシュ","ブローフィッシュ・バルーンレース","ワールプール","海底２万マイル"],
}

# day-stats の平均対象（人気機種）— backtest.py DISNEY_IMG1 と同一
POPULAR = {
    "land": ["ビッグサンダー・マウンテン", "スプラッシュ・マウンテン",
             "美女と野獣“魔法のものがたり”", "プーさんのハニーハント",
             "ホーンテッドマンション", "ベイマックスのハッピーライド",
             "モンスターズ・インク“ライド＆ゴーシーク！”",
             "スター・ツアーズ：ザ・アドベンチャーズ・コンティニュー"],
    "sea": ["アナとエルサのフローズンジャーニー", "ラプンツェルのランタンフェスティバル",
            "ピーターパンのネバーランドアドベンチャー", "フェアリー・ティンカーベルのビジーバギー",
            "ソアリン：ファンタスティック・フライト", "タワー・オブ・テラー",
            "トイ・ストーリー・マニア！", "インディ・ジョーンズ・アドベンチャー：クリスタルスカルの魔宮",
            "レイジングスピリッツ", "センター・オブ・ジ・アース"],
}


def fetch(url, binary=False, retries=3):
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                data = r.read()
            return data if binary else data.decode("utf-8", "ignore")
        except Exception:
            if i == retries - 1:
                break
            time.sleep(2 * (i + 1))
    try:
        p = subprocess.run(["curl", "-sS", "--max-time", "60", "-A", UA, url],
                           capture_output=True, timeout=70)
        if p.returncode == 0 and p.stdout:
            return p.stdout if binary else p.stdout.decode("utf-8", "ignore")
    except Exception:
        pass
    return None


# ---------- digit templates（extract.py から複製） ----------
_templates = {}

def load_templates():
    if _templates:
        return True
    if not os.path.exists(TPL_PATH):
        return False
    z = np.load(TPL_PATH)
    for k in z.files:
        ch = k.split("_")[0]
        _templates.setdefault(ch, []).append(z[k].astype(np.float32))
    return True


def cell_components(cell_gray):
    _, bw = cv2.threshold(cell_gray, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    if np.mean(bw > 0) > 0.6:  # light text on dark bg (e.g. black cells for 200+)
        _, bw = cv2.threshold(cell_gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    n, labels, stats, _ = cv2.connectedComponentsWithStats(bw, 8)
    comps = []
    for i in range(1, n):
        x, y, w, h, area = stats[i]
        if area < 12 or h < 6 or w < 2:
            continue
        if h > cell_gray.shape[0] * 0.95 and w > cell_gray.shape[1] * 0.9:
            continue
        glyph = (labels[y:y + h, x:x + w] == i).astype(np.float32)
        glyph = cv2.resize(glyph, (24, 32), interpolation=cv2.INTER_AREA)
        comps.append((x, glyph, w, h))
    comps.sort(key=lambda t: t[0])
    return comps


def classify_cell(cell_gray):
    comps = cell_components(cell_gray)
    if not comps:
        return None, "empty"
    if len(comps) == 1:
        _, g, w, h = comps[0]
        if w > h * 1.6:
            return None, "dash"
    digits = ""
    for _, g, w, h in comps:
        if w > 20 and h > 20:  # kanji-sized glyph (休/止)
            return None, "status"
        best, bestscore = None, -1
        for ch, samples in _templates.items():
            for s in samples:
                score = float(np.mean(g * s) / (np.mean(g * g) ** 0.5 * np.mean(s * s) ** 0.5 + 1e-9))
                if score > bestscore:
                    best, bestscore = ch, score
        if best is None or bestscore < 0.55:
            return None, "unknown"
        digits += best
    try:
        return int(digits), "num"
    except ValueError:
        return None, "unknown"


# ---------- grid（extract.py から複製） ----------
def detect_grid(gray):
    for frac in (0.7, 0.55, 0.45):
        grid = _detect_grid_frac(gray, frac)
        if grid:
            return grid
    return None


def _detect_grid_frac(gray, frac):
    h, w = gray.shape
    edges = cv2.Canny(gray, 50, 150)
    rowsum = edges.sum(axis=1)

    def cluster(vals, tol=3):
        out = []
        for v in vals:
            if out and v - out[-1][-1] <= tol:
                out[-1].append(v)
            else:
                out.append([v])
        return [int(np.mean(g)) for g in out]

    hl = cluster([y for y in range(h) if rowsum[y] > 255 * w * frac])
    if len(hl) < 5:
        return None
    diffs = [b - a for a, b in zip(hl, hl[1:]) if 20 < b - a < 60]
    if not diffs:
        return None
    pitch = int(np.median(diffs))
    y0 = hl[0]
    nrows = int(round((hl[-1] - y0) / pitch))
    # 2026-12-09 変更（れい承認）: 当日画像は昼時点では行数が少なく
    # （例: 12:15まで11行）、20行しきい値だと夕方まで速報が流れなかった。
    # 6行以上あれば読むように緩める。速報は途中経過の値で、確定データが
    # 届けば翌日の再生成で上書きされるため、早い段階のブレは許容する。
    if nrows < 6 or nrows > 40:
        return None
    ys = [y0 + pitch * i for i in range(nrows + 1)]
    hdr_edges = cv2.Canny(gray[0:y0, :], 50, 150)
    hcolsum = hdr_edges.sum(axis=0)
    vl = cluster([x for x in range(w) if hcolsum[x] > 255 * y0 * 0.55])
    if len(vl) < 3:
        return None
    xs = [0] + vl + [w - 2]
    widths = [b - a for a, b in zip(xs, xs[1:])]
    med = float(np.median(widths))
    while len(widths) > 4 and widths[0] < 0.45 * med:
        xs.pop(0)
        widths.pop(0)
        med = float(np.median(widths))
    while len(widths) > 4 and widths[-1] < 0.45 * med:
        xs.pop()
        widths.pop()
        med = float(np.median(widths))
    unit = float(np.median(widths))
    nxs = [xs[0]]
    for a, b in zip(xs, xs[1:]):
        wd = b - a
        if wd > 1.6 * unit:
            n = int(round(wd / unit))
            for k in range(1, n):
                nxs.append(int(a + wd * k / n))
        nxs.append(b)
    xs = nxs
    return xs, ys


# ---------- 当日分抽出（extract.py process_day の当日特化版） ----------
def process_day(park, date, tmpdir):
    y, m, d = date.split("-")
    url = f"{BASE}/realtime/{PARK_JP[park]}-wait-{y}-{int(m)}-{int(d)}.html"
    html = fetch(url)
    ymd = f"{y}{int(m):02d}{int(d):02d}"
    img_urls = []
    if html:
        for i in range(1, 5):
            pat = rf"realtime/images/{IMG_PREFIX[park]}-wait-{ymd}-{i}-670\.png"
            if re.search(pat, html):
                img_urls.append(f"{BASE}/realtime/images/{IMG_PREFIX[park]}-wait-{ymd}-{i}-670.png")
    if not img_urls:
        # 当日分は日付ページが 404（翌日公開）でも、表画像だけは当日URLで
        # 生成されている（2026-12-01 実測で確認）。URLを直接組み立てて使う。
        img_urls = [f"{BASE}/realtime/images/{IMG_PREFIX[park]}-wait-{ymd}-{i}-670.png"
                    for i in range(1, 5)]
    records = []
    warns = []
    for idx, iu in enumerate(img_urls, start=1):
        fn = os.path.join(tmpdir, os.path.basename(iu))
        data = fetch(iu, binary=True)
        if not data:
            return None, f"img dl fail {iu}"
        if not data.startswith(b"\x89PNG"):
            warns.append(f"img{idx}: not a PNG (skipped) {iu}")
            continue
        with open(fn, "wb") as f:
            f.write(data)
        time.sleep(0.4)
        img = cv2.imread(fn)
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        grid = detect_grid(gray)
        if not grid:
            # 日中は表画像が生成途中でグリッドを検出できないことがある
            # （2026-12-02 13:24／16:25 の定時実行で実測）。画像単位の
            # スキップとして扱い、次の定時実行で再試行すればよい状態にする。
            warns.append(f"img{idx}: grid not detected (skipped) {iu}")
            continue
        xs, ys = grid
        ncol = len(xs) - 2  # attraction columns
        want = LAYOUTS.get((park, idx))
        if want and len(want) == ncol:
            resolved = list(want)
        else:
            warns.append(f"img{idx}: cols={ncol} want={len(want) if want else '?'} (skipped)")
            continue
        # merged "closed all day" columns: uniform gray body
        hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
        closed_cols = set()
        mid = (len(ys) - 1) // 2
        for ci in range(ncol):
            strip = hsv[ys[mid] + 6:ys[mid + 1] - 6, xs[ci + 1] + 6:xs[ci + 2] - 6]
            if strip.size and np.mean((strip[:, :, 1] < 40) & (strip[:, :, 2] > 140) & (strip[:, :, 2] < 220)) > 0.9:
                closed_cols.add(ci)
        base_minutes = 7 * 60 + 15
        for r in range(len(ys) - 1):
            tmin = base_minutes + 30 * r
            tstr = f"{tmin // 60:02d}:{tmin % 60:02d}"
            for ci in range(ncol):
                if ci in closed_cols:
                    wait = None
                else:
                    cell = gray[ys[r] + 3:ys[r + 1] - 3, xs[ci + 1] + 3:xs[ci + 2] - 3]
                    wait, _kind = classify_cell(cell)
                records.append({"time": tstr, "attraction": resolved[ci], "wait": wait})
    if not records:
        # 全画像が画像単位の理由でスキップされた場合は、源サイト側の
        # 生成タイミング依存の「まだ準備できていない」状態として区別する。
        # 失敗ではなく次の定時実行で再試行すればよい。
        if img_urls and len(warns) == len(img_urls):
            if all("not a PNG" in w for w in warns):
                # 当日分の表画像がまだ生成されていない（全画像が404等）
                return None, "not_published"
            return None, "not_ready"
        return None, "no records (" + "; ".join(warns) + ")"
    return (records, warns), "ok"


def build_day(records, fetched_at):
    times = sorted({r["time"] for r in records})
    rows = {}
    for r in records:
        rows.setdefault(r["attraction"], {})[r["time"]] = r["wait"]
    return times, rows


def compute_stats(park, rows):
    vals = [v for a in POPULAR[park] for v in rows.get(a, {}).values() if isinstance(v, int)]
    if not vals:
        return None
    return {"avg": round(sum(vals) / len(vals), 2), "max": max(vals), "n": len(vals)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--outdir", default=DEFAULT_OUTDIR)
    ap.add_argument("--force", action="store_true", help="JST 7:00-22:00 以外でも実行する")
    ap.add_argument("--date", help="対象日 YYYY-MM-DD（既定は今日。検証用）")
    args = ap.parse_args()

    now = datetime.now(JST)
    if not args.force and not (7 <= now.hour < 22):
        print(f"skip: JST {now:%H:%M} is outside 07:00-22:00")
        return 0
    date = args.date or now.strftime("%Y-%m-%d")
    if not load_templates():
        print(f"ERROR: digit templates not found at {TPL_PATH}", file=sys.stderr)
        return 1

    os.makedirs(args.outdir, exist_ok=True)
    ok_parks = 0
    skip_parks = 0
    fail_parks = 0
    with tempfile.TemporaryDirectory() as tmpdir:
        for park in ("land", "sea"):
            result, status = process_day(park, date, tmpdir)
            if result is None:
                if status == "not_published":
                    print(f"{park}: SKIP (today's images not published yet)")
                    skip_parks += 1
                    continue
                if status == "not_ready":
                    print(f"{park}: SKIP (today's images not ready yet)")
                    skip_parks += 1
                    continue
                print(f"{park}: FAILED ({status})")
                fail_parks += 1
                continue
            records, warns = result
            times, rows = build_day(records, now)
            day = {"times": times, "rows": rows,
                   "open": any(isinstance(v, int) for r in rows.values() for v in r.values()),
                   "fetched_at": now.isoformat(timespec="seconds"),
                   "stats": compute_stats(park, rows)}
            out = os.path.join(args.outdir, f"today-{park}.json")
            with open(out, "w", encoding="utf-8") as f:
                json.dump({date: day}, f, ensure_ascii=False, separators=(",", ":"))
            # 速報アーカイブ: その日の最後の成功分が最も完全な姿になるよう
            # 毎回上書きする。build_data.py が確定データの無い日の仮埋めに使う
            # （確定が届けば置き換わる）。SKIP / FAILED のパークでは書かない。
            archive = os.path.join(args.outdir, f"live-{park}-{date}.json")
            with open(archive, "w", encoding="utf-8") as f:
                json.dump({date: day}, f, ensure_ascii=False, separators=(",", ":"))
            print(f"{park}: archived {archive}")
            n_num = sum(1 for r in rows.values() for v in r.values() if isinstance(v, int))
            print(f"{park}: wrote {out}: attractions={len(rows)} times={len(times)} numeric_cells={n_num}")
            for w in warns:
                print(f"{park}: WARN {w}")
            ok_parks += 1
    if ok_parks:
        return 0
    if skip_parks and not fail_parks:
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
