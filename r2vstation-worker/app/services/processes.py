"""Worker が起動する子プロセスの実行と終了。"""

import os
import signal
import subprocess
import threading
from collections.abc import Callable
from pathlib import Path


class ProcessingCancelled(Exception):
    """
    利用者が実行中の処理を取り消した。
    """


class ProcessManager:
    """
    FFmpeg とモデル推論の子プロセスを同じ経路で管理する。
    """

    def __init__(self, cancel: threading.Event) -> None:
        """
        取り消し通知を共有する。

        Args:
            cancel (threading.Event): ジョブの取り消し通知
        """

        self.cancel = cancel
        self.loaded_models: list[str] = []

    def run(
        self,
        command: list[str],
        cwd: Path | None = None,
        env: dict[str, str] | None = None,
        on_line: Callable[[str], None] | None = None,
        is_new_session: bool = True,
    ) -> str:
        """
        外部コマンドを実行し、取り消し時には子孫プロセスを含めて終了する。

        Args:
            command (list[str]): シェルを経由せず実行するコマンド
            cwd (Path | None): 作業ディレクトリ
            env (dict[str, str] | None): 子プロセスの環境変数
            on_line (Callable[[str], None] | None): 標準出力を受け取る関数
            is_new_session (bool): 子孫プロセスもまとめて終了できるプロセスグループを作るかどうか

        Returns:
            str: 標準出力と標準エラー
        """

        # キュー内で取り消されたジョブから新しいプロセスを起動しない
        if self.cancel.is_set() is True:
            raise ProcessingCancelled()
        lines: list[str] = []
        with subprocess.Popen(
            command,
            cwd=cwd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding='utf-8',
            errors='replace',
            start_new_session=os.name == 'posix' and is_new_session,
        ) as process:
            self.loaded_models = []

            def ReadOutput() -> None:
                """
                パイプを読み続け、モデルの進捗を呼び出し元へ渡す。
                """

                assert process.stdout is not None
                # 大きな出力でもパイプが詰まって処理が停止しないよう、実行中に読み出す
                for line in process.stdout:
                    lines.append(line)
                    # モデルのロード完了と解放の通知をヘルスチェックへ反映する
                    if line.startswith('Loaded model: '):
                        self.loaded_models.append(line.removeprefix('Loaded model: ').strip())
                    elif line.startswith('Unloaded model: '):
                        name = line.removeprefix('Unloaded model: ').strip()
                        self.loaded_models = [model for model in self.loaded_models if model != name]
                    if on_line is not None:
                        on_line(line)

            reader = threading.Thread(target=ReadOutput, daemon=True)
            reader.start()
            try:
                # 出力のないモデルロード中も取り消しを受け付ける
                while process.poll() is None:
                    if self.cancel.wait(0.1) is True:
                        self.stop(process, is_new_session)
                        break
                reader.join()
                if self.cancel.is_set() is True:
                    raise ProcessingCancelled()
                if process.returncode != 0:
                    raise RuntimeError(''.join(lines[-80:]))
            finally:
                # 実行の成否にかかわらず、起動したプロセスの終了を待つ
                self.stop(process, is_new_session)
                reader.join()
                self.loaded_models = []
        return ''.join(lines)

    @staticmethod
    def stop(process: subprocess.Popen[str], is_new_session: bool) -> None:
        """
        Worker が起動したプロセスを終了し、終了を待つ。

        Args:
            process (subprocess.Popen[str]): 終了させる子プロセス
            is_new_session (bool): 子プロセス専用のグループを作っているか
        """

        # 終了済みなら再びシグナルを送らない
        if process.poll() is not None:
            return
        # Linux では推論処理が起動した子孫も同じグループとして終了する
        try:
            if os.name == 'posix' and is_new_session is True:
                os.killpg(process.pid, signal.SIGTERM)
            else:
                process.terminate()
            process.wait(timeout=5)
        except ProcessLookupError:
            # シグナルを送る直前に終了した子プロセスも回収する
            process.wait()
        except subprocess.TimeoutExpired:
            # 終了要求に応答しない場合に限り、同じ対象を強制終了する
            if os.name == 'posix' and is_new_session is True:
                os.killpg(process.pid, signal.SIGKILL)
            else:
                process.kill()
            process.wait()
