"""Server-owned local stem artifacts, never arbitrary remote URLs."""
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol


# Hai sản phẩm giọng/nhạc nền và thông tin lệch đồng hồ để pipeline kiểm tra khả năng dùng chung timing.
@dataclass(frozen=True)
class StemArtifacts:
    vocal: Path
    instrumental: Path
    model_version: str
    # Khi ghép lời căn trên giọng hát sang nhạc nền, cần đối chiếu độ lệch và thời lượng của hai
    # bản tách.
    timeline_offset_ms: int
    duration_ms: int
    diagnostics: dict


# Hợp đồng tách stem để pipeline có thể thay adapter mà không đổi quy tắc nghiệp vụ.
class StemProvider(Protocol):
    async def separate(self, audio: Path, workspace: Path, cancel) -> StemArtifacts: ...
