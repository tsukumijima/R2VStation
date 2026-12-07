"""
動画マットのアルファ連番を元フレームへ合成するとき、連番の桁数が増えるフレーム以降も同じフレーム同士を対応付けることを検証する。
"""

import threading
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from app.services.media import MediaProcessor
from app.services.processes import ProcessManager


def WriteAlphaFrames(folder: Path, names: list[str]) -> None:
    """
    フレームの番号を 256 で割った余りをアルファの値に持つ 2×2 の PNG を、指定した名前で書き出す。
    同じ値の PNG は1枚だけ実体を作り、残りはシンボリックリンクにして書き出す時間を抑える。

    Args:
        folder (Path): 書き出し先のディレクトリ
        names (list[str]): フレームの順に並べたファイル名
    """

    folder.mkdir()
    originals = folder.parent / f'{folder.name}_values'
    originals.mkdir()
    for value in range(256):
        Image.fromarray(np.full((2, 2), value, dtype=np.uint8)).save(originals / f'{value}.png')
    for index, name in enumerate(names):
        (folder / name).symlink_to(originals / f'{index % 256}.png')


def WriteSourceFrames(folder: Path, count: int) -> None:
    """
    FFmpeg の展開と同じく1から始まる8桁の連番で、同じ RGB の 2×2 の PNG を書き出す。

    Args:
        folder (Path): 書き出し先のディレクトリ
        count (int): フレーム数
    """

    folder.mkdir()
    original = folder.parent / 'source_frame.png'
    Image.new('RGB', (2, 2), (200, 120, 80)).save(original)
    for number in range(1, count + 1):
        (folder / f'{number:08d}.png').symlink_to(original)


def BuildFrames(tmp_path: Path) -> None:
    """
    tmp_path の source と alpha の連番から、透過 PNG の連番を transparent へ書き出す。

    Args:
        tmp_path (Path): 連番を置いた一時ディレクトリ
    """

    media = MediaProcessor(ProcessManager(threading.Event()))
    media.build_frames_from_alpha(
        tmp_path / 'source',
        tmp_path / 'alpha',
        tmp_path / 'transparent',
        tmp_path / 'composited',
        (0, 255, 0),
        'Transparent WebP',
        lambda *arguments, **keywords: None,
    )


def test_pairs_alpha_frames_by_number_past_ten_thousand_frames(tmp_path: Path) -> None:
    # 4桁で番号を埋めた MatAnyone2 の連番は、10000 番から5桁になり、名前の順では 1001 番より前に並ぶ
    count = 10_002
    WriteSourceFrames(tmp_path / 'source', count)
    WriteAlphaFrames(tmp_path / 'alpha', [f'{index:04d}.png' for index in range(count)])
    BuildFrames(tmp_path)

    # 出力の各フレームが、同じ番号のアルファを持つ
    for number in (1, 1001, 1002, 9999, 10000, 10001, 10002):
        with Image.open(tmp_path / 'transparent' / f'{number:08d}.png') as frame:
            assert np.all(np.array(frame.getchannel('A')) == (number - 1) % 256), number


@pytest.mark.parametrize(
    'names',
    [
        # 途中の番号が欠けた連番
        ['00000000.png', '00000001.png', '00000003.png'],
        # 元フレームより枚数が少ない連番
        ['00000000.png', '00000001.png'],
    ],
)
def test_rejects_alpha_frames_that_do_not_match_source_frames(tmp_path: Path, names: list[str]) -> None:
    WriteSourceFrames(tmp_path / 'source', 3)
    WriteAlphaFrames(tmp_path / 'alpha', names)
    with pytest.raises(ValueError):
        BuildFrames(tmp_path)
