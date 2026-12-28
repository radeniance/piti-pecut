"""Local faster-whisper STT with PiNiance vocabulary priming (Rp0 API token cost)."""

from typing import Optional
from .config import AgentConfig


class LocalWhisperSTT:
    """Lazy-loading faster-whisper engine configured for RTX 2050 GPU or CPU int8 fallback."""

    def __init__(self, cfg: AgentConfig) -> None:
        self.cfg = cfg
        self._model = None

    def _ensure_loaded(self) -> None:
        if self._model is not None:
            return
        from faster_whisper import WhisperModel  # type: ignore

        device = self.cfg.whisper_device
        compute_type = "float16" if device == "cuda" else "int8"
        if device == "auto":
            try:
                self._model = WhisperModel(self.cfg.whisper_model, device="cuda", compute_type="float16")
                return
            except Exception:
                device = "cpu"
                compute_type = "int8"
        self._model = WhisperModel(self.cfg.whisper_model, device=device, compute_type=compute_type)

    def transcribe_audio_array(self, audio_f32_16k) -> str:
        """Transcribes a 16 kHz float32 mono numpy array using initial_prompt vocabulary bias."""
        self._ensure_loaded()
        segments, _ = self._model.transcribe(
            audio_f32_16k,
            initial_prompt=self.cfg.whisper_initial_prompt,
            vad_filter=True,
            beam_size=3,
        )
        return " ".join(seg.text.strip() for seg in segments).strip()

    def record_and_transcribe(self, seconds: float = 5.0) -> Optional[str]:
        """Captures microphone audio via sounddevice and transcribes locally."""
        import numpy as np  # type: ignore
        import sounddevice as sd  # type: ignore

        sample_rate = 16000
        frames = int(seconds * sample_rate)
        recording = sd.rec(frames, samplerate=sample_rate, channels=1, dtype="float32")
        sd.wait()
        mono = np.squeeze(recording)
        return self.transcribe_audio_array(mono)
