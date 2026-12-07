"""
アニメの主線を保持する背景透過と、動画マットのフレームごとの境界補正。

RMBG 2.0 は細い主線や毛先を高い感度で拾う一方、髪の輪の内側のような閉じた背景まで前景にしやすい。
BEN3 は髪の輪の内側を正しく抜く一方、塗りを囲む 1〜2px の主線を削りやすい。
画素ごとの値の組み合わせでは両者の長所を両立できないため、原寸の RGB から暗い主線を検出し、
主線を隔壁として前景の塗りと背景の抜けを分けてから、境界の混色画素の RGB を補正する。
"""

from typing import cast

import cv2
import numpy as np
from numpy.typing import NDArray
from scipy import ndimage, sparse


CROSS = ndimage.generate_binary_structure(2, 1)
SQUARE = ndimage.generate_binary_structure(2, 2)
# 主線の法線方向の画素を参照する OpenCV の remap() が扱える画像の一辺の上限 (OpenCV は幅と高さを SHRT_MAX 未満に制限する)
ANIME_MATTE_MAXIMUM_SIDE = 32766


def BuildAnimeMatte(
    rgb: NDArray[np.uint8],
    rmbg: NDArray[np.uint8],
    ben3: NDArray[np.uint8],
    *,
    should_decontaminate: bool = True,
    is_white_background: bool = False,
) -> NDArray[np.uint8]:
    """
    原寸の RGB と2種類のアルファを使い、主線と塗りを保護したストレート RGBA を構成する。
    しきい値とカーネル半径は短辺1080px を基準とし、解像度に比例して拡縮する。

    Args:
        rgb (NDArray[np.uint8]): H×W×3 の8ビット sRGB
        rmbg (NDArray[np.uint8]): H×W の RMBG 2.0 のアルファ
        ben3 (NDArray[np.uint8]): H×W の BEN3 のアルファ
        should_decontaminate (bool): 境界の混色画素から背景色を取り除くかどうか (False では元の RGB をそのまま使う)
        is_white_background (bool): 白背景の素材として、前景コア内部を保護しつつ境界帯の白フチを輝度から透過するかどうか

    Returns:
        NDArray[np.uint8]: 入力と同じ解像度の H×W×4 のストレート RGBA
    """

    if (
        rmbg.ndim != 2
        or not rmbg.size
        or rgb.shape != (*rmbg.shape, 3)
        or ben3.shape != rmbg.shape
        or rgb.dtype != np.uint8
        or rmbg.dtype != np.uint8
        or ben3.dtype != np.uint8
    ):
        raise ValueError('Expected uint8 RGB and two uint8 alpha masks of matching dimensions.')
    if max(rmbg.shape) > ANIME_MATTE_MAXIMUM_SIDE:
        raise ValueError(f'Expected both image dimensions to be at most {ANIME_MATTE_MAXIMUM_SIDE}px.')

    rgba = np.zeros((*rmbg.shape, 4), dtype=np.uint8)
    scale = max(0.5, min(rmbg.shape) / 1080)

    support = (rmbg > 12) | (ben3 > 12)
    left, top, width, height = cv2.boundingRect(support.astype(np.uint8))
    if width == 0:
        return rgba

    # 以降の処理は前景の候補を囲む矩形だけで実行し、背景の広い画面でも処理時間を抑える
    padding = round(76 * scale)
    window = (
        slice(max(0, top - padding), min(rmbg.shape[0], top + height + padding)),
        slice(max(0, left - padding), min(rmbg.shape[1], left + width + padding)),
    )
    rgb = np.ascontiguousarray(rgb[window])
    rmbg = rmbg[window]
    ben3 = ben3[window]

    # BEN3 の高確信度成分は両モデルが一致する位置を起点にする
    ## 髪束の途中で RMBG が切れても前景は連続する
    consensus = (rmbg >= 217) & (ben3 >= 217)
    ben_support = ben3 >= 128
    if consensus.any():
        ben_support = _ConnectedTo(ben_support, consensus)
    body = ben_support & (ben3 >= 217)
    if not body.any():
        # 前景内部の確証がない入力では、BEN3 の弱い応答をアルファとして返す
        response = ben3 > 15
        output = rgba[window]
        output[response, :3] = rgb[response]
        output[response, 3] = ben3[response]
        return rgba

    # BEN3 の塗り領域を基準にアルファの初期値を作り、両モデルが一致する輪郭は RMBG の濃さまで引き上げる
    body_core = cv2.erode(body.astype(np.uint8), _Ellipse(3, scale)) > 0
    if not body_core.any():
        body_core = body
    core_distance = _DistanceFrom(body_core)
    body_distance = _DistanceFrom(body)
    alpha = np.where(ben_support | ((ben3 > 15) & (body_distance <= 4 * scale)), ben3, 0)
    agreeing_edge = ben_support & (rmbg > 230)
    alpha[agreeing_edge] = np.rint(255 * (ben3[agreeing_edge] / 255) ** 0.48).astype(np.uint8)
    confident_edge = ben_support & (ben3 >= 205) & (rmbg >= 240)
    alpha[confident_edge] = np.maximum(alpha[confident_edge], rmbg[confident_edge])
    alpha[body & (ben3 >= 235)] = 255

    # 両モデルが一致する確実な前景と背景を求め、塗りの明るさを最寄りの前景の縁から引き継ぐ
    agreed_foreground = cv2.erode(((rmbg >= 235) & (ben3 >= 235)).astype(np.uint8), _Ellipse(3, scale)) > 0
    if not agreed_foreground.any():
        agreed_foreground = body_core
    agreed_background = cv2.erode(((rmbg <= 12) & (ben3 <= 12)).astype(np.uint8), _Ellipse(4, scale)) > 0
    lab, lightness = _AnimeLightness(rgb)
    fill_lightness = _NearestFillLightness(lightness, agreed_foreground)

    # Black-Hat は色付きの暗線を拾い、Hessian の主方向は線に沿う接続と横断を区別する
    blackhat = np.maximum.reduce(
        [cv2.morphologyEx(lightness, cv2.MORPH_BLACKHAT, _Ellipse(radius, scale)) for radius in (1, 2, 3)]
    )
    curvature = np.zeros_like(lightness)
    normal_angle = np.zeros_like(lightness)
    for sigma in (0.8 * scale, 1.4 * scale):
        blurred = cv2.GaussianBlur(lightness, (0, 0), sigma)
        horizontal = cv2.Sobel(blurred, cv2.CV_32F, 2, 0, ksize=3, scale=0.25)
        vertical = cv2.Sobel(blurred, cv2.CV_32F, 0, 2, ksize=3, scale=0.25)
        diagonal = cv2.Sobel(blurred, cv2.CV_32F, 1, 1, ksize=3, scale=0.25)
        eigenvalue = (horizontal + vertical + np.hypot(horizontal - vertical, 2 * diagonal)) * 0.5
        is_stronger = eigenvalue > curvature
        curvature[is_stronger] = eigenvalue[is_stronger]
        normal_angle[is_stronger] = 0.5 * np.arctan2(2 * diagonal[is_stronger], (horizontal - vertical)[is_stronger])

    # 法線方向への非極大抑制で、芯と周囲の背景が混ざった画素を分ける
    rows, columns = np.indices(lightness.shape, dtype=np.float32)
    normal_x = np.cos(normal_angle)
    normal_y = np.sin(normal_angle)
    normal_step = 1.25 * scale
    flank_left = cv2.remap(
        lightness,
        columns - normal_step * normal_x,
        rows - normal_step * normal_y,
        cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_REPLICATE,
    )
    flank_right = cv2.remap(
        lightness,
        columns + normal_step * normal_x,
        rows + normal_step * normal_y,
        cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_REPLICATE,
    )
    is_minimum = (lightness <= flank_left + 1.5) & (lightness <= flank_right + 1.5)
    is_dark_ridge = (blackhat >= 8) | (curvature >= 2.5)

    # BEN3 の前景のすぐ外側にあり、塗りより暗く RMBG 2.0 が支持する画素を外周の主線とする
    main = ben3 >= 128
    main_distance = _DistanceFrom(main)
    rim_band = (~agreed_foreground) & (main_distance <= round(4 * scale)) & (rmbg >= 90)
    is_darker_than_fill = lightness <= fill_lightness - 10
    rim_candidates = rim_band & ((blackhat >= 6) | is_darker_than_fill)
    rim = rim_candidates & is_minimum & (curvature >= 1.2) & (core_distance <= 64 * scale)

    # 幅の狭い線の芯をグラフに載せ、前景につながる枝だけを選ぶ
    ## Lab の色差と Hessian の接線を辺ごとに比較し、背景の線と交差する位置でも進行方向の連続性を調べる
    # 縮尺の違うマスクでは線の支持が画素単位でずれるため、強いリッジでのみ隣接画素の支持を認める
    has_neighbor_support = ndimage.maximum_filter(rmbg, footprint=CROSS) >= 64
    has_strand_support = (rmbg >= 64) | ((rmbg >= 39) & has_neighbor_support & (blackhat >= 18))
    narrow_candidates = is_dark_ridge & has_strand_support & ~agreed_foreground & ~agreed_background
    narrow = _DistanceFrom(~narrow_candidates) <= 3.5 * scale
    strand_candidates = narrow_candidates & narrow & is_minimum & (curvature >= 1.7)
    graph_pixels = (rim | strand_candidates) & (core_distance <= 64 * scale)
    graph_rows, graph_columns = graph_pixels.nonzero()
    graph_ids = np.full(graph_pixels.shape, -1, dtype=np.int32)
    graph_ids[graph_pixels] = np.arange(len(graph_rows))
    graph_pad = np.pad(graph_ids, 1, constant_values=-1)
    starts: list[NDArray[np.intp]] = []
    ends: list[NDArray[np.int32]] = []
    for step_row, step_column in ((0, 1), (1, -1), (1, 0), (1, 1)):
        neighbor = graph_pad[graph_rows + step_row + 1, graph_columns + step_column + 1]
        start_ids = np.flatnonzero(neighbor >= 0)
        end_ids = neighbor[start_ids]
        starts.append(start_ids)
        ends.append(end_ids)
    start_ids = np.concatenate(starts)
    end_ids = np.concatenate(ends)
    start_rows, start_columns = graph_rows[start_ids], graph_columns[start_ids]
    end_rows, end_columns = graph_rows[end_ids], graph_columns[end_ids]

    # 分岐次数は隣接画素数でなく、周囲8画素で互いに離れた枝の数から求める
    ## 斜行する1本の線で同じ枝に画素が2つ並んでも、進路の選択が必要な分岐とは数えない
    neighbors = np.stack(
        [
            graph_pad[graph_rows + row + 1, graph_columns + column + 1] >= 0
            for row, column in (
                (-1, 0),
                (-1, 1),
                (0, 1),
                (1, 1),
                (1, 0),
                (1, -1),
                (0, -1),
                (-1, -1),
            )
        ]
    )
    branches = (neighbors & ~np.roll(neighbors, 1, axis=0)).sum(axis=0)
    tangent_agreement = np.abs(np.cos(normal_angle[start_rows, start_columns] - normal_angle[end_rows, end_columns]))
    step_angle = np.arctan2(end_rows - start_rows, end_columns - start_columns)
    tangent_in = np.abs(np.sin(step_angle - normal_angle[start_rows, start_columns]))
    tangent_out = np.abs(np.sin(step_angle - normal_angle[end_rows, end_columns]))
    color_difference = np.linalg.norm(lab[start_rows, start_columns] - lab[end_rows, end_columns], axis=1)
    is_junction = (branches[start_ids] >= 3) | (branches[end_ids] >= 3)
    has_tangent = tangent_agreement >= np.cos(np.deg2rad(35))
    is_along_line = np.minimum(tangent_in, tangent_out) >= np.cos(np.deg2rad(62))

    # 分岐では色差と接線を同時に制限する
    ## 斜めの線はサブピクセル位置で濃さが周期的に変わるため、分岐でない辺の色差は広めに許す
    is_compatible = np.where(
        is_junction,
        (color_difference <= 18) & has_tangent & is_along_line,
        is_along_line & (color_difference <= 38),
    )
    graph = sparse.coo_matrix(
        (
            np.ones(np.count_nonzero(is_compatible), dtype=np.uint8),
            (start_ids[is_compatible], end_ids[is_compatible]),
        ),
        shape=(len(graph_rows), len(graph_rows)),
    ).tocsr()
    count, graph_labels = sparse.csgraph.connected_components(graph, directed=False)
    anchors = (rim | ndimage.binary_dilation(agreed_foreground, structure=SQUARE))[graph_pixels]
    selected_graph = np.zeros(count, dtype=bool)
    selected_graph[graph_labels[anchors]] = True
    strand = np.zeros_like(rim)
    strand[graph_pixels] = selected_graph[graph_labels]
    strand &= ~rim
    core = rim | strand

    # RMBG 自体が細い帯として捉えた毛は、グラフの線芯が1画素途切れても輪をつなぐ
    rmbg_width = _DistanceFrom(rmbg < 39)
    narrow_support = (rmbg_width <= 3.6 * scale) & (rmbg > 15)
    narrow_support &= _DistanceFrom(rmbg_width > 3.6 * scale) > 2.4 * scale
    narrow_ink = narrow_support & (blackhat >= 3) & ~body & (core_distance <= 64 * scale)
    ink_bridge = cv2.morphologyEx(narrow_ink.astype(np.uint8), cv2.MORPH_CLOSE, _Ellipse(1, scale)) > 0
    anchors = (body_distance <= 3 * scale) & (rmbg >= 39)
    thin_strand = _ConnectedTo((ink_bridge & (rmbg > 15)) | anchors, anchors) & narrow_ink

    # BEN3 が背景とし RMBG 2.0 だけが前景とした暗いリッジから、背景の建具や罫線のような長い直線を探す
    low_ben3_ridge = (blackhat >= 3) & (ben3 <= 28) & (rmbg >= 190)
    straight = np.zeros_like(rmbg)
    for width_limit, length, votes in ((4, 34, 25), (0, 72, 45)):
        straight_support = low_ben3_ridge & (rmbg_width > width_limit * scale)
        straight_support &= core_distance <= 170 * scale
        segments = cv2.HoughLinesP(
            straight_support.astype(np.uint8),
            1,
            np.pi / 180,
            max(10, round(votes * scale)),
            minLineLength=round(length * scale),
            maxLineGap=round(7 * scale),
        )
        # 背景の建具や罫線のような長い直線が見つからなかった条件は飛ばす
        if segments is None:
            continue
        # OpenCV 4 は N×1×4、OpenCV 5 は N×4 の配列を返すため、線分ごとの4値へ並べ直す
        for left_x, top_y, right_x, bottom_y in np.asarray(segments, dtype=np.int32).reshape(-1, 4):
            cv2.line(straight, (left_x, top_y), (right_x, bottom_y), 1, max(2, round(5 * scale)))
    background_line = (straight > 0) & (ben3 <= 90) & (body_distance > 1.4 * scale)
    background_line &= (rmbg_width > 4 * scale) | ~narrow_support
    core &= ~background_line

    # 塗りの途切れを挟んだ RMBG 側の輪郭も追いつつ、芯の周囲を線幅として過剰に保護しない
    rmbg_edge = _DistanceFrom(rmbg <= 180) <= 5 * scale
    loop_edge = (rmbg >= 64) & (rmbg_edge | (body_distance <= 3.2 * scale))
    loop_edge &= (blackhat >= 3.5) | (curvature >= 2.5)
    loop_edge &= ~body & (core_distance <= 64 * scale)
    loop_edge &= ~background_line
    loop_path = cv2.morphologyEx(loop_edge.astype(np.uint8), cv2.MORPH_CLOSE, _Ellipse(2, scale)) > 0
    loop_ink = _ConnectedTo(loop_path | core | anchors, anchors | core) & loop_edge
    loop_ink &= is_minimum | (rim_candidates & (blackhat >= 6))
    loop_ink &= _DistanceFrom(strand) > 1.5 * scale
    thin_strand &= _DistanceFrom(strand) > 1.75 * scale

    # 検出した主線へ RMBG 2.0 の濃さを戻し、前景に接する太い主線は不透明にする
    ink = (core | thin_strand | loop_ink) & ~body
    alpha[ink] = np.maximum(alpha[ink], np.rint(0.97 * rmbg[ink]).astype(np.uint8))
    near_rim = core & (ben3 >= 22) & (rmbg >= 180) & (body_distance <= 3.2 * scale)
    alpha[near_rim] = np.maximum(alpha[near_rim], rmbg[near_rim])
    rim_body = rim_candidates & is_darker_than_fill & (blackhat >= 12)
    rim_body &= (rmbg >= 180) & (_DistanceFrom(rim) <= 1.5 * scale) & ~background_line
    ink |= rim_body
    alpha[rim_body] = np.maximum(alpha[rim_body], rmbg[rim_body])
    opaque_rim = core & rim_candidates & (rmbg >= 230)
    alpha[opaque_rim] = np.maximum(alpha[opaque_rim], rmbg[opaque_rim])
    solid_line = opaque_rim & (rmbg >= 240) & (body_distance <= 2.5 * scale)
    alpha[solid_line] = 255
    supported_ink = core & (rmbg >= 216) & (body_distance <= 8 * scale) & (ben3 >= 28)
    alpha[supported_ink] = 255
    alpha[background_line] = 0

    # 両側が背景の色に戻る箇所では RGB の線芯を優先し、BEN3 の境界のにじみを穴へ広げない
    barrier = cv2.dilate(core.astype(np.uint8), CROSS.astype(np.uint8)) > 0
    disagreement = (rmbg >= 39) & (ben3 <= 216) & ~agreed_foreground & ~agreed_background
    # 出力配列を渡さない ndimage.label() はラベル配列と成分数の組を返すが、型定義は整数だけの戻り値も含むため型を確定させる
    cells, cell_count = cast(tuple[NDArray[np.int32], int], ndimage.label(disagreement & ~barrier, structure=CROSS))
    hole = np.zeros_like(ink)
    for cell_id, bounds in enumerate(ndimage.find_objects(cells, max_label=cell_count), start=1):
        cell = cells[bounds] == cell_id
        # すでに透明なセルは判定する必要がない
        if not np.any(alpha[bounds][cell] > 5):
            continue
        # セルの過半数で BEN3 が背景とした場合だけ、主線に囲まれた背景の抜けとみなす
        levels = ben3[bounds][cell]
        if np.count_nonzero(levels <= 15) * 2 > len(levels):
            hole[bounds] |= cell & (ben3[bounds] < 180)

    # 低 BEN3 のセルでは、先に検出した細い隔壁と両側に使える RGB の暗線だけを残す
    reconstructed_ink = thin_strand | (loop_ink & (blackhat >= 5))
    # BEN3 の塗りが背景セルの縁に含まれても、前景の奥にある RMBG の塗りで裏付けられれば維持する
    confirmed_fill = ben_support & (ben3 >= 150) & (rmbg >= 240) & (rmbg_width > 7 * scale)
    alpha[hole & ~(reconstructed_ink | confirmed_fill)] = 0

    # 跳ね毛の塗りは主線が囲む小領域に限定する
    ## 鏡面や窓のように塗りと色が近いだけの背景は、主線に囲まれていないため透明のまま残る
    ink_barrier = cv2.dilate(ink.astype(np.uint8), _Ellipse(1, scale)) > 0
    tip_candidates = (rmbg >= 240) & (ben3 < 217) & ~ink_barrier
    tip_candidates &= (body_distance > 0) & (body_distance <= 12 * scale)
    count, tip_labels, tip_stats, _ = cv2.connectedComponentsWithStats(tip_candidates.astype(np.uint8), connectivity=4)
    tip_labels = np.asarray(tip_labels, dtype=np.int32)
    for tip_id in range(1, count):
        x, y, width, height, area = tip_stats[tip_id]
        # 跳ね毛の先端より大きい領域は、塗りの続きではなく背景の面として扱う
        if area > 400 * scale**2:
            continue
        cell_window = (
            slice(max(0, y - 1), min(alpha.shape[0], y + height + 1)),
            slice(max(0, x - 1), min(alpha.shape[1], x + width + 1)),
        )
        cell = tip_labels[cell_window] == tip_id
        perimeter = ndimage.binary_dilation(cell) & ~cell
        fill_contact = perimeter & body[cell_window]
        enclosure = perimeter & (body[cell_window] | ink_barrier[cell_window])
        # 塗りに接し、外周の7割以上を塗りか主線に囲まれた小領域だけを跳ね毛の先端とする
        if not fill_contact.any() or enclosure.sum() < 0.70 * perimeter.sum():
            continue
        colors = lab[cell_window]
        color_distance = np.linalg.norm(np.median(colors[cell], axis=0) - colors[fill_contact].mean(axis=0))
        if color_distance <= 12:
            alpha[cell_window][cell] = np.maximum(alpha[cell_window][cell], rmbg[cell_window][cell])

    # 両マスクが不透明にした狭い隙間も、すぐ外に同じ色の背景があり、輪郭色が色面を挟む場合は抜く
    reliable_background = _SeedBoundary((ben3 <= 15) & (rmbg <= 24))
    if reliable_background.any():
        distance, labels = cv2.distanceTransformWithLabels(
            (~reliable_background).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL
        )
        labels = np.asarray(labels, dtype=np.int32)
        rows, columns = ((alpha >= 128) & (distance >= 6 * scale) & (distance <= 22 * scale)).nonzero()
        local_palette = np.empty((int(labels.max()) + 1, 3), dtype=np.float32)
        local_palette[labels[reliable_background]] = lab[reliable_background]
        background_colors = local_palette[labels[rows, columns]]
        samples = lab[rows, columns]
        matches_background = np.linalg.norm(samples[:, 1:] - background_colors[:, 1:], axis=1) <= 8
        matches_background &= np.abs(samples[:, 0] - background_colors[:, 0]) <= 13
        matches_background &= np.linalg.norm(background_colors[:, 1:], axis=1) >= 22
        matches_background &= np.linalg.norm(samples[:, 1:], axis=1) >= 22

        # 4方向のいずれかで、両側に暗い主線が挟んでいる画素を隙間の種にする
        enclosed_by_ink = np.zeros(len(rows), dtype=bool)
        step = max(2, round(5 * scale))
        for vertical, horizontal in ((0, 1), (1, 0), (1, 1), (1, -1)):
            side_left = lightness[
                np.clip(rows - vertical * step, 0, alpha.shape[0] - 1),
                np.clip(columns - horizontal * step, 0, alpha.shape[1] - 1),
            ]
            side_right = lightness[
                np.clip(rows + vertical * step, 0, alpha.shape[0] - 1),
                np.clip(columns + horizontal * step, 0, alpha.shape[1] - 1),
            ]
            center = lightness[rows, columns]
            enclosed_by_ink |= (
                (np.minimum(side_left, side_right) + 9 < center)
                & (np.abs(side_left - center) >= 9)
                & (np.abs(side_right - center) >= 9)
            )
        pockets = np.zeros_like(ink)
        pockets[rows, columns] = matches_background
        seed_labels = np.zeros_like(ink)
        seed_labels[rows, columns] = matches_background & enclosed_by_ink
        labels_at_background = labels
        count, labels, stats, _ = cv2.connectedComponentsWithStats(pockets.astype(np.uint8), connectivity=8)
        labels = np.asarray(labels, dtype=np.int32)
        areas = stats[:, cv2.CC_STAT_AREA]
        small_pockets = (areas >= 12 * scale**2) & (areas <= 450 * scale**2)
        boundaries = np.bincount(labels[seed_labels], minlength=count)
        small_pockets &= boundaries >= np.maximum(3, 0.20 * areas)
        small_pockets[0] = False
        clear_pockets = small_pockets[labels]
        if clear_pockets.any():
            close_to_pocket = (_DistanceFrom(clear_pockets) <= 4 * scale) & (distance >= 4 * scale)
            close_to_pocket &= (alpha > 5) & ~clear_pockets
            rows, columns = close_to_pocket.nonzero()
            # 背景色が混ざった隙間の縁も同じ色から求める
            ## 暗い主線は明度差で背景色と区別して残す
            local_background = local_palette[labels_at_background[rows, columns]]
            border_colors = lab[rows, columns]
            similar_border = np.linalg.norm(border_colors[:, 1:] - local_background[:, 1:], axis=1) <= 13
            similar_border &= np.abs(border_colors[:, 0] - local_background[:, 0]) <= 22
            similar_border &= np.linalg.norm(border_colors[:, 1:], axis=1) >= 16
            clear_pockets[rows[similar_border], columns[similar_border]] = True
        alpha[clear_pockets] = 0

    # 白背景・輝度透過モードでは、キャラ内部を保護したまま境界帯の白フチを輝度で消し、細い主線と毛先を保持する
    white_background_rgb: NDArray[np.float32] | None = None
    if is_white_background is True:
        bg_pixels = agreed_background | ((rmbg <= 12) & (ben3 <= 12))
        if bg_pixels.any():
            estimated_white_rgb = np.clip(
                np.percentile(rgb[bg_pixels].astype(np.float32), 20, axis=0),
                235.0,
                255.0,
            ).astype(np.float32)
        else:
            estimated_white_rgb = np.array([252.0, 252.0, 252.0], dtype=np.float32)
        white_background_rgb = estimated_white_rgb
        white_level = float(
            0.2126 * estimated_white_rgb[0] + 0.7152 * estimated_white_rgb[1] + 0.0722 * estimated_white_rgb[2]
        )
        # 圧縮ノイズやわずかなオフホワイトのフリンジを確実に 0 へ落とすため、白レベルへ小さな余白を取る
        effective_white = max(230.0, white_level - 2.0)
        dark_level = 55.0
        rgb_float = rgb.astype(np.float32)
        luminance = 0.2126 * rgb_float[:, :, 0] + 0.7152 * rgb_float[:, :, 1] + 0.0722 * rgb_float[:, :, 2]
        min_channel = np.minimum(np.minimum(rgb_float[:, :, 0], rgb_float[:, :, 1]), rgb_float[:, :, 2])
        # 有彩色の明るい髪や服が輝度だけで透けすぎないよう、輝度と RGB 最小値の小さい方から白との距離を測る
        effective_level = np.minimum(luminance, min_channel)
        luma_alpha = np.rint(
            np.clip((effective_white - effective_level) / (effective_white - dark_level), 0.0, 1.0) * 255.0
        ).astype(np.uint8)

        # キャラ内部の白い服・白目・ハイライトは不透明のまま保護し、背景と連結する境界帯だけを輝度透過の対象にする
        background_seed = agreed_background | (alpha <= 12)
        distance_from_background = _DistanceFrom(background_seed)
        edge_width = max(4.0, 5.0 * scale)
        # 背景から十分に内側の前景コアは主線の有無にかかわらず保護し、外縁の白フチはモデルが高確信度で拾っていても対象にする
        protected_interior = (body_core | agreed_foreground) & (distance_from_background > edge_width)
        edge_band = (~protected_interior) & (
            ((alpha > 0) & (alpha < 250)) | ((alpha > 0) & (distance_from_background <= edge_width))
        )
        # 暗い主線を隔壁にして、背景側から主線を越えずに到達できる白フチと混色帯だけを選ぶ
        fringe_candidates = edge_band & (luma_alpha < 240)
        connected_fringe = _ConnectedTo(fringe_candidates | background_seed, background_seed) & fringe_candidates
        alpha[connected_fringe] = luma_alpha[connected_fringe]

        # 境界帯および背景側へ飛び出した細い主線・毛先は、輝度アルファで濃さを引き上げて保持する
        outer_ink_zone = (
            (~protected_interior)
            & (~background_line)
            & (edge_band | ((body_distance <= 8 * scale) & ((rmbg >= 24) | (ben3 >= 24))))
        )
        # 既存の前景へ連結する暗い主線・毛先だけを救済し、背景の孤立ノイズを拾わない
        foreground_anchor = protected_interior | (alpha >= 128)
        outer_ink_candidates = outer_ink_zone & (luma_alpha >= 32)
        connected_outer_ink = (
            _ConnectedTo(outer_ink_candidates | foreground_anchor, foreground_anchor) & outer_ink_candidates
        )
        alpha[connected_outer_ink] = np.maximum(alpha[connected_outer_ink], luma_alpha[connected_outer_ink])
        ink |= connected_outer_ink & (luma_alpha >= 160)

    # ストレート RGB は輪郭の混色画素だけを補正し、暗い線芯と不透明な塗りは元 RGB を保持する
    output = rgba[window]
    if should_decontaminate is True:
        line = strand | thin_strand
        output[:] = _ComposeStraightRGBA(
            rgb,
            alpha,
            line,
            line & (rmbg >= 60),
            ink,
            scale,
            fixed_background_rgb=white_background_rgb,
        )
    else:
        output[:, :, :3] = rgb
        output[:, :, 3] = alpha
    return rgba


def RefineAnimeMatteFrame(rgb: NDArray[np.uint8], alpha: NDArray[np.uint8]) -> NDArray[np.uint8]:
    """
    MatAnyone2 が伝播した動画マットの1フレームを、元フレームの原寸 RGB で補正したストレート RGBA にする。

    MatAnyone2 は時間方向に安定したマットを返す一方、動きの大きいフレームで塗りを囲む主線が内側へ痩せたり、
    髪の隙間に背景の色を持つ半透明画素が残ったりする。
    深層推論を追加せず、外周の主線の復元・背景色に近い半透明画素の減衰・境界の混色画素の RGB 補正を順に適用する。
    各フレームを独立に補正するため、前後のフレームを保持せず動画の長さによらずメモリ使用量は一定になる。
    アルファの補正量は入力のアルファ・線の濃さ・前景や背景への近さから連続的に決め、入力のアルファが少し変わっただけで補正後のアルファが大きく跳ねないようにする。
    フレームごとに MatAnyone2 のアルファはわずかに揺れるため、しきい値で補正の有無を切り替えると輪郭がフレーム間で点滅する。

    Args:
        rgb (NDArray[np.uint8]): H×W×3 の8ビット sRGB
        alpha (NDArray[np.uint8]): H×W の MatAnyone2 のアルファ

    Returns:
        NDArray[np.uint8]: H×W×4 のストレート RGBA
    """

    if alpha.ndim != 2 or rgb.shape != (*alpha.shape, 3) or rgb.dtype != np.uint8 or alpha.dtype != np.uint8:
        raise ValueError('Expected uint8 RGB and a uint8 alpha matte of matching dimensions.')

    def Ramp(value: NDArray[np.floating], start: float, end: float) -> NDArray[np.float32]:
        """
        start 以下で 0、end 以上で 1 になり、その間を直線でつなぐ補正の重みを求める。

        Args:
            value (NDArray[np.floating]): 重みを求める値
            start (float): 重みが 0 になる値
            end (float): 重みが 1 になる値

        Returns:
            NDArray[np.float32]: 0〜1 の重み
        """

        return np.clip((value - start) / (end - start), 0, 1).astype(np.float32, copy=False)

    def Disk(radius: float) -> NDArray[np.uint8]:
        """
        中心からの距離が半径以内の画素を 1 にした、最大値フィルタ用の円形カーネルを作る。

        Args:
            radius (float): 原寸での半径 (px)

        Returns:
            NDArray[np.uint8]: 一辺が奇数の円形カーネル
        """

        extent = max(1, int(radius))
        offsets = np.arange(-extent, extent + 1)
        return (np.hypot(offsets[:, None], offsets[None, :]) <= radius).astype(np.uint8)

    scale = max(0.5, min(alpha.shape) / 1080)
    rgba = np.zeros((*alpha.shape, 4), dtype=np.uint8)
    left, top, width, height = cv2.boundingRect((alpha > 5).astype(np.uint8))
    # 前景のないフレームは補正対象がないため、透明なまま返す
    if width == 0:
        return rgba

    # 以降の処理は前景を囲む矩形だけで実行し、1フレームあたりの処理時間を抑える
    padding = round(24 * scale)
    window = (
        slice(max(0, top - padding), min(alpha.shape[0], top + height + padding)),
        slice(max(0, left - padding), min(alpha.shape[1], left + width + padding)),
    )
    window_rgb = np.ascontiguousarray(rgb[window])
    window_alpha = alpha[window].astype(np.float32)
    lab, lightness = _AnimeLightness(window_rgb)
    blackhat = np.maximum.reduce(
        [cv2.morphologyEx(lightness, cv2.MORPH_BLACKHAT, _Ellipse(radius, scale)) for radius in (1, 2)]
    )
    # 塗りらしさを、アルファ 200〜250 で 0〜1 へ連続的に上がる値とし、十字の近傍の最小値で塗りの縁の混色画素を外す
    ## 二値のしきい値で塗りを選ぶと、内側の塗りのアルファが1階調変わっただけで主線と比べる塗りが現れたり消えたりし、主線の補正量がフレーム間で跳ねる
    fill_confidence = np.asarray(
        cv2.erode(Ramp(window_alpha, 200, 250), CROSS.astype(np.uint8), borderType=cv2.BORDER_REPLICATE),
        dtype=np.float32,
    )
    # 主線と比べる塗りの実効明度は、塗りらしさで重み付けした周囲の平均にする
    fill_sigma = max(1.5, 2 * scale)
    fill_weight_sum = np.asarray(cv2.GaussianBlur(fill_confidence, (0, 0), fill_sigma), dtype=np.float32)
    weighted_lightness = np.asarray(cv2.GaussianBlur(fill_confidence * lightness, (0, 0), fill_sigma), dtype=np.float32)
    fill_lightness = weighted_lightness / np.maximum(fill_weight_sum, 1e-6)
    # 塗りの縁から主線の外側までが収まる半径で、周囲で最も確かな塗りの塗りらしさを求める (最大値フィルタは値に対して連続に変わる)
    fill_presence = np.asarray(cv2.dilate(fill_confidence, Disk(max(3.0, 4 * scale))), dtype=np.float32)

    # 主線らしさを、Black-Hat の強さと塗りより暗い度合いのうち弱い方に、周囲の塗りらしさを掛けた 0〜1 の連続値にする
    ## 主線とみなす 0.5 の境目は、Black-Hat が 6、塗りとの実効明度の差が 10 の位置にある
    ink_strength = np.minimum(Ramp(blackhat, 3, 9), Ramp(fill_lightness - lightness, 5, 15)) * fill_presence
    is_ink = ink_strength >= 0.5

    # マットの外縁で塗りより暗く前景へ連結する暗線を、主線の芯として前景側へ戻す
    ## 戻す量は、主線らしさ・MatAnyone2 の支持 (アルファ 8〜72 で増える)・前景への近さ・背景への近さの積で決める
    ## 前景と背景への近さはアルファをぼかした値から求め、前景の外側おおむね 3px 以内と、背景に接する輪郭の帯だけを対象にする
    ## MatAnyone2 がわずかでも支持し、前景へ連結する画素に限り、前景から離れた背景の暗い物は前景の外に残す
    foreground = window_alpha >= 128
    blurred_alpha = np.asarray(cv2.GaussianBlur(window_alpha, (0, 0), 2 * scale), dtype=np.float32)
    blurred_transparency = np.asarray(cv2.GaussianBlur(255 - window_alpha, (0, 0), 2 * scale), dtype=np.float32)
    near_foreground = Ramp(blurred_alpha, 10, 40)
    near_background = Ramp(blurred_transparency, 10, 40)
    rim_weight = ink_strength * Ramp(window_alpha, 8, 72) * near_foreground * near_background
    rim_weight *= _ConnectedTo((rim_weight > 0) | foreground, foreground)
    window_alpha += np.maximum(240 - window_alpha, 0) * rim_weight

    # 主線で塗りから隔てられた半透明画素のうち、近傍の確実な背景に近い色のものを背景の残りとして薄くする
    ## 塗りの縁の混色画素は塗りから 1.5〜3.5px で減衰を始め、動きぼけや毛先の半透明を保つ
    ## 減衰量は色の近さ・アルファ・主線らしさ・塗りからの距離から連続的に決め、しきい値の前後を行き来する画素がフレームごとに点滅するのを抑える
    ## 塗りからの遠さは、主線らしさで弱めた塗りらしさの局所最大を半径 1.5・2.5・3.5px で求めて平均し、1 から引いた値にする
    ## 距離変換は塗りの二値マスクが変わると不連続に変わるため、値に対して連続な最大値フィルタで塗りからの遠さを段階的に表す
    background = _SeedBoundary(window_alpha <= 5)
    fill_core = Ramp(window_alpha, 200, 250) * (1 - ink_strength)
    fill_nearness = np.mean(
        [np.asarray(cv2.dilate(fill_core, Disk(radius * scale)), dtype=np.float32) for radius in (1.5, 2.5, 3.5)],
        axis=0,
    )
    fill_weight = 1 - fill_nearness
    # 減衰の重みのどれかが 0 になる画素は計算から外す (各重みは対象の境目で 0 になるため、外しても減衰量は連続する)
    translucent = (window_alpha > 12) & (window_alpha < 196) & (fill_weight > 0) & (ink_strength < 1)
    if background.any() and translucent.any():
        _, labels = cv2.distanceTransformWithLabels(
            (~background).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL
        )
        labels = np.asarray(labels, dtype=np.int32)
        palette = np.empty((int(labels.max()) + 1, 3), dtype=np.float32)
        palette[labels[background]] = lab[background]
        rows, columns = translucent.nonzero()
        background_colors = palette[labels[rows, columns]]
        samples = lab[rows, columns]
        # 色度の差 10 と明度の差 12 を1とした近さで、0.7 以下は最大の減衰、1.4 以上は減衰なしとする
        chroma_score = np.linalg.norm(samples[:, 1:] - background_colors[:, 1:], axis=1) / 10
        lightness_score = np.abs(samples[:, 0] - background_colors[:, 0]) / 12
        color_weight = np.clip((1.4 - np.maximum(chroma_score, lightness_score)) / 0.7, 0, 1)
        # 不透明に近い画素ほど前景の一部である可能性が高いため、アルファ 156〜196 で減衰を弱め、減衰の始まるアルファ 12〜36 でも段階的に強める
        values = window_alpha[rows, columns]
        alpha_weight = Ramp(values, 12, 36) * Ramp(196 - values, 0, 40)
        # 主線らしい画素と塗りに近い画素ほど減衰を弱める
        ink_weight = 1 - ink_strength[rows, columns]
        attenuation = 0.75 * color_weight * alpha_weight * ink_weight * fill_weight[rows, columns]
        window_alpha[rows, columns] = values * (1 - attenuation)

    # 主線の芯は元の RGB を保持し、境界の混色画素だけから背景色を取り除く
    refined_alpha = np.rint(np.clip(window_alpha, 0, 255)).astype(np.uint8)
    ink = is_ink & (refined_alpha > 5)
    line = ink & (_DistanceFrom(~is_ink) <= 2 * scale)
    rgba[window] = _ComposeStraightRGBA(window_rgb, refined_alpha, line, line, ink, scale)
    return rgba


def _Ellipse(radius: float, scale: float) -> NDArray[np.uint8]:
    """
    短辺1080px を基準にした形態学処理用の楕円カーネルを作る。

    Args:
        radius (float): 基準解像度での半径
        scale (float): 基準解像度に対する入力の拡大率

    Returns:
        NDArray[np.uint8]: OpenCV の楕円カーネル
    """

    diameter = 2 * max(1, round(radius * scale)) + 1
    return np.asarray(cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (diameter, diameter)), dtype=np.uint8)


def _DistanceFrom(mask: NDArray[np.bool_]) -> NDArray[np.float32]:
    """
    各画素から最寄りの種画素までの近似ユークリッド距離を計算する。

    Args:
        mask (NDArray[np.bool_]): 距離変換の種画素

    Returns:
        NDArray[np.float32]: 各画素から最寄りの種画素までの距離
    """

    return np.asarray(cv2.distanceTransform((~mask).astype(np.uint8), cv2.DIST_L2, 5), dtype=np.float32)


def _ConnectedTo(candidate: NDArray[np.bool_], seeds: NDArray[np.bool_]) -> NDArray[np.bool_]:
    """
    種画素を含む連結成分を8近傍で選ぶ。

    Args:
        candidate (NDArray[np.bool_]): 伝播を許す領域
        seeds (NDArray[np.bool_]): 連結成分を選ぶための種画素

    Returns:
        NDArray[np.bool_]: 種画素を含む連結成分のマスク
    """

    count, labels = cv2.connectedComponents(candidate.astype(np.uint8), connectivity=8)
    labels = np.asarray(labels, dtype=np.int32)
    selected = np.zeros(count, dtype=bool)
    selected[labels[seeds]] = True
    selected[0] = False
    return selected[labels]


def _AnimeLightness(rgb: NDArray[np.uint8]) -> tuple[NDArray[np.float32], NDArray[np.float32]]:
    """
    Lab 色と、焦げ茶や濃紺のような色付きの暗い主線でもコントラストが出る実効明度を求める。

    Args:
        rgb (NDArray[np.uint8]): H×W×3 の8ビット sRGB

    Returns:
        tuple[NDArray[np.float32], NDArray[np.float32]]: Lab 色と、Lab の明度に RGB の最小値を3割混ぜた実効明度
    """

    lab = np.asarray(cv2.cvtColor(rgb.astype(np.float32) / 255, cv2.COLOR_RGB2LAB), dtype=np.float32)
    minimum_channel = np.minimum(np.minimum(rgb[:, :, 0], rgb[:, :, 1]), rgb[:, :, 2])
    lightness = 0.7 * lab[:, :, 0] + (30 / 255) * minimum_channel.astype(np.float32)
    return lab, lightness.astype(np.float32)


def _SeedBoundary(seeds: NDArray[np.bool_]) -> NDArray[np.bool_]:
    """
    色の最近傍検索に使う種画素の外周を取得する。

    Args:
        seeds (NDArray[np.bool_]): 同じ役割を持つ連結領域のマスク

    Returns:
        NDArray[np.bool_]: 種以外の領域との境界にある種画素のマスク
    """

    interior = cv2.erode(seeds.astype(np.uint8), SQUARE.astype(np.uint8)) > 0
    return seeds & ~interior


def _NearestFillLightness(lightness: NDArray[np.float32], fill: NDArray[np.bool_]) -> NDArray[np.float32]:
    """
    各画素に、最寄りの前景の塗りの縁にある実効明度を割り当てる。

    Args:
        lightness (NDArray[np.float32]): 実効明度
        fill (NDArray[np.bool_]): 確実な前景の塗り

    Returns:
        NDArray[np.float32]: 最寄りの塗りの縁の実効明度
    """

    fill_boundary = _SeedBoundary(fill)
    _, nearest_fill = cv2.distanceTransformWithLabels(
        (~fill_boundary).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL
    )
    nearest_fill = np.asarray(nearest_fill, dtype=np.int32)
    fill_palette = np.zeros(int(nearest_fill.max()) + 1, dtype=np.float32)
    fill_palette[nearest_fill[fill_boundary]] = lightness[fill_boundary]
    return fill_palette[nearest_fill]


def _ComposeStraightRGBA(
    rgb: NDArray[np.uint8],
    alpha: NDArray[np.uint8],
    line: NDArray[np.bool_],
    line_reference: NDArray[np.bool_],
    ink: NDArray[np.bool_],
    scale: float,
    *,
    fixed_background_rgb: NDArray[np.float32] | None = None,
) -> NDArray[np.uint8]:
    """
    境界の混色画素から近傍の背景色を取り除き、ストレート RGBA を組み立てる。
    暗い主線の芯と不透明な塗りは元の RGB を保持し、完全透明な画素の RGB は隣接する前景色で延長する。

    Args:
        rgb (NDArray[np.uint8]): H×W×3 の8ビット sRGB
        alpha (NDArray[np.uint8]): H×W の推定済みアルファ
        line (NDArray[np.bool_]): 背景から離れた細い線の画素
        line_reference (NDArray[np.bool_]): 細い線の色の基準に使う画素
        ink (NDArray[np.bool_]): 元の RGB を保持する主線の画素
        scale (float): 基準解像度に対する入力の拡大率
        fixed_background_rgb (NDArray[np.float32] | None): 既知の単色背景色 (指定時は近傍背景の代わりに逆算へ使う)

    Returns:
        NDArray[np.uint8]: H×W×4 のストレート RGBA
    """

    output = np.zeros((*alpha.shape, 4), dtype=np.uint8)
    output[:, :, :3] = rgb
    output[alpha == 0, :3] = 0
    output[:, :, 3] = alpha
    background = _SeedBoundary(alpha <= 5)
    mixed = (alpha > 0) & (alpha < 250)
    if mixed.any() and (fixed_background_rgb is not None or background.any()):
        coordinates = mixed.nonzero()
        amount = alpha[coordinates].astype(np.float32)[:, None] / 255
        observed = rgb[coordinates].astype(np.float32)
        if fixed_background_rgb is not None:
            local_background = np.broadcast_to(fixed_background_rgb, observed.shape)
        else:
            _, labels = cv2.distanceTransformWithLabels(
                (~background).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL
            )
            labels = np.asarray(labels, dtype=np.int32)
            palette = np.empty((int(labels.max()) + 1, 3), dtype=np.uint8)
            palette[labels[background]] = rgb[background]
            local_background = palette[labels[coordinates]].astype(np.float32)
        # 混色画素の前景色を F = (C - (1-α)B) / α で求める
        ## 低アルファで近傍背景の小さな色差が増幅しないよう分母を制限する
        corrected = observed + (1 - amount) * (observed - local_background) / np.maximum(amount, 0.18)
        # 周辺の RGB が明るい細線では、白を含む観測値を主線色へ混ぜない
        line_colors = np.asarray(cv2.erode(np.where(line_reference[:, :, None], rgb, 255), _Ellipse(8, scale)))
        ink_reference = line_colors[coordinates].astype(np.float32)
        ink_edge = line[coordinates] & ((local_background - ink_reference).mean(axis=1) >= 30)
        # 明るい壁から分離した線の色を周辺の線芯と連続させる
        light_background = ink_edge & (local_background.min(axis=1) >= 140)
        corrected[light_background] = np.minimum(corrected[light_background], ink_reference[light_background] - 12)
        is_dark_core = ink[coordinates] & (~light_background | ((observed - ink_reference).mean(axis=1) < 6))
        is_dark_core &= (observed.mean(axis=1) <= 55) | ((local_background - observed).mean(axis=1) >= 24)
        # 主線の芯は、アルファ 150〜178 で背景色を取り除いた RGB から元の RGB へ連続的に移す
        ## アルファのしきい値で元の RGB へ切り替えると、アルファが1階調変わっただけで主線の RGB が黒から元の色へ跳ぶ
        ## 範囲外の補正値のまま混ぜると、0〜255 へ収めた後の RGB が移行範囲の終わりで急に変わるため、先に範囲へ収める
        corrected = np.clip(corrected, 0, 255)
        keep_observed = is_dark_core * np.clip((alpha[coordinates].astype(np.float32) - 150) / 28, 0, 1)
        corrected += (observed - corrected) * keep_observed[:, None]
        output[coordinates[0], coordinates[1], :3] = np.rint(np.clip(corrected, 0, 255)).astype(np.uint8)

    # 画像を縮小する処理に備え、完全透明な画素の RGB は隣接する前景色で延長する
    foreground_boundary = _SeedBoundary(alpha > 5)
    if foreground_boundary.any() and np.any(alpha == 0):
        distance, foreground_labels = cv2.distanceTransformWithLabels(
            (~foreground_boundary).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL
        )
        foreground_labels = np.asarray(foreground_labels, dtype=np.int32)
        foreground_palette = np.empty((int(foreground_labels.max()) + 1, 3), dtype=np.uint8)
        foreground_palette[foreground_labels[foreground_boundary]] = output[foreground_boundary, :3]
        transparent_fringe = (alpha == 0) & (distance <= 4 * scale)
        output[transparent_fringe, :3] = foreground_palette[foreground_labels[transparent_fringe]]
    return output
