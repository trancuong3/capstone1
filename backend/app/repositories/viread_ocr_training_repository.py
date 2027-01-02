from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession


# Each bounded registry section is collected and ordered independently by PostgreSQL.
# This avoids six sequential round-trips through the same pooled connection on every
# overview request. No cached data, shared AsyncSession concurrency or schema changes.
_OVERVIEW_REGISTRY_SQL = """
WITH outbox_data AS (
    SELECT status, count(*)::integer AS count
    FROM public.viread_ocr_outbox GROUP BY status ORDER BY status
),
samples_data AS (
    SELECT source_flow, split, count(DISTINCT image_sha256)::integer AS count
    FROM public.viread_ocr_samples GROUP BY source_flow, split ORDER BY source_flow, split
),
runs_data AS (
    SELECT id AS run_id, profile, status, parent_checkpoint_sha256, manifest_sha256,
           checkpoint_sha256, checkpoint_storage_path, step, created_at
    FROM public.viread_ocr_training_runs ORDER BY created_at DESC LIMIT 20
),
jobs_data AS (
    SELECT job.id AS job_id, job.profile, job.target, job.status, job.dataset_version_id,
           job.manifest_sha256, job.config_sha256, job.parent_checkpoint_sha256, job.run_id,
           training_run.status AS run_status, training_run.config_sha256 AS run_config_sha256,
           job.generation,
           EXISTS (SELECT 1 FROM public.viread_ocr_benchmarks benchmark WHERE benchmark.run_id=job.run_id)
               AS candidate_has_benchmark,
           job.attempts, job.evaluation_attempts, job.progress, job.last_error_code,
           job.metadata, job.colab_execution_id, job.colab_execution_resource_name,
           job.colab_operation_name, job.colab_execution_number,
           job.worker_id, job.lease_expires_at,
           job.locked_test_version_id, job.locked_test_manifest_sha256,
           job.created_at, job.updated_at
    FROM public.viread_ocr_training_jobs AS job
    LEFT JOIN public.viread_ocr_training_runs AS training_run ON training_run.id=job.run_id
    ORDER BY job.created_at DESC LIMIT 30
),
benchmarks_data AS (
    SELECT id AS benchmark_id, run_id, gate_status, sample_count, group_count,
           candidate_checkpoint_sha256, locked_test_manifest_sha256, evaluation_type, created_at
    FROM public.viread_ocr_benchmarks ORDER BY created_at DESC LIMIT 20
),
active_data AS (
    SELECT model_family, checkpoint_sha256, storage_path, profile, decision_id, updated_at
    FROM public.viread_ocr_active_model WHERE singleton = TRUE
)
SELECT
    (SELECT COALESCE(jsonb_agg(to_jsonb(item) ORDER BY item.status), '[]'::jsonb)
     FROM outbox_data item) AS outbox,
    (SELECT COALESCE(jsonb_agg(to_jsonb(item) ORDER BY item.source_flow, item.split), '[]'::jsonb)
     FROM samples_data item) AS samples,
    (SELECT COALESCE(jsonb_agg(to_jsonb(item) ORDER BY item.created_at DESC), '[]'::jsonb)
     FROM runs_data item) AS runs,
    (SELECT COALESCE(jsonb_agg(to_jsonb(item) ORDER BY item.created_at DESC), '[]'::jsonb)
     FROM jobs_data item) AS jobs,
    (SELECT COALESCE(jsonb_agg(to_jsonb(item) ORDER BY item.created_at DESC), '[]'::jsonb)
     FROM benchmarks_data item) AS benchmarks,
    (SELECT to_jsonb(item) FROM active_data item) AS active_model
"""


class VireadOcrTrainingRepository:
    """SQL-only persistence for the private VietOCR training registry."""

    def __init__(self, db: AsyncSession):
        self.db = db

    async def one(self, sql: str, params: dict[str, Any] | None = None) -> dict[str, Any] | None:
        result = await self.db.execute(text(sql), params or {})
        row = result.mappings().first()
        return dict(row) if row else None

    async def all(self, sql: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        result = await self.db.execute(text(sql), params or {})
        return [dict(row) for row in result.mappings().all()]

    async def overview_registry(self) -> dict[str, Any]:
        registry = await self.one(_OVERVIEW_REGISTRY_SQL)
        if registry is None:  # A scalar SELECT must return one row even on an empty registry.
            raise RuntimeError("Training registry overview returned no row")
        # JSONB retains the data but serializes UUID/timestamp types. Restore the
        # original driver-level types so the existing response encoder emits the
        # same timestamp precision and internal consumers receive the same kinds.
        typed_fields = {
            "runs": (("run_id",), ("created_at",)),
            "jobs": (
                ("job_id", "dataset_version_id", "run_id", "locked_test_version_id"),
                ("created_at", "updated_at", "lease_expires_at"),
            ),
            "benchmarks": (("benchmark_id", "run_id"), ("created_at",)),
            "active_model": (("decision_id",), ("updated_at",)),
        }
        for section, (uuid_fields, timestamp_fields) in typed_fields.items():
            rows = registry[section] if section != "active_model" else (
                [registry[section]] if registry[section] is not None else []
            )
            for row in rows:
                for field in uuid_fields:
                    if row[field] is not None:
                        row[field] = UUID(row[field])
                for field in timestamp_fields:
                    if row[field] is not None:
                        row[field] = datetime.fromisoformat(row[field])
        return registry

    async def execute(self, sql: str, params: Any = None) -> Any:
        return await self.db.execute(text(sql), params or {})

    async def commit(self) -> None:
        await self.db.commit()

    async def rollback(self) -> None:
        await self.db.rollback()

    async def get_active_model_for_update(self) -> dict[str, Any] | None:
        return await self.one(
            "SELECT model_family, checkpoint_sha256, storage_path, profile, decision_id, updated_at "
            "FROM public.viread_ocr_active_model WHERE singleton=TRUE FOR UPDATE"
        )

    async def insert_model_decision(
        self,
        *,
        decision_id: UUID,
        action: str,
        candidate_sha: str,
        previous_sha: str,
        candidate_path: str,
        previous_path: str | None,
        candidate_profile: str,
        previous_profile: str,
        benchmark_id: UUID | None,
        reason: str,
        actor_id: UUID,
    ) -> None:
        await self.execute(
            """
            INSERT INTO public.viread_ocr_model_decisions
                (id, action, candidate_checkpoint_sha256, previous_checkpoint_sha256,
                 candidate_storage_path, previous_storage_path, candidate_profile,
                 previous_profile, benchmark_id, reason, actor_id)
            VALUES (:id, :action, :candidate_sha, :previous_sha, :candidate_path,
                    :previous_path, :candidate_profile, :previous_profile, :benchmark_id,
                    :reason, :actor_id)
            """,
            {
                "id": decision_id,
                "action": action,
                "candidate_sha": candidate_sha,
                "previous_sha": previous_sha,
                "candidate_path": candidate_path,
                "previous_path": previous_path,
                "candidate_profile": candidate_profile,
                "previous_profile": previous_profile,
                "benchmark_id": benchmark_id,
                "reason": reason,
                "actor_id": actor_id,
            },
        )

    async def update_active_model(
        self,
        *,
        checkpoint_sha256: str,
        storage_path: str,
        profile: str,
        decision_id: UUID,
    ) -> None:
        await self.execute(
            """
            UPDATE public.viread_ocr_active_model
            SET checkpoint_sha256=:sha, storage_path=:path, profile=:profile,
                decision_id=:decision_id, updated_at=now()
            WHERE singleton=TRUE
            """,
            {
                "sha": checkpoint_sha256,
                "path": storage_path,
                "profile": profile,
                "decision_id": decision_id,
            },
        )

