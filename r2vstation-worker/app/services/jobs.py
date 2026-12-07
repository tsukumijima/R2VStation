"""GPU でジョブを1件ずつ実行し、モデルのロードと解放を管理する。"""

import shutil
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from typing import BinaryIO

from app import logging
from app.schemas import JobResponse, ResultFile, ToolOptions
from app.services.models import BEN3Model, ReleaseUnusedMemory, RMBGModel
from app.services.processes import ProcessingCancelled, ProcessManager
from app.services.processing import MaterialProcessor


@dataclass
class Job:
    """
    ファイルと実行中の処理を結ぶ一時ジョブ。
    """

    response: JobResponse
    folder: Path
    options: ToolOptions
    source: Path
    initial_cutout: Path | None
    cancel: threading.Event = field(default_factory=threading.Event)
    files: dict[str, Path] = field(default_factory=dict)


class JobManager:
    """
    ジョブの実行キューと、共有する背景除去モデルを管理する。
    """

    def __init__(self, idle_seconds: float) -> None:
        """
        一時領域と1本だけの実行スレッドを作る。

        Args:
            idle_seconds (float): モデルを保持するアイドル時間
        """

        self.temporary = TemporaryDirectory(prefix='r2vstation-worker-')
        self.folder = Path(self.temporary.name)
        self.jobs: dict[str, Job] = {}
        self.rmbg = RMBGModel()
        self.ben3 = BEN3Model()
        self.gpu_lock = threading.Lock()
        self.state_lock = threading.RLock()
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix='materials')
        self.active_processes: ProcessManager | None = None
        self.idle_seconds = idle_seconds

    def create_from_upload(
        self,
        file: BinaryIO,
        filename: str,
        options: ToolOptions,
        initial_cutout: BinaryIO | None = None,
    ) -> JobResponse:
        """
        アップロードを一時領域に保存してジョブを作る。

        Args:
            file (BinaryIO): 画像または動画のアップロード
            filename (str): 入力ファイルの名前
            options (ToolOptions): 検証済みの処理設定
            initial_cutout (BinaryIO | None): 任意の初期マスクのアップロード

        Returns:
            JobResponse: 受付直後の状態
        """

        # 入力名は拡張子だけを使い、受信途中で失敗したファイルは一時領域とともに片付ける
        with TemporaryDirectory(dir=self.folder, prefix='upload-') as temporary:
            folder = Path(temporary)
            source = folder / f'input{Path(filename).suffix}'
            with source.open('wb') as output:
                shutil.copyfileobj(file, output)
            mask: Path | None = None
            # 初期マスクの添付がある場合は、入力と一緒にジョブへ引き渡す
            if initial_cutout is not None:
                mask = folder / 'initial_cutout.png'
                with mask.open('wb') as output:
                    shutil.copyfileobj(initial_cutout, output)
            return self.create(source, options, mask)

    def create(self, source: Path, options: ToolOptions, initial_cutout: Path | None) -> JobResponse:
        """
        アップロード済みの入力をキューへ追加する。

        Args:
            source (Path): 入力ファイル
            options (ToolOptions): 処理設定
            initial_cutout (Path | None): 任意の初期マスク

        Returns:
            JobResponse: 受付直後の状態
        """

        job_id = uuid.uuid4().hex
        folder = self.folder / job_id
        folder.mkdir()
        source = source.rename(folder / source.name)
        # マスクを同じジョブの一時領域へ移し、処理終了まで保持する
        if initial_cutout is not None:
            initial_cutout = initial_cutout.rename(folder / initial_cutout.name)
        job = Job(JobResponse(id=job_id, status='queued'), folder, options, source, initial_cutout)
        with self.state_lock:
            self.jobs[job_id] = job
            response = job.response.model_copy(deep=True)
        self.executor.submit(self._run, job)
        return response

    def _run(self, job: Job) -> None:
        """
        GPU を排他制御し、ジョブを完了または取り消しまで実行する。

        Args:
            job (Job): 実行するジョブ
        """

        def Progress(value: float, desc: str = '') -> None:
            """
            進捗を更新し、取り消しが要求されていれば処理を中断する。

            Args:
                value (float): 処理の進み具合
                desc (str): 現在の処理
            """

            # フレーム間と推論前後で取り消しを受け付ける
            if job.cancel.is_set() is True:
                raise ProcessingCancelled()
            with self.state_lock:
                job.response.progress = min(0.99, max(job.response.progress, value))
                job.response.message = desc

        with self.gpu_lock:
            processes = ProcessManager(job.cancel)
            # ツールに応じて使うモデルは MaterialProcessor が選び、推論したモデルを記録する
            processor = MaterialProcessor(self.rmbg, self.ben3, processes, Progress)
            with self.state_lock:
                self.active_processes = processes
                # 待ち行列で取り消されたものは実行状態へ戻さない
                if job.cancel.is_set() is False:
                    job.response.status = 'running'
            try:
                files = processor.run(job.source, job.folder, job.options, job.initial_cutout)
                Progress(1, 'Finished')
                with self.state_lock:
                    # 取得先を公開する直前まで取消要求を反映する
                    if job.cancel.is_set() is True:
                        raise ProcessingCancelled()
                    job.files = {path.name: path for path in files}
                    job.response.files = [
                        ResultFile(name=name, url=f'/api/jobs/{job.response.id}/files/{name}') for name in job.files
                    ]
                    job.response.progress = 1
                    job.response.status = 'succeeded'
            except ProcessingCancelled:
                with self.state_lock:
                    job.response.status = 'cancelled'
                    job.response.message = '処理を取り消しました。'
            except Exception as ex:
                logging.error('Material processing failed.', exc_info=ex)
                with self.state_lock:
                    job.response.status = 'failed'
                    job.response.error = str(ex)
            finally:
                # このジョブで推論したモデルだけ、アイドル時間の起点をジョブの終了時刻にする
                for model in processor.used_models:
                    model.last_used = monotonic()
                with self.state_lock:
                    self.active_processes = None
                # 画像や動画のフレームの配列は処理の終了で不要になるため、保持しているモデル以外の RAM を OS へ返す
                ReleaseUnusedMemory()

    def get(self, job_id: str) -> JobResponse:
        """
        一貫した状態のスナップショットを返す。

        Args:
            job_id (str): ジョブの識別子

        Returns:
            JobResponse: 現在の状態
        """

        with self.state_lock:
            return self.jobs[job_id].response.model_copy(deep=True)

    def cancel(self, job_id: str) -> JobResponse:
        """
        待機中または実行中のジョブへ取り消しを通知する。

        Args:
            job_id (str): ジョブの識別子

        Returns:
            JobResponse: 取り消し通知後の状態
        """

        with self.state_lock:
            job = self.jobs[job_id]
            # 完了したジョブの結果は取得可能なまま保つ
            if job.response.status in ['queued', 'running', 'cancelling']:
                job.cancel.set()
                job.response.status = 'cancelled' if job.response.status == 'queued' else 'cancelling'
            return job.response.model_copy(deep=True)

    def unload_idle(self) -> None:
        """
        推論中のモデルを避け、未使用時間を超えたモデルを解放する。
        """

        # 次のジョブと同じロックを使い、推論と解放が重ならないようにする
        if self.gpu_lock.acquire(blocking=False) is True:
            try:
                now = monotonic()
                # 各モデルの最後の使用時刻を基準に、どちらも個別に解放する
                for model in (self.rmbg, self.ben3):
                    if now - model.last_used >= self.idle_seconds:
                        model.unload()
            finally:
                self.gpu_lock.release()

    def loaded_models(self) -> list[str]:
        """
        親と推論子プロセスが保持するモデルを返す。

        Returns:
            list[str]: 使用しているモデル名
        """

        with self.state_lock:
            models: list[str] = []
            for model in (self.rmbg, self.ben3):
                if model.model is not None:
                    models.append(model.name)
            if self.active_processes is not None:
                models.extend(self.active_processes.loaded_models)
            return models

    def close(self) -> None:
        """
        実行中と待機中のジョブを取り消し、モデルと一時領域を解放する。
        """

        with self.state_lock:
            for job in self.jobs.values():
                job.cancel.set()
        self.executor.shutdown(wait=True)
        self.rmbg.unload()
        self.ben3.unload()
        self.temporary.cleanup()
