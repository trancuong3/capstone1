from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_db, require_parent_id
from app.schemas.word_illustration import WordIllustrationRequest, WordIllustrationResponse
from app.services.games.word_illustration_service import WordIllustrationService
from app.services.rate_limiter import rate_limit

router = APIRouter(
    dependencies=[Depends(rate_limit("word_illustrations", default_max=30, default_window=60.0))]
)


@router.post("", response_model=WordIllustrationResponse)
async def create_word_illustration(
    payload: WordIllustrationRequest,
    tasks: BackgroundTasks,
    response: Response,
    actor_id: UUID = Depends(require_parent_id),
    db: AsyncSession = Depends(get_db),
):
    response.headers["Cache-Control"] = "private, no-store"
    return await WordIllustrationService(db).request(actor_id, payload.child_id, payload.word, tasks)
