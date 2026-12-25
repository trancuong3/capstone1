"""Synthetic-only regression for cumulative picture-description guidance."""
import unittest
from dataclasses import replace
from datetime import datetime, timezone
from itertools import count
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

from app.repositories.picture_description_repository import (
    AttemptProjection, PictureDescriptionRepository, SessionProjection,
)
from app.schemas.picture_description import PictureEvaluateRequest, PictureEvaluationFeedbackRead
from app.services.picture_description_ai import (
    GeminiPictureDescriptionAI, PictureDescriptionAiConfig, apply_cumulative_observation_guidance,
    detect_mentioned_guide_clues, evaluate_description_with_guide_fallback,
)
from app.services.picture_description_service import PictureDescriptionService, SAMPLE_CATALOG


class PictureFollowupTests(unittest.IsolatedAsyncioTestCase):
    async def test_owned_session_prior_clues_do_not_inflate_current_turn(self):
        parent_id, child_id, session_id = uuid4(), uuid4(), uuid4()
        now = datetime.now(timezone.utc)
        guide = SAMPLE_CATALOG[0].default_guide
        session = SessionProjection(
            Id=session_id, ChildProfileId=child_id, ParentId=parent_id,
            BookId=None, BookPageId=None, SourceType="SAMPLE",
            SampleKey="sunny-garden", ImagePath="sample://sunny-garden.jpg",
            ImageMimeType="image/jpeg", ChildGrade=2, SceneTitle=guide.scene_title,
            PromptPayload=guide.model_dump(mode="json"), Status="ACTIVE",
            BestStars=3, BestScore=9, AttemptsCount=2,
            AiModelUsed="gemini-2.5-flash", CreatedAt=now, UpdatedAt=now,
        )
        repeated = PictureEvaluationFeedbackRead(
            is_relevant=True, score_out_of_10=7, stars=2,
            matched_details=["Bươm bướm cạnh hoa"],
            missed_details=["Chú mèo", "Bình tưới", "Mặt trời"],
            praise_message="Cô khen bé nhận ra bướm!",
            improvement_tip="Kể thêm mèo, bình tưới và mặt trời.",
            upgraded_sentences=["Bươm bướm bay cạnh hoa."],
            vocabulary_highlights=["bươm bướm"], teaching_mode="OBSERVE",
            next_prompt_question="Bé thấy con mèo ở đâu?",
        )

        def prior(text, number, relevant, owner_session):
            return AttemptProjection(
                Id=uuid4(), SessionId=owner_session, AttemptNumber=number,
                InputMode="TEXT", TranscriptText=text, ScoreOutOf10=7, Stars=2,
                FeedbackPayload={"is_relevant": relevant},
                AiModelUsed="gemini-2.5-flash", CreatedAt=now,
            )

        first = prior("Em thấy con mèo, hoa, bình tưới cây và mặt trời.", 1, True, session_id)
        unrelated = prior("Ghế gỗ cuộn tròn", 2, False, session_id)
        foreign = prior("Ghế gỗ cuộn tròn", 99, True, uuid4())
        repo = MagicMock(spec=PictureDescriptionRepository)
        repo.db = AsyncMock()
        repo.profile_role = AsyncMock(return_value="parent")
        repo.get_owned_session_projection = AsyncMock(return_value=session)
        repo.list_attempts = AsyncMock(side_effect=[[foreign, unrelated, first], []])

        async def fake_save(**kwargs):
            row = kwargs["attempt"]
            attempt = AttemptProjection(
                Id=row.Id, SessionId=row.SessionId, AttemptNumber=row.AttemptNumber,
                InputMode=row.InputMode, TranscriptText=row.TranscriptText,
                ScoreOutOf10=row.ScoreOutOf10, Stars=row.Stars,
                FeedbackPayload=row.FeedbackPayload, AiModelUsed=row.AiModelUsed,
                CreatedAt=now,
            )
            return replace(session, AttemptsCount=3), attempt

        repo.save_attempt_and_update_session = AsyncMock(side_effect=fake_save)
        ai = MagicMock(spec=GeminiPictureDescriptionAI)
        ai.evaluate_description = AsyncMock(return_value=(repeated, "gemini-2.5-flash"))
        service = PictureDescriptionService(repo, ai_client=ai)
        service._load_bytes_for_session = AsyncMock(return_value=(b"synthetic", "image/jpeg"))
        service._record_learning_skill_evidence = AsyncMock()
        with (
            patch("app.services.picture_description_service.logger.info") as timing,
            patch("app.services.picture_description_service.perf_counter", side_effect=count(step=0.25)),
        ):
            response = await service.evaluate_attempt(
                parent_id, session_id, PictureEvaluateRequest(
                    transcript_text="Bươm bướm đang bay cạnh bông hoa.", input_mode="TEXT",
                    teacher_gender="female",
                ),
            )
        repo.get_owned_session_projection.assert_awaited_once_with(session_id, parent_id)
        ai.evaluate_description.assert_awaited_once()
        kwargs = ai.evaluate_description.await_args.kwargs
        self.assertEqual(kwargs["child_transcript"], "Bươm bướm đang bay cạnh bông hoa.")
        self.assertEqual(set(kwargs["previously_mentioned_clues"]), {
            "mèo cam", "hướng dương", "bình tưới", "nắng ấm"
        })
        self.assertNotIn("ghế gỗ", kwargs["previously_mentioned_clues"])
        feedback = response.latest_attempt.feedback
        self.assertEqual((feedback.score_out_of_10, feedback.stars), (7, 2))
        self.assertEqual(feedback.matched_details, ["Bươm bướm cạnh hoa"])
        guidance = " ".join([*feedback.missed_details, feedback.improvement_tip, feedback.next_prompt_question])
        self.assertIn("cuộn tròn", guidance)
        for repeated_word in ("mèo", "hướng dương", "bình tưới", "mặt trời", "nắng ấm"):
            self.assertNotIn(repeated_word, guidance)
        timing.assert_called_once()
        template, followup, *durations = timing.call_args.args
        self.assertIn("picture_evaluate_timing", template)
        self.assertTrue(followup)
        self.assertEqual(len(durations), 5)
        self.assertTrue(all(type(value) is int and value >= 0 for value in durations))
        self.assertNotIn("id=", template)
        self.assertNotIn("transcript", template)
        self.assertGreaterEqual(durations[-1], 1000)

    async def test_ai_prompt_separates_current_turn_from_covered_clues(self):
        guide = SAMPLE_CATALOG[0].default_guide
        ai = GeminiPictureDescriptionAI(config=PictureDescriptionAiConfig(
            api_key="synthetic-key", primary_model="gemini-2.5-flash", fallback_model=None
        ))
        ai._generate_json = AsyncMock(return_value=({
            "is_relevant": True, "score_out_of_10": 6,
            "matched_details": ["Bướm đang bay"], "missed_details": ["ghế gỗ"],
            "praise_message": "Cô khen bé!", "improvement_tip": "Kể thêm về ghế.",
            "upgraded_sentences": ["Bướm đang bay gần hoa."],
            "vocabulary_highlights": ["bướm"]
        }, "gemini-2.5-flash"))
        feedback, _ = await ai.evaluate_description(
            image_bytes=b"synthetic", mime_type="image/jpeg", child_grade=2,
            scene_title=guide.scene_title, guiding_questions=guide.guiding_questions,
            child_transcript="Bướm đang bay gần hoa.",
            previous_transcript="Con mèo ở cạnh bình tưới.",
            previously_mentioned_clues=["mèo cam", "bình tưới"],
            scene_summary=guide.scene_summary, suggested_vocabulary=guide.suggested_vocabulary,
        )
        ai._generate_json.assert_awaited_once()
        prompt = ai._generate_json.await_args.kwargs["prompt"]
        self.assertIn("<child_description>Bướm đang bay gần hoa.</child_description>", prompt)
        self.assertIn("<previously_mentioned_clues>mèo cam, bình tưới</previously_mentioned_clues>", prompt)
        self.assertIn("không cộng vào điểm, sao hoặc matched_details của lượt hiện tại", prompt)
        self.assertEqual(feedback.score_out_of_10, 6)
        self.assertEqual(feedback.matched_details, ["Bướm đang bay"])

    def test_cumulative_guidance_keeps_fallback_current_turn_score_and_relevance(self):
        guide = SAMPLE_CATALOG[0].default_guide
        earlier = detect_mentioned_guide_clues(
            vocabulary=guide.suggested_vocabulary,
            transcripts=["Mèo, hoa, mặt trời và bình tưới."],
            sample_key="sunny-garden",
        )
        current = "Bông hoa vàng đẹp."
        base, _ = evaluate_description_with_guide_fallback(
            guide=guide, child_grade=2, child_transcript=current
        )
        followup = apply_cumulative_observation_guidance(
            feedback=base, guide=guide, previous_clues=earlier,
            child_transcript=current, child_grade=2, sample_key="sunny-garden"
        )
        self.assertEqual((followup.score_out_of_10, followup.stars, followup.matched_details),
                         (base.score_out_of_10, base.stars, base.matched_details))
        self.assertNotIn("bình tưới", " ".join(followup.missed_details))
        irrelevant = base.model_copy(update={"is_relevant": False})
        self.assertIs(apply_cumulative_observation_guidance(
            feedback=irrelevant, guide=guide, previous_clues=earlier,
            child_transcript="dữ liệu không liên quan", child_grade=2
        ), irrelevant)
        self.assertNotIn("mèo cam", detect_mentioned_guide_clues(
            vocabulary=guide.suggested_vocabulary, transcripts=["Con mèo"], sample_key=None
        ))
