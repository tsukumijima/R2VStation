import io
import json
import subprocess
import time
from dataclasses import replace
from fractions import Fraction
from pathlib import Path

import av
import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from numpy.typing import NDArray
from PIL import Image

from app.app import app
from app.schemas import JobResponse
from app.services import processing
from app.services.anime_dehalo import AnimeDehaloSettings, ApplyAnimeDehalo
from app.services.models import BEN3Model


IDENTITY = AnimeDehaloSettings(dehalo_strength=0, edge_softness=0, gamma=1, saturation=1, line_warmth=0)


def RunJob(client: TestClient, path: str, filename: str, content: bytes, data: dict[str, str]) -> bytes:
    """
    素材をアップロードし、ジョブの結果を HTTP で取得する。

    Args:
        client (TestClient): テスト用 Worker のクライアント
        path (str): ジョブを受け付けるパス
        filename (str): 入力ファイル名
        content (bytes): 入力ファイルのバイト列
        data (dict[str, str]): フォームの処理設定

    Returns:
        bytes: 結果ファイルのバイト列
    """

    accepted = client.post(path, files={'file': (filename, content)}, data=data)
    assert accepted.status_code == 202, accepted.text
    job = JobResponse.model_validate(accepted.json())
    deadline = time.monotonic() + 25
    # タイムアウトまで状態を取得し、失敗時にはジョブが返した理由を残す
    while job.status in ('queued', 'running') and time.monotonic() < deadline:
        time.sleep(0.025)
        job = JobResponse.model_validate(client.get(f'/api/jobs/{job.id}').json())
    assert job.status == 'succeeded', job
    assert len(job.files) == 1
    response = client.get(job.files[0].url)
    assert response.status_code == 200
    return response.content


def ToPNG(image: Image.Image, **save_options: int) -> bytes:
    """
    テスト画像をアップロード用の PNG に変換する。

    Args:
        image (Image.Image): 保存する画像
        **save_options (int): PNG の保存設定

    Returns:
        bytes: PNG のバイト列
    """

    output = io.BytesIO()
    image.save(output, format='PNG', **save_options)
    return output.getvalue()


@pytest.mark.parametrize('dtype', [np.uint8, np.uint16])
def test_identity_and_soft_mask_preserve_untouched_pixels(dtype: type[np.uint8] | type[np.uint16]) -> None:
    # 低い階調も含む画像を作り、適用量0と恒等指定での量子化を検出する
    rgb = np.arange(6, 150, dtype=dtype).reshape(8, 6, 3)
    mask_alpha = np.broadcast_to(np.array([0, 0, 0.25, 0.5, 1, 1], dtype=np.float32), rgb.shape[:2])
    assert np.array_equal(ApplyAnimeDehalo(rgb, IDENTITY, mask_alpha), rgb)

    # 同じ画素の補正量がマスクの濃度に応じて変わる
    settings = replace(IDENTITY, gamma=0.75)
    full = ApplyAnimeDehalo(rgb, settings)
    masked = ApplyAnimeDehalo(rgb, settings, mask_alpha)
    assert np.array_equal(masked[:, :2], rgb[:, :2])
    assert np.array_equal(masked[:, 4:], full[:, 4:])
    expected = rgb[:, 2:4] + mask_alpha[:, 2:4, None] * (full[:, 2:4].astype(np.float32) - rgb[:, 2:4])
    assert np.max(np.abs(masked[:, 2:4] - expected)) <= 1


def test_reduces_white_halo_and_keeps_step_edges_and_catchlights() -> None:
    # 線の左右に白ハローを作り、下には孤立した瞳ハイライト、右には正常な明暗の境目を置く
    rgb = np.full((128, 192, 3), 140, dtype=np.uint8)
    rgb[:56, 47] = 169
    rgb[:56, 48] = 36
    rgb[:56, 49] = 169
    rgb[72:104, 28:66] = 54
    rgb[86:88, 46:48] = 252
    rgb[:, 140:] = 202

    dehalo = ApplyAnimeDehalo(rgb, replace(IDENTITY, dehalo_strength=0.90))
    softened = ApplyAnimeDehalo(rgb, replace(IDENTITY, dehalo_strength=0.90, edge_softness=0.30))
    for output in (dehalo, softened):
        assert 140 <= int(output[24, 47, 0]) < 161
        assert np.array_equal(output[10:40, 48], rgb[10:40, 48])
        assert np.array_equal(output[86:88, 46:48], rgb[86:88, 46:48])
        assert np.array_equal(output[:, 138:142], rgb[:, 138:142])
    assert int(softened[24, 47, 0]) < int(dehalo[24, 47, 0])


def test_gamma_then_saturation_use_bt709_luma() -> None:
    rgb = np.full((1, 1, 3), (149, 93, 52), dtype=np.uint8)
    corrected = ApplyAnimeDehalo(rgb, replace(IDENTITY, gamma=0.88, saturation=1.2))
    red, green, blue = [(channel / 255) ** 0.88 for channel in (149, 93, 52)]
    luma = red * 0.2126 + green * 0.7152 + blue * 0.0722
    expected = [round(255 * (luma + 1.2 * (channel - luma))) for channel in (red, green, blue)]
    assert corrected[0, 0].tolist() == expected


def test_warmth_tints_thin_line_with_bounded_lift() -> None:
    # 中間の線を補正し、幅のある暗い塗りとエッジが密集した模様を残す
    rgb = np.full((100, 128, 3), (189, 175, 165), dtype=np.uint8)
    rgb[:, 28] = 40
    rgb[10:90, 50:64] = 40
    rgb[10:90, 80:120:2] = 40
    corrected = ApplyAnimeDehalo(rgb, replace(IDENTITY, line_warmth=0.5))
    red, green, blue = corrected[50, 28].tolist()
    assert red > green > blue > 40
    assert 0.2126 * red + 0.7152 * green + 0.0722 * blue <= 59
    assert np.array_equal(corrected[:, 27], rgb[:, 27])
    assert np.array_equal(corrected[24:76, 50:64], rgb[24:76, 50:64])
    assert np.array_equal(corrected[24:76, 94:106], rgb[24:76, 94:106])


def test_image_endpoint_uses_ben3_only_for_opaque_foreground(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[int, int]] = []

    def PredictMask(self: BEN3Model, image: Image.Image) -> Image.Image:
        """
        不透明な入力に背景、半透明の境界、前景を持つマスクを返す。

        Args:
            self (BEN3Model): 差し替え先のモデル
            image (Image.Image): マスクの解像度を決める入力

        Returns:
            Image.Image: 人物領域を模した L モードのマスク
        """

        calls.append(image.size)
        mask = Image.new('L', image.size)
        mask.paste(128, (16, 0, 32, image.height))
        mask.paste(255, (32, 0, image.width, image.height))
        return mask

    monkeypatch.setattr(BEN3Model, 'predict_mask', PredictMask)
    image = Image.new('RGB', (48, 24), (140, 94, 66))
    source = ToPNG(image)
    options = {'dehalo_strength': '0', 'edge_softness': '0', 'gamma': '0.70', 'saturation': '1'}
    with TestClient(app) as client:
        foreground = RunJob(client, '/api/image/anime-dehalo', 'opaque.png', source, options)
        full = RunJob(client, '/api/image/anime-dehalo', 'opaque.png', source, options | {'mask_mode': 'full'})

    masked = Image.open(io.BytesIO(foreground))
    rgb = np.asarray(masked, dtype=np.uint8)
    full_rgb = np.asarray(Image.open(io.BytesIO(full)), dtype=np.uint8)
    assert calls == [image.size]
    assert masked.has_transparency_data is False
    assert np.array_equal(rgb[:, :16], np.asarray(image)[:, :16])
    assert np.array_equal(rgb[:, 32:], full_rgb[:, 32:])
    assert np.all((rgb[:, 16:32, 0] > 140) & (rgb[:, 16:32, 0] < full_rgb[:, 16:32, 0]))


@pytest.mark.parametrize('mask_mode', ['foreground', 'full'])
def test_image_endpoint_keeps_source_alpha(mask_mode: str, monkeypatch: pytest.MonkeyPatch) -> None:
    def PredictMask(self: BEN3Model, image: Image.Image) -> Image.Image:
        """
        透過済みの画像に対する推論を失敗として報告する。

        Args:
            self (BEN3Model): 差し替え先のモデル
            image (Image.Image): 推論に渡された入力
        """

        pytest.fail('Unexpected BEN3 inference')

    # 透明・半透明・不透明の画素を含む入力では BEN3 のロードは不要
    monkeypatch.setattr(BEN3Model, 'predict_mask', PredictMask)
    rgba = np.full((32, 48, 4), (124, 91, 63, 255), dtype=np.uint8)
    rgba[:, :16, 3] = 0
    rgba[:, 16:32, 3] = 128
    with TestClient(app) as client:
        result = RunJob(
            client,
            '/api/image/anime-dehalo',
            'transparent.png',
            ToPNG(Image.fromarray(rgba)),
            {'mask_mode': mask_mode, 'gamma': '0.7'},
        )
    output = np.asarray(Image.open(io.BytesIO(result)))
    assert np.array_equal(output[..., 3], rgba[..., 3])
    assert np.all(output[:, 32:, 0] > rgba[:, 32:, 0])
    # 前景指定では完全に透明な画素の RGB まで元どおりで、半透明の画素には段階的に適用する
    if mask_mode == 'foreground':
        assert np.array_equal(output[:, :16], rgba[:, :16])
        assert 124 < output[0, 20, 0] < output[0, 40, 0]


def test_sixteen_bit_transparent_color_is_exact_and_keeps_neighboring_level() -> None:
    # 隣の階調を透過色と区別し、補正後もアルファと16ビットの精度を引き継ぐ
    gray = np.full((16, 40), 32769, dtype=np.uint16)
    gray[:, :11] = 32768
    source = ToPNG(Image.fromarray(gray), transparency=32768)
    with TestClient(app) as client:
        result = RunJob(client, '/api/image/anime-dehalo', 'gray.png', source, {})
        identity = RunJob(
            client,
            '/api/jobs',
            'gray.png',
            source,
            {
                'options': json.dumps(
                    {
                        'tool': 'image-anime-dehalo',
                        'dehalo_strength': 0,
                        'edge_softness': 0,
                        'gamma': 1,
                        'saturation': 1,
                        'line_warmth': 0,
                    }
                )
            },
        )
    output = cv2.imdecode(np.frombuffer(result, dtype=np.uint8), cv2.IMREAD_UNCHANGED)
    assert output is not None
    assert identity == source
    assert output.dtype == np.uint16
    assert np.all(output[:, :11, 3] == 0)
    assert np.all(output[:, :11, :3] == 32768)
    assert np.all(output[:, 11:, 3] == 65535)
    assert np.all(output[:, 11:, :3] > 32769)


def test_sixteen_bit_rgba_preserves_full_alpha_precision() -> None:
    bgra = np.full((16, 32, 4), (14500, 22100, 32500, 32769), dtype=np.uint16)
    bgra[:, :8, 3] = 0
    bgra[:, 24:, 3] = 65535
    encoded, source = cv2.imencode('.png', bgra)
    assert encoded is True
    with TestClient(app) as client:
        result = RunJob(client, '/api/image/anime-dehalo', 'rgba16.png', source.tobytes(), {})
    output = cv2.imdecode(np.frombuffer(result, dtype=np.uint8), cv2.IMREAD_UNCHANGED)
    assert output is not None
    assert np.array_equal(output[..., 3], bgra[..., 3])
    assert np.array_equal(output[:, :8], bgra[:, :8])
    assert np.all(output[:, 24:, :3] > output[:, 8:16, :3])


@pytest.mark.parametrize(('preset', 'gamma'), [('day', 0.88), ('night', 0.96), ('reference', 0.85)])
def test_preset_and_individual_override_through_image_endpoint(preset: str, gamma: float) -> None:
    source = ToPNG(Image.new('RGB', (8, 6), (100, 100, 100)))
    data = {'mask_mode': 'full'}
    # day はフォームで指定を省き、既定値が適用されることも確認する
    if preset != 'day':
        data['preset'] = preset
    with TestClient(app) as client:
        default = RunJob(client, '/api/image/anime-dehalo', 'flat.png', source, data)
        overridden = RunJob(client, '/api/image/anime-dehalo', 'flat.png', source, data | {'gamma': '1.15'})
    assert Image.open(io.BytesIO(default)).getpixel((0, 0)) == (round(255 * (100 / 255) ** gamma),) * 3
    assert Image.open(io.BytesIO(overridden)).getpixel((0, 0)) == (round(255 * (100 / 255) ** 1.15),) * 3


@pytest.mark.parametrize(
    'data',
    [{'preset': 'invalid'}, {'mask_mode': 'invalid'}, {'gamma': 'nan'}, {'saturation': '1.41'}, {'line_warmth': '-1'}],
)
def test_image_endpoint_rejects_invalid_form_settings(data: dict[str, str]) -> None:
    with TestClient(app) as client:
        response = client.post('/api/image/anime-dehalo', files={'file': ('input.png', b'')}, data=data)
    assert response.status_code == 422


@pytest.mark.parametrize(
    ('mask_mode', 'has_source_audio', 'should_keep_audio'),
    [('foreground', True, True), ('full', True, False), ('foreground', False, True)],
)
def test_video_endpoint_streams_h264_and_preserves_selected_audio(
    mask_mode: str,
    has_source_audio: bool,
    should_keep_audio: bool,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 8フレームと任意の音声を用意し、FFmpeg の入力・フレーム処理・MP4 出力を HTTP から通す
    source = tmp_path / 'source.mp4'
    command = ['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=96x64:r=12:d=0.667']
    if has_source_audio is True:
        command += ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.667', '-c:a', 'aac']
    subprocess.run(
        [*command, '-frames:v', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', str(source)],
        check=True,
        capture_output=True,
        timeout=20,
    )
    mask_calls: list[tuple[int, int]] = []
    applied_opacities: list[float] = []

    def PredictMask(self: BEN3Model, image: Image.Image) -> Image.Image:
        """
        フレーム間で輪郭のアルファが揺れるマスクを返す。

        Args:
            self (BEN3Model): 差し替え先のモデル
            image (Image.Image): マスクの解像度を決める入力

        Returns:
            Image.Image: 現在のフレームの L モードのマスク
        """

        mask_calls.append(image.size)
        mask = Image.new('L', image.size)
        # 連続フレームで輪郭のアルファが揺れる入力を用意する
        mask.paste(170 if len(mask_calls) % 2 == 1 else 80, (36, 0, 48, image.height))
        mask.paste(255, (48, 0, image.width, image.height))
        return mask

    def CaptureCorrection(
        rgb: NDArray[np.uint8],
        settings: AnimeDehaloSettings,
        mask_alpha: NDArray[np.float32] | None,
    ) -> NDArray[np.uint8]:
        """
        フレームを補正し、エンコード前の背景と輪郭を検証する。

        Args:
            rgb (NDArray[np.uint8]): 入力フレーム
            settings (AnimeDehaloSettings): 各補正の適用値
            mask_alpha (NDArray[np.float32] | None): フレームで採用された適用量

        Returns:
            NDArray[np.uint8]: 補正済みのフレーム
        """

        corrected = ApplyAnimeDehalo(rgb, settings, mask_alpha)
        # H.264 に渡す直前の背景は画素単位で一致し、採用した輪郭のアルファを記録する
        if mask_alpha is not None:
            assert np.array_equal(corrected[:, :36], rgb[:, :36])
            applied_opacities.append(float(mask_alpha[32, 47]))
        return corrected

    monkeypatch.setattr(BEN3Model, 'predict_mask', PredictMask)
    monkeypatch.setattr(processing, 'ApplyAnimeDehalo', CaptureCorrection)
    with TestClient(app) as client:
        result = RunJob(
            client,
            '/api/video/anime-dehalo',
            'input.mp4',
            source.read_bytes(),
            {'mask_mode': mask_mode, 'should_keep_audio': str(should_keep_audio), 'gamma': '0.7'},
        )
    with av.open(str(source), 'r') as input_video, av.open(io.BytesIO(result), 'r') as output_video:
        video = output_video.streams.video[0]
        assert video.codec_context.name == 'h264'
        assert video.pix_fmt == 'yuv420p'
        inputs = list(input_video.decode(video=0))
        outputs = list(output_video.decode(video=0))
        assert len(inputs) == len(outputs) == 8
        assert [frame.time for frame in inputs] == [frame.time for frame in outputs]
        for original, corrected in zip(inputs, outputs, strict=True):
            original_rgb: NDArray[np.int16] = np.asarray(original.to_ndarray(format='rgb24'), dtype=np.int16)
            corrected_rgb = np.asarray(corrected.to_ndarray(format='rgb24'), dtype=np.int16)
            assert np.all(corrected_rgb[:, 72:] > original_rgb[:, 72:] + 12)
            # 画面左側は前景指定なら圧縮誤差の範囲で一致し、全画面指定なら明るくなる
            if mask_mode == 'foreground':
                assert np.max(np.abs(corrected_rgb[:, :24] - original_rgb[:, :24])) <= 3
            else:
                assert np.all(corrected_rgb[:, :24] > original_rgb[:, :24] + 12)
        assert mask_calls == ([(96, 64)] * 8 if mask_mode == 'foreground' else [])
        # 輪郭のアルファが下がったフレームには直前の確信度が一部残る
        if mask_mode == 'foreground':
            assert applied_opacities[0] == pytest.approx(170 / 255)
            assert 80 / 255 < applied_opacities[1] < applied_opacities[0]

    # 音声をデコードせずパケットの中身を比較し、再エンコードによる差を検出する
    with av.open(str(source), 'r') as input_video, av.open(io.BytesIO(result), 'r') as output_video:
        if has_source_audio is True and should_keep_audio is True:
            assert len(output_video.streams.audio) == 1
            input_packets = [bytes(packet) for packet in input_video.demux(audio=0) if packet.size > 0]
            output_packets = [bytes(packet) for packet in output_video.demux(audio=0) if packet.size > 0]
            assert input_packets == output_packets
        else:
            assert len(output_video.streams.audio) == 0


def test_video_job_preserves_variable_frame_timestamps_and_display_rotation() -> None:
    # 端数のある動画の表示時刻と回転情報を埋め込み、元の表示順を MP4 へ引き継ぐ
    source = io.BytesIO()
    timestamps = [0, 40, 127, 171, 286]
    time_base = Fraction(1, 1000)
    with av.open(source, 'w', format='mp4') as input_video:
        stream = input_video.add_stream('libx264', rate=25)
        stream.width = 63
        stream.height = 47
        stream.pix_fmt = 'yuv444p'
        stream.codec_context.time_base = time_base
        stream.set_display_rotation(90)
        for pts in timestamps:
            rgb = np.full((47, 63, 3), 128, dtype=np.uint8)
            frame = av.VideoFrame.from_ndarray(rgb, format='rgb24')
            frame.pts = pts
            frame.time_base = time_base
            input_video.mux(stream.encode(frame))
        input_video.mux(stream.encode())
    with TestClient(app) as client:
        output = RunJob(
            client,
            '/api/jobs',
            'vfr.mp4',
            source.getvalue(),
            {'options': json.dumps({'tool': 'video-anime-dehalo', 'mask_mode': 'full'})},
        )
    with av.open(io.BytesIO(output), 'r') as result:
        frames = list(result.decode(video=0))
        assert [frame.time for frame in frames] == [float(pts * time_base) for pts in timestamps]
        assert [(frame.width, frame.height, frame.rotation) for frame in frames] == [(64, 48, 90)] * len(timestamps)
