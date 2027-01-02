"""Regression for the training overview's registry round trips.

These tests use only typed fixtures or an explicitly named disposable loopback
database. They neither contact Google Drive nor read a deployed database.
"""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool
from sqlalchemy import text

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from app.api.routes.admin_viread_training import get_viread_training_overview
from app.repositories.viread_ocr_training_repository import VireadOcrTrainingRepository
from app.services.viread_ocr_training_service import VireadOcrTrainingService


def empty_registry():
    return dict(outbox=[], samples=[], runs=[], jobs=[], benchmarks=[], active_model=None)


class RegistryOverviewTests(unittest.IsolatedAsyncioTestCase):
    async def test_empty_registry_requires_only_one_statement(self):
        row = empty_registry()
        result = SimpleNamespace(mappings=lambda: SimpleNamespace(first=lambda: row))
        db = SimpleNamespace(execute=AsyncMock(return_value=result))
        snapshot = await VireadOcrTrainingRepository(db).overview_registry()
        self.assertEqual(snapshot, row)
        db.execute.assert_awaited_once()
        statement = str(db.execute.await_args.args[0])
        for table in ("outbox", "samples", "training_runs", "training_jobs", "benchmarks", "active_model"):
            self.assertIn(f"public.viread_ocr_{table}", statement)
        self.assertIn("LIMIT 30", statement)
        self.assertEqual(statement.count("LIMIT 20"), 2)

    async def test_driver_types_and_nullable_metadata_are_preserved(self):
        identifier = uuid4()
        serialized_time = "2026-12-30T01:02:03.1+00:00"
        row = {
            **empty_registry(),
            "jobs": [{
                "job_id": str(identifier), "dataset_version_id": str(identifier),
                "run_id": None, "locked_test_version_id": None,
                "created_at": serialized_time, "updated_at": serialized_time,
                "lease_expires_at": None,
                "progress": {"step": 3, "stage": "training"},
                "candidate_has_benchmark": False,
                "metadata": {"test": True},
            }],
            "runs": [{"run_id": str(identifier), "created_at": serialized_time}],
            "benchmarks": [{
                "benchmark_id": str(identifier), "run_id": str(identifier),
                "created_at": serialized_time,
            }],
            "active_model": {"decision_id": None, "updated_at": serialized_time},
        }
        db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(
            mappings=lambda: SimpleNamespace(first=lambda: row),
        )))
        snapshot = await VireadOcrTrainingRepository(db).overview_registry()
        moment = datetime(2026, 12, 30, 1, 2, 3, 100000, timezone.utc)
        self.assertEqual(snapshot["jobs"][0]["job_id"], identifier)
        self.assertIsNone(snapshot["jobs"][0]["run_id"])
        self.assertIsNone(snapshot["jobs"][0]["lease_expires_at"])
        self.assertEqual(snapshot["jobs"][0]["created_at"], moment)
        self.assertEqual(snapshot["jobs"][0]["metadata"], {"test": True})
        self.assertEqual(snapshot["runs"][0]["run_id"], identifier)
        self.assertEqual(snapshot["benchmarks"][0]["run_id"], identifier)
        self.assertEqual(snapshot["active_model"]["updated_at"], moment)
        self.assertIsNone(snapshot["active_model"]["decision_id"])
        db.execute.assert_awaited_once()

    async def test_route_requires_admin_before_registry_read(self):
        db = SimpleNamespace(execute=AsyncMock())
        with patch.object(VireadOcrTrainingService, "_admin", side_effect=HTTPException(403)):
            with self.assertRaises(HTTPException) as caught:
                await get_viread_training_overview(actor_id=uuid4(), db=db)
        self.assertEqual(caught.exception.status_code, 403)
        db.execute.assert_not_awaited()

    async def test_query_failures_are_not_converted_to_empty_data(self):
        db = SimpleNamespace(execute=AsyncMock(side_effect=TimeoutError("fixture timeout")))
        with self.assertRaises(TimeoutError):
            await VireadOcrTrainingRepository(db).overview_registry()
        db.execute.assert_awaited_once()


# SQL parity fixture uses only the columns of the six original read queries.
# Explicit test DSN or CI's existing disposable Admin OCR fixture, loopback only.
# Create a fresh named database; never run fixture DDL in the supplied base DB.
OVERVIEW_DDL = (
    """CREATE TABLE public.viread_ocr_outbox (status text)""",
    """CREATE TABLE public.viread_ocr_samples (source_flow text, split text, image_sha256 text)""",
    """CREATE TABLE public.viread_ocr_training_runs (
       id uuid, profile text, status text, parent_checkpoint_sha256 text,
       manifest_sha256 text, checkpoint_sha256 text, checkpoint_storage_path text,
       config_sha256 text, step integer, created_at timestamptz)""",
    """CREATE TABLE public.viread_ocr_training_jobs (
       id uuid, profile text, target text, status text, dataset_version_id uuid,
       manifest_sha256 text, config_sha256 text, parent_checkpoint_sha256 text,
       run_id uuid, generation integer, attempts integer, evaluation_attempts integer,
       progress jsonb, last_error_code text, metadata jsonb, colab_execution_id text,
       colab_execution_resource_name text, colab_operation_name text, colab_execution_number integer,
       worker_id text, lease_expires_at timestamptz, locked_test_version_id uuid,
       locked_test_manifest_sha256 text, created_at timestamptz, updated_at timestamptz)""",
    """CREATE TABLE public.viread_ocr_benchmarks (
       id uuid, run_id uuid, gate_status text, sample_count integer, group_count integer,
       candidate_checkpoint_sha256 text, locked_test_manifest_sha256 text,
       evaluation_type text, created_at timestamptz)""",
    """CREATE TABLE public.viread_ocr_active_model (
       singleton boolean PRIMARY KEY, model_family text, checkpoint_sha256 text,
       storage_path text, profile text, decision_id uuid, updated_at timestamptz)""",
)

OVERVIEW_SEED = (
    """INSERT INTO public.viread_ocr_outbox VALUES ('PENDING'), ('DONE'), ('PENDING')""",
    """INSERT INTO public.viread_ocr_samples VALUES
       ('FLOW1_VERIFIED','train','same'),('FLOW1_VERIFIED','train','same'),
       ('FLOW1_VERIFIED','train','distinct'),('FLOW2_EXTERNAL','validation','same')""",
    """INSERT INTO public.viread_ocr_training_runs (id,profile,status,config_sha256,step,created_at)
       SELECT md5('run'||i)::uuid, 'FLOW2_ADMIN_VERIFIED', 'CANDIDATE', 'config', i,
              TIMESTAMPTZ '2026-12-30T00:00:00.1+00:00' + i * interval '1 second'
       FROM generate_series(1,27) i""",
    """INSERT INTO public.viread_ocr_training_jobs
          (id,profile,target,status,dataset_version_id,run_id,generation,attempts,evaluation_attempts,
           progress,metadata,created_at,updated_at)
       SELECT md5('job'||i)::uuid, 'FLOW2_ADMIN_VERIFIED','COLAB','QUEUED',md5('data')::uuid,
              CASE WHEN i % 4=0 THEN NULL ELSE md5('run'||i)::uuid END, i, 1, 0,
              jsonb_build_object('step',3),jsonb_build_object('fixture',true),
              TIMESTAMPTZ '2026-12-30T00:00:00.1+00:00' + i * interval '1 second',
              TIMESTAMPTZ '2026-12-30T00:00:00.1+00:00' + i * interval '1 second'
       FROM generate_series(1,45) i""",
    """INSERT INTO public.viread_ocr_benchmarks (id,run_id,gate_status,sample_count,group_count,created_at)
       SELECT md5('bench'||i)::uuid,md5('run'||i)::uuid,'V2_WIN',i,3,
              TIMESTAMPTZ '2026-12-30T00:00:00.1+00:00' + i * interval '1 second'
       FROM generate_series(1,26) i""",
    """INSERT INTO public.viread_ocr_active_model
       VALUES (TRUE,'vietocr_v2','fixture-sha',NULL,'ORIGINAL',NULL,'2026-12-30T00:00:00.1+00:00')""",
)


_OVERVIEW_TEST_BASE_URL = (
    os.getenv("VIREAD_OVERVIEW_TEST_DATABASE_URL")
    or os.getenv("ADMIN_OCR_TEST_DATABASE_URL")
)


@unittest.skipUnless(_OVERVIEW_TEST_BASE_URL, "disposable training-overview PostgreSQL not configured")
class RegistryOverviewPostgresTests(unittest.IsolatedAsyncioTestCase):
    async def test_bounded_ordered_registry_and_distinct_sample_counts(self):
        url = make_url(_OVERVIEW_TEST_BASE_URL)
        self.assertIn(url.host, ("127.0.0.1", "localhost"))
        self.assertEqual(url.drivername, "postgresql+asyncpg")
        self.assertFalse(url.query, "Fixture URL must not override the checked host")
        self.assertTrue(
            url.database == "test" or url.database.startswith("viread_overview_test_")
        )
        # CI already provisions the 'test' database. Follow its disposable
        # database pattern, not the application DATABASE_URL or public schema.
        database = f"viread_overview_test_{uuid4().hex}"
        admin = create_async_engine(
            url, poolclass=NullPool, isolation_level="AUTOCOMMIT"
        )
        created = False
        engine = None
        try:
            async with admin.connect() as conn:
                await conn.execute(text(f'CREATE DATABASE "{database}"'))
                created = True
            engine = create_async_engine(url.set(database=database), poolclass=NullPool)
            # Tables and rows exist only inside the new isolated test database.
            async with engine.connect() as conn:
                transaction = await conn.begin()
                try:
                    for ddl in OVERVIEW_DDL:
                        await conn.execute(text(ddl))
                    repository = VireadOcrTrainingRepository(conn)
                    self.assertEqual(await repository.overview_registry(), empty_registry())
                    for query in OVERVIEW_SEED:
                        await conn.execute(text(query))
                    result = await repository.overview_registry()
                    self.assertEqual(result["outbox"], [
                        {"status": "DONE", "count": 1},
                        {"status": "PENDING", "count": 2},
                    ])
                    self.assertEqual(result["samples"], [
                        {"source_flow": "FLOW1_VERIFIED", "split": "train", "count": 2},
                        {"source_flow": "FLOW2_EXTERNAL", "split": "validation", "count": 1},
                    ])
                    self.assertEqual([r["step"] for r in result["runs"]], list(range(27, 7, -1)))
                    self.assertEqual([j["generation"] for j in result["jobs"]], list(range(45, 15, -1)))
                    self.assertEqual([b["sample_count"] for b in result["benchmarks"]], list(range(26, 6, -1)))
                    by_generation = {j["generation"]: j for j in result["jobs"]}
                    self.assertTrue(by_generation[26]["candidate_has_benchmark"])
                    self.assertFalse(by_generation[24]["candidate_has_benchmark"])
                    self.assertIsNone(by_generation[24]["run_id"])
                    self.assertFalse(by_generation[45]["candidate_has_benchmark"])
                    self.assertEqual(by_generation[26]["run_status"], "CANDIDATE")
                    self.assertEqual(by_generation[26]["run_config_sha256"], "config")
                    self.assertEqual(by_generation[26]["metadata"], {"fixture": True})
                    self.assertIsInstance(by_generation[26]["job_id"], UUID)
                    self.assertEqual(result["active_model"]["profile"], "ORIGINAL")
                    self.assertEqual(result["active_model"]["updated_at"], datetime(2026, 12, 30, 0, 0, 0, 100000, timezone.utc))
                finally:
                    await transaction.rollback()
        finally:
            try:
                if engine is not None:
                    await engine.dispose()
                if created:
                    # Drop only the fresh random fixture database we created.
                    async with admin.connect() as conn:
                        await conn.execute(text(f'DROP DATABASE "{database}"'))
            finally:
                await admin.dispose()
