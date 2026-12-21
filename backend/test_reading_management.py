import asyncio
import os
import unittest
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import UUID

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from pydantic import ValidationError

from app.schemas.reading_management import (
    ReadingGoalCreate,
    ReadingGoalUpdate,
    ReadingPlanCreate,
    ReadingReminderCreate,
    ReadingReminderUpdate,
)
from app.services.reading_management_service import (
    ManagementForbidden,
    ManagementNotFound,
    ReadingManagementService,
    completed_metric,
    goal_cycle_window,
    plan_week_window,
)


def session(state, started_at, ended_at):
    return SimpleNamespace(State=state, StartedAt=started_at, EndedAt=ended_at)


class OwnershipRepository:
    def __init__(self, *, role_value="parent", owned=True):
        self.role_value = role_value
        self.owned = owned

    async def role(self, actor_id):
        return self.role_value

    async def owned_child(self, child_id, actor_id):
        return SimpleNamespace(Id=child_id) if self.owned else None

    async def goals(self, child_id):
        return []


class ReadingManagementTests(unittest.TestCase):
    def test_an_unavailable_collection_cannot_reveal_an_unreviewed_title_or_author(self):
        parent, child, book_id = (UUID(int=n) for n in (10, 11, 12))
        class Withdrawn(OwnershipRepository):
            async def collections(self, child_id):
                return [(
                    SimpleNamespace(Id=UUID(int=13), ChildId=child_id, BookId=book_id,
                                    CollectionType="FAVORITE", CreatedAt=datetime.now(timezone.utc)),
                    SimpleNamespace(Id=book_id, Title="Chưa duyệt", Author="Tên mới", MinGrade=1,
                                    MaxGrade=2, LifecycleStatus="ACTIVE", VisibilityScope="CATALOG"),
                )]

            async def eligible_book(self, book_id):
                return None

        result = asyncio.run(ReadingManagementService(Withdrawn()).list_collections(parent, child))
        self.assertEqual(len(result), 1)
        self.assertFalse(result[0]["book"]["available_to_read"])
        self.assertNotIn("Chưa duyệt", str(result))
        self.assertIsNone(result[0]["book"]["author"])

    def test_goal_create_validates_dates_and_iana_timezone(self):
        values = dict(
            child_id="00000000-0000-4000-8000-000000000001",
            metric="MINUTES",
            target_value=20,
            period="DAILY",
            starts_on=date(2026, 10, 1),
        )
        self.assertEqual(
            ReadingGoalCreate(**values, timezone="Asia/Ho_Chi_Minh").target_value,
            20,
        )
        with self.assertRaises(ValidationError):
            ReadingGoalCreate(**values, ends_on=date(2026, 9, 30))
        with self.assertRaises(ValidationError):
            ReadingGoalCreate(**values, timezone="Moon/Base")

    def test_reminder_schema_rejects_duplicate_or_invalid_weekdays(self):
        base = dict(
            child_id="00000000-0000-4000-8000-000000000001",
            remind_at="19:30:00",
            timezone="Asia/Ho_Chi_Minh",
        )
        with self.assertRaises(ValidationError):
            ReadingReminderCreate(**base, weekdays=[0, 0])
        with self.assertRaises(ValidationError):
            ReadingReminderCreate(**base, weekdays=[7])

    def test_progress_ignores_incomplete_or_invalid_sessions(self):
        now = datetime(2026, 10, 19, 12, tzinfo=timezone.utc)
        start = now - timedelta(minutes=12, seconds=30)
        end = now - timedelta(minutes=1)
        rows = [
            session("FINISHED", start, end),
            session("COMPLETED", start, end),
            session("PAUSED", start, end),
            session("ABORTED", start, end),
            session("FINISHED", start, None),
            session("FINISHED", end, start),
            session("FINISHED", start, now + timedelta(minutes=1)),
        ]
        self.assertEqual(completed_metric(rows, "SESSIONS", now), 2)
        self.assertEqual(completed_metric(rows, "MINUTES", now), 11)

    def test_minutes_do_not_double_count_overlapping_sessions(self):
        start = datetime(2026, 10, 19, 10, tzinfo=timezone.utc)
        now = start + timedelta(minutes=20)
        rows = [
            session("COMPLETED", start, start + timedelta(minutes=10)),
            session("FINISHED", start + timedelta(minutes=5), start + timedelta(minutes=15)),
        ]
        self.assertEqual(completed_metric(rows, "MINUTES", now), 15)

    def test_weekly_goal_window_respects_vietnam_timezone(self):
        goal = SimpleNamespace(
            Timezone="Asia/Ho_Chi_Minh",
            Period="WEEKLY",
            StartsOn=date(2026, 10, 1),
            EndsOn=None,
        )
        start, end = goal_cycle_window(
            goal, datetime(2026, 10, 19, 8, tzinfo=timezone.utc)
        )
        self.assertEqual(start, datetime(2026, 10, 18, 17, tzinfo=timezone.utc))
        self.assertEqual(end, datetime(2026, 10, 25, 17, tzinfo=timezone.utc))

    def test_minutes_are_clipped_to_goal_cycle_boundary(self):
        now = datetime(2026, 10, 19, 12, tzinfo=timezone.utc)
        start = now - timedelta(minutes=20)
        end = now - timedelta(minutes=5)
        row = session("COMPLETED", start, end)
        cycle_start = now - timedelta(minutes=10)
        self.assertEqual(
            completed_metric([row], "MINUTES", now, cycle_start, now), 5
        )
        self.assertEqual(
            completed_metric([row], "SESSIONS", now, cycle_start, now), 1
        )

    def test_completed_metric_caps_multi_day_idle_sessions_and_handles_naive_timestamps(self):
        now = datetime(2026, 10, 22, 12, tzinfo=timezone.utc)
        abandoned = session(
            "COMPLETED",
            datetime(2026, 10, 19, 8, 0, tzinfo=timezone.utc),
            datetime(2026, 10, 22, 10, 0, tzinfo=timezone.utc),
        )
        normal_naive = session(
            "FINISHED",
            datetime(2026, 10, 20, 9, 0),
            datetime(2026, 10, 20, 9, 25),
        )
        self.assertEqual(completed_metric([abandoned], "MINUTES", now), 90)
        self.assertEqual(completed_metric([abandoned, normal_naive], "MINUTES", now), 115)

    def test_parent_cannot_list_goals_for_child_not_owned_by_them(self):
        service = ReadingManagementService(OwnershipRepository(owned=False))
        with self.assertRaises(ManagementNotFound):
            asyncio.run(
                service.list_goals(
                    UUID("11111111-1111-4111-8111-111111111111"),
                    UUID("22222222-2222-4222-8222-222222222222"),
                )
            )

    def test_non_parent_role_cannot_access_reading_management(self):
        service = ReadingManagementService(
            OwnershipRepository(role_value="admin", owned=True)
        )
        with self.assertRaises(ManagementForbidden):
            asyncio.run(
                service.list_goals(
                    UUID("11111111-1111-4111-8111-111111111111"),
                    UUID("22222222-2222-4222-8222-222222222222"),
                )
            )

    def test_reminder_and_goal_patch_reject_null_required_values(self):
        with self.assertRaises(ValidationError):
            ReadingReminderUpdate(is_active=None)
        with self.assertRaises(ValidationError):
            ReadingReminderUpdate(timezone=None)
        with self.assertRaises(ValidationError):
            ReadingGoalUpdate(target_value=None)

    def test_plan_create_rejects_invalid_weekdays_and_date_range(self):
        values = dict(
            child_id="00000000-0000-4000-8000-000000000001",
            title="Đọc sách cùng bé",
            target_minutes=20,
            starts_on=date(2026, 11, 1),
        )
        with self.assertRaises(ValidationError):
            ReadingPlanCreate(**values, weekdays=[0, 0])
        with self.assertRaises(ValidationError):
            ReadingPlanCreate(**values, weekdays=[7])
        with self.assertRaises(ValidationError):
            ReadingPlanCreate(**values, weekdays=[0], ends_on=date(2026, 10, 31))

    def test_plan_week_window_uses_plan_timezone_and_schedule_days(self):
        plan = SimpleNamespace(
            Timezone="Asia/Ho_Chi_Minh",
            StartsOn=date(2026, 11, 1),
            EndsOn=None,
            Weekdays=[0, 2, 4],
        )
        starts_at, ends_at, scheduled_dates = plan_week_window(
            plan, datetime(2026, 11, 4, 8, tzinfo=timezone.utc)
        )
        self.assertEqual(starts_at, datetime(2026, 11, 1, 17, tzinfo=timezone.utc))
        self.assertEqual(ends_at, datetime(2026, 11, 8, 17, tzinfo=timezone.utc))
        self.assertEqual(scheduled_dates, [date(2026, 11, 2), date(2026, 11, 4), date(2026, 11, 6)])
